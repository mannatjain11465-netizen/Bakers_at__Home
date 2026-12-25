import { createHash } from "node:crypto";
import mongoose from "mongoose";
import Order from "../models/Orders.js";
import PaymentTransaction from "../models/PaymentTransaction.js";
import { acquireOrderCoordinationWrite } from "./orderCoordinationService.js";

const MAX_TRANSACTION_ATTEMPTS = 3;
const MAX_COMMIT_ATTEMPTS = 3;
const MAX_AMOUNT_IN_MINOR_UNITS = 99_999_999_999n;
const amountPattern = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/;

export class PaymentLedgerError extends Error {
    constructor(statusCode, message, code, cause) {
        super(message);
        this.name = "PaymentLedgerError";
        this.statusCode = statusCode;
        this.code = code;
        if (cause !== undefined) this.cause = cause;
    }
}

const fail = (statusCode, message, code, cause) => {
    throw new PaymentLedgerError(statusCode, message, code, cause);
};

const isPlainObject = (value) =>
    value !== null && typeof value === "object" && !Array.isArray(value);

const normalizeObjectId = (value, message, code) => {
    const text = value?.toString?.() ?? "";
    if (!/^[0-9a-f]{24}$/i.test(text)) fail(400, message, code);
    return new mongoose.Types.ObjectId(text);
};

const parseMinorUnits = (value, source = "request") => {
    if (
        source === "request" &&
        !(typeof value === "string" || value instanceof mongoose.Types.Decimal128)
    ) {
        fail(400, "Amount must be an exact decimal string.", "INVALID_AMOUNT");
    }
    const text = value?.toString?.() ?? "";
    if (!amountPattern.test(text)) {
        fail(400, "Amount must have at most two decimal places and not exceed 999999999.99.", "INVALID_AMOUNT");
    }
    const [whole, fraction = ""] = text.split(".");
    const minor = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
    if (minor <= 0n || minor > MAX_AMOUNT_IN_MINOR_UNITS) {
        fail(400, "Amount must be positive and not exceed 999999999.99.", "INVALID_AMOUNT");
    }
    return minor;
};

const moneyText = (minor) => `${minor / 100n}.${String(minor % 100n).padStart(2, "0")}`;
const decimal = (minor) => mongoose.Types.Decimal128.fromString(moneyText(minor));

const serialize = (transaction, balance) => ({
    transaction: transaction.toObject(),
    balance: {
        totalAmount: moneyText(balance.totalAmount),
        netPaid: moneyText(balance.netPaid),
        outstanding: moneyText(balance.outstanding),
    },
});

const requestHashFor = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

const isUnavailable = (error) =>
    error?.code === 20 ||
    ((error?.codeName === "IllegalOperation" || error?.name === "MongoTransactionError") && /transaction|replica set|mongos/i.test(error.message || ""));
const retryable = (error) => error?.hasErrorLabel?.("TransientTransactionError") || error?.code === 112;
const validation = (error) => error instanceof mongoose.Error.ValidationError || error instanceof mongoose.Error.CastError;
const idempotencyDuplicate = (error) => error?.code === 11000
    && (error?.keyPattern?.idempotencyKey === 1 || error?.index === "payment_transaction_idempotency_key_unique"
        || error?.errmsg?.includes("payment_transaction_idempotency_key_unique"));

const commit = async (session) => {
    for (let attempt = 1; attempt <= MAX_COMMIT_ATTEMPTS; attempt += 1) {
        try {
            await session.commitTransaction();
            return;
        } catch (error) {
            if (error?.hasErrorLabel?.("UnknownTransactionCommitResult") && attempt < MAX_COMMIT_ATTEMPTS) continue;
            if (error?.hasErrorLabel?.("UnknownTransactionCommitResult")) {
                fail(503, "Payment transaction outcome is unknown. Re-fetch before retrying.", "PAYMENT_OUTCOME_UNKNOWN", error);
            }
            throw error;
        }
    }
};

