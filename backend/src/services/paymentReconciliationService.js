import { createHash } from "node:crypto";
import mongoose from "mongoose";
import Order from "../models/Orders.js";
import PaymentTransaction from "../models/PaymentTransaction.js";
import PaymentReconciliationReservation from "../models/PaymentReconciliationReservation.js";
import { acquireOrderCoordinationWrite } from "./orderCoordinationService.js";

const MAX_ATTEMPTS = 3;
const MAX_COMMIT_ATTEMPTS = 3;
const amountPattern = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/;

export class PaymentReconciliationError extends Error {
    constructor(statusCode, message, code, cause) { super(message); this.name = "PaymentReconciliationError"; this.statusCode = statusCode; this.code = code; this.cause = cause; }
}
const fail = (status, message, code, cause) => { throw new PaymentReconciliationError(status, message, code, cause); };
const id = (value, message, code) => { const text = value?.toString?.() ?? ""; if (!/^[\da-f]{24}$/i.test(text)) fail(400, message, code); return new mongoose.Types.ObjectId(text); };
const minor = (value, allowZero = false) => {
    const text = value?.toString?.() ?? "";
    if (!amountPattern.test(text)) fail(400, "Legacy payment amount is invalid.", "INVALID_LEGACY_PAYMENT_DATA");
    const [whole, fraction = ""] = text.split(".");
    const result = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
    if ((!allowZero && result <= 0n) || result < 0n) fail(400, "Legacy payment amount is invalid.", "INVALID_LEGACY_PAYMENT_DATA");
    return result;
};
const text = (value) => `${value / 100n}.${String(value % 100n).padStart(2, "0")}`;
const decimal = (value) => mongoose.Types.Decimal128.fromString(text(value));
const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const retryable = (error) => error?.hasErrorLabel?.("TransientTransactionError") || error?.code === 112;
const idempotencyDuplicate = (error) => error?.code === 11000 && (
    error?.keyPattern?.idempotencyKey === 1 ||
    error?.index === "payment_transaction_idempotency_key_unique" ||
    error?.errmsg?.includes("payment_transaction_idempotency_key_unique")
);
const reservationDuplicate = (error) => error?.code === 11000 && (
    error?.keyPattern?.idempotencyKey === 1 || error?.keyPattern?.order === 1 ||
    error?.index === "payment_reconciliation_idempotency_key_unique" ||
    error?.index === "payment_reconciliation_order_unique" ||
    error?.errmsg?.includes("payment_reconciliation_")
);
const commit = async (session) => {
    for (let attempt = 1; attempt <= MAX_COMMIT_ATTEMPTS; attempt += 1) {
        try { await session.commitTransaction(); return; }
        catch (error) {
            if (error?.hasErrorLabel?.("UnknownTransactionCommitResult") && attempt < MAX_COMMIT_ATTEMPTS) continue;
            if (error?.hasErrorLabel?.("UnknownTransactionCommitResult")) fail(503, "Reconciliation outcome is unknown.", "PAYMENT_OUTCOME_UNKNOWN", error);
            throw error;
        }
    }
};
const same = ({ order, reservation, transaction, amount, reason, key, requestHash }) => {
    const metadata = order.payment?.reconciliation;
    if (!reservation || !metadata || order.payment?.ledgerState !== "VERIFIED") return false;
    if (reservation.order.toString() !== order._id.toString() || reservation.openingBalance.toString() !== text(amount) || reservation.reason !== reason || reservation.idempotencyKey !== key || reservation.requestHash !== requestHash) return false;
    if (metadata.actorId == null || metadata.reason !== reason || metadata.idempotencyKey !== key || metadata.requestHash !== requestHash) return false;
    if (metadata.actorId.toString() !== reservation.actorId.toString()) return false;
    if (amount === 0n) return transaction == null;
    return transaction != null && transaction.order.toString() === order._id.toString() && transaction.type === "OPENING_BALANCE" && minor(transaction.amount) === amount && transaction.reason === reason && transaction.idempotencyKey === key && transaction.requestHash === requestHash;
};

export const reconcileOpeningBalance = async ({ orderId, actorId, openingBalance, reason, idempotencyKey }) => {
    const normalizedOrderId = id(orderId, "Invalid order ID.", "INVALID_ORDER_ID");
    const normalizedActorId = id(actorId, "Authenticated user is required.", "INVALID_ACTOR");
    const key = typeof idempotencyKey === "string" ? idempotencyKey.trim() : "";
    const normalizedReason = typeof reason === "string" ? reason.trim() : "";
    if (!key) fail(400, "Idempotency key is required.", "INVALID_IDEMPOTENCY_KEY");
    if (!normalizedReason) fail(400, "Reconciliation reason is required.", "INVALID_RECONCILIATION_REASON");
    const amount = minor(openingBalance, true);
    const requestHash = hash({ operation: "OPENING_BALANCE_RECONCILIATION", openingBalance: text(amount), reason: normalizedReason });
    const session = await mongoose.startSession();
    try {
        for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
            try {
                session.startTransaction({ readConcern: { level: "snapshot" }, writeConcern: { w: "majority" }, readPreference: "primary" });
                await acquireOrderCoordinationWrite(normalizedOrderId, session);
                const order = await Order.findById(normalizedOrderId).session(session);
                if (!order) fail(404, "Order not found.", "ORDER_NOT_FOUND");
                const existing = await PaymentTransaction.findOne({ idempotencyKey: key }).session(session);
                if (existing) {
                    const reservationForTransaction = await PaymentReconciliationReservation.findOne({ idempotencyKey: key }).session(session);
                    if (!reservationForTransaction || existing.order.toString() !== normalizedOrderId.toString() || !same({ order, reservation: reservationForTransaction, transaction: existing, amount, reason: normalizedReason, key, requestHash })) fail(409, "Idempotency key was reused with a different request.", "IDEMPOTENCY_KEY_CONFLICT");
                    await commit(session); return { transaction: existing.toObject(), order };
                }
                const reservation = await PaymentReconciliationReservation.findOne({ idempotencyKey: key }).session(session);
                if (reservation) {
                    const replayTransaction = await PaymentTransaction.findOne({ order: normalizedOrderId, type: "OPENING_BALANCE", idempotencyKey: key }).session(session);
                    const matchingTransactions = await PaymentTransaction.find({ order: normalizedOrderId, type: "OPENING_BALANCE", idempotencyKey: key }).session(session);
                    if ((amount > 0n && matchingTransactions.length !== 1) || (amount === 0n && matchingTransactions.length !== 0) || !same({ order, reservation, transaction: replayTransaction, amount, reason: normalizedReason, key, requestHash })) fail(409, "Reconciliation history conflicts with the request.", "RECONCILIATION_CONFLICT");
                    await commit(session); return { transaction: replayTransaction?.toObject() ?? null, order };
                }
                if (order.payment?.reconciliation) {
                    if (order.payment.reconciliation.idempotencyKey === key) fail(409, "Reconciliation metadata has no reservation.", "RECONCILIATION_CONFLICT");
                }
                if (order.payment?.ledgerState === "VERIFIED") fail(409, "Payment ledger is already verified.", "PAYMENT_LEDGER_ALREADY_VERIFIED");
                if (await PaymentTransaction.exists({ order: normalizedOrderId }).session(session)) fail(409, "Existing payment history conflicts with reconciliation.", "RECONCILIATION_CONFLICT");
                const total = minor(order.payment?.totalAmount, true);
                const legacyAdvance = minor(order.payment?.advancePaid, true);
                const legacyRemaining = minor(order.payment?.remainingAmount, true);
                if (amount !== legacyAdvance) fail(409, "Opening balance does not match legacy advance paid.", "LEGACY_BALANCE_MISMATCH");
                if (legacyAdvance > total) fail(409, "Legacy advance exceeds order total.", "LEGACY_ADVANCE_EXCEEDS_TOTAL");
                if (legacyRemaining !== total - legacyAdvance) fail(409, "Legacy payment fields are inconsistent.", "INVALID_LEGACY_PAYMENT_DATA");
                const reservationRecord = new PaymentReconciliationReservation({ order: normalizedOrderId, openingBalance: decimal(amount), reason: normalizedReason, actorId: normalizedActorId, idempotencyKey: key, requestHash, status: "POSTED" });
                await reservationRecord.save({ session });
                let transaction = null;
                if (amount > 0n) {
                    transaction = new PaymentTransaction({ order: normalizedOrderId, type: "OPENING_BALANCE", amount: decimal(amount), reason: normalizedReason, performedBy: normalizedActorId, idempotencyKey: key, requestHash, status: "POSTED" });
                    await transaction.save({ session });
                }
                order.payment.ledgerState = "VERIFIED";
                order.payment.advancePaid = Number(text(amount));
                order.payment.remainingAmount = Number(text(total - amount));
                order.payment.paymentStatus = amount === 0n ? "Pending" : amount === total ? "Paid" : "Partially Paid";
                order.payment.reconciliation = { actorId: normalizedActorId, reconciledAt: new Date(), reason: normalizedReason, idempotencyKey: key, requestHash };
                await order.save({ session });
                await commit(session);
                return { transaction: transaction?.toObject() ?? null, order };
            } catch (error) {
                if (session.inTransaction()) await session.abortTransaction();
                if (idempotencyDuplicate(error)) {
                    const winner = await PaymentTransaction.findOne({ idempotencyKey: key });
                    const winnerReservation = await PaymentReconciliationReservation.findOne({ idempotencyKey: key });
                    if (!winner || !winnerReservation || winner.order.toString() !== normalizedOrderId.toString() || winner.type !== "OPENING_BALANCE" || winner.requestHash !== requestHash || winner.reason !== normalizedReason || minor(winner.amount) !== amount) {
                        fail(409, "Idempotency key was reused with a different request.", "IDEMPOTENCY_KEY_CONFLICT");
                    }
                    const winnerOrder = await Order.findById(normalizedOrderId);
                    if (!winnerOrder || !same({ order: winnerOrder, reservation: winnerReservation, transaction: winner, amount, reason: normalizedReason, key, requestHash })) fail(409, "Idempotency key was reused with a different request.", "IDEMPOTENCY_KEY_CONFLICT");
                    return { transaction: winner.toObject(), order: winnerOrder };
                }
                if (reservationDuplicate(error)) {
                    if (error?.keyPattern?.order === 1 || error?.index === "payment_reconciliation_order_unique") fail(409, "Order has already been reconciled.", "RECONCILIATION_CONFLICT");
                    fail(409, "Idempotency key was reused with a different request.", "IDEMPOTENCY_KEY_CONFLICT");
                }
                if (error instanceof PaymentReconciliationError || error instanceof mongoose.Error.ValidationError) throw error;
                if (retryable(error) && attempt < MAX_ATTEMPTS) continue;
                if (retryable(error)) fail(503, "Reconciliation could not be completed after retries.", "TRANSACTION_RETRIES_EXHAUSTED", error);
                throw error;
            }
        }
    } finally { await session.endSession(); }
};