const runTransaction = async (operation, onIdempotencyDuplicate) => {
    const session = await mongoose.startSession();
    try {
        for (let attempt = 1; attempt <= MAX_TRANSACTION_ATTEMPTS; attempt += 1) {
            try {
                session.startTransaction({ readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" });
                const result = await operation(session);
                await commit(session);
                return result;
            } catch (error) {
                if (session.inTransaction()) await session.abortTransaction();
                if (idempotencyDuplicate(error) && onIdempotencyDuplicate) return onIdempotencyDuplicate(error);
                if (error instanceof PaymentLedgerError || validation(error)) {
                    if (validation(error)) fail(400, "Payment transaction data is invalid.", "INVALID_PAYMENT_TRANSACTION", error);
                    throw error;
                }
                if (isUnavailable(error)) fail(503, "Payment transaction is unavailable; no non-transactional fallback was attempted.", "TRANSACTION_UNAVAILABLE", error);
                if (retryable(error) && attempt < MAX_TRANSACTION_ATTEMPTS) continue;
                if (retryable(error)) fail(503, "Payment transaction could not be completed after retries.", "TRANSACTION_RETRIES_EXHAUSTED", error);
                throw error;
            }
        }
    } finally {
        await session.endSession();
    }
};

const readBalance = async (orderId, session, totalMinorUnits) => {
    const transactions = await PaymentTransaction.find({ order: orderId }).session(session).sort({ occurredAt: 1, _id: 1 }).lean();
    let netPaid = 0n;
    for (const transaction of transactions) {
        const amount = parseMinorUnits(transaction.amount, "stored");
        netPaid += transaction.type === "REFUND" ? -amount : amount;
    }
    if (netPaid < 0n) fail(409, "Payment history has a negative net balance.", "INVALID_PAYMENT_HISTORY");
    if (netPaid > totalMinorUnits) fail(409, "Net paid exceeds the current order total.", "PAYMENT_BALANCE_EXCEEDS_ORDER_TOTAL");
    return { totalAmount: totalMinorUnits, netPaid, outstanding: totalMinorUnits - netPaid };
};

const sameRequest = ({ existing, orderId, type, amountMinor, paymentMethod, reason, requestHash }) => existing.order?.toString() === orderId.toString()
    && existing.type === type
    && parseMinorUnits(existing.amount, "stored") === amountMinor
    && (existing.paymentMethod ?? null) === (paymentMethod ?? null)
    && (existing.reason ?? null) === (reason ?? null)
    && existing.requestHash === requestHash;

const record = async ({ orderId, actorId, type, amount, paymentMethod, reason, idempotencyKey, requestHash }) => {
    const normalizedOrderId = normalizeObjectId(orderId, "Invalid order ID.", "INVALID_ORDER_ID");
    const normalizedActorId = normalizeObjectId(actorId, "Authenticated user is required.", "INVALID_ACTOR");
    if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) fail(400, "Idempotency key is required.", "INVALID_IDEMPOTENCY_KEY");
    if (typeof requestHash !== "string" || !requestHash.trim()) fail(400, "Request hash is required.", "INVALID_REQUEST_HASH");
    const amountMinor = parseMinorUnits(amount);
    if (type === "RECEIPT" && !["Cash", "Google Pay"].includes(paymentMethod)) fail(400, "Payment method is invalid.", "INVALID_PAYMENT_METHOD");
    if (type === "REFUND" && (typeof reason !== "string" || !reason.trim())) fail(400, "Refund reason is required.", "INVALID_REFUND_REASON");

    return runTransaction(async (session) => {
        await acquireOrderCoordinationWrite(normalizedOrderId, session);
        const order = await Order.findById(normalizedOrderId).session(session);
        if (!order) fail(404, "Order not found.", "ORDER_NOT_FOUND");
        const total = parseMinorUnits(order.payment.totalAmount, "stored");
        const existing = await PaymentTransaction.findOne({ idempotencyKey: idempotencyKey.trim() }).session(session);
        if (existing) {
            if (!sameRequest({ existing, orderId: normalizedOrderId, type, amountMinor, paymentMethod, reason, requestHash })) fail(409, "Idempotency key was reused with a different request.", "IDEMPOTENCY_KEY_CONFLICT");
            const balance = await readBalance(normalizedOrderId, session, total);
            return serialize(existing, balance);
        }
        if (order.payment?.ledgerState !== "VERIFIED") fail(409, "Payment ledger is not verified.", "PAYMENT_LEDGER_UNVERIFIED");
        const balance = await readBalance(normalizedOrderId, session, total);
        if (type === "RECEIPT" && balance.netPaid + amountMinor > total) fail(409, "Receipt would overpay the order.", "PAYMENT_OVERPAYMENT");
        if (type === "REFUND" && amountMinor > balance.netPaid) fail(409, "Refund exceeds the available paid balance.", "REFUND_EXCEEDS_PAID_BALANCE");
        const transaction = new PaymentTransaction({ order: normalizedOrderId, type, amount: decimal(amountMinor), paymentMethod, reason, performedBy: normalizedActorId, idempotencyKey: idempotencyKey.trim(), requestHash, status: "POSTED" });
        await transaction.save({ session });
        const nextBalance = { ...balance, netPaid: balance.netPaid + (type === "REFUND" ? -amountMinor : amountMinor) };
        nextBalance.outstanding = total - nextBalance.netPaid;
        return serialize(transaction, nextBalance);
    }, async (duplicateError) => {
        const winningOrder = await Order.findById(normalizedOrderId).lean();
        const winningTransaction = await PaymentTransaction.findOne({ idempotencyKey: idempotencyKey.trim() });
        if (!winningTransaction) throw duplicateError;
        if (!sameRequest({ existing: winningTransaction, orderId: normalizedOrderId, type, amountMinor, paymentMethod, reason, requestHash })) {
            fail(409, "Idempotency key was reused with a different request.", "IDEMPOTENCY_KEY_CONFLICT");
        }
        if (!winningOrder) fail(404, "Order not found.", "ORDER_NOT_FOUND");
        const total = parseMinorUnits(winningOrder.payment.totalAmount, "stored");
        const balance = await readBalance(normalizedOrderId, null, total);
        return serialize(winningTransaction, balance);
    });
};

export const recordReceipt = (input) => record({ ...input, type: "RECEIPT" });
export const recordRefund = (input) => record({ ...input, type: "REFUND" });

export const getPaymentHistory = async ({ orderId }) => {
    const normalizedOrderId = normalizeObjectId(orderId, "Invalid order ID.", "INVALID_ORDER_ID");
    const order = await Order.findById(normalizedOrderId).lean();
    if (!order) fail(404, "Order not found.", "ORDER_NOT_FOUND");
    const total = parseMinorUnits(order.payment.totalAmount, "stored");
    const transactions = await PaymentTransaction.find({ order: normalizedOrderId }).sort({ occurredAt: 1, _id: 1 });
    let netPaid = 0n;
    const history = transactions.map((transaction) => {
        const amount = parseMinorUnits(transaction.amount, "stored");
        netPaid += transaction.type === "REFUND" ? -amount : amount;
        return { ...transaction.toObject(), runningNetPaid: moneyText(netPaid) };
    });
    if (netPaid > total) fail(409, "Net paid exceeds the current order total.", "PAYMENT_BALANCE_EXCEEDS_ORDER_TOTAL");
    return { totalAmount: moneyText(total), netPaid: moneyText(netPaid), outstanding: moneyText(total - netPaid), transactions: history };
};

export { requestHashFor };
