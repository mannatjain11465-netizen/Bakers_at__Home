import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import Order from "../src/models/Orders.js";
import PaymentTransaction from "../src/models/PaymentTransaction.js";
import { getPaymentHistory, recordReceipt, recordRefund } from "../src/services/paymentLedgerService.js";

let repl;
const ids = () => ({ orderId: new mongoose.Types.ObjectId(), actorId: new mongoose.Types.ObjectId() });
const makeOrder = async ({ total = 100, ledgerState = "VERIFIED", status = "Inquiry" } = {}) => {
    const id = ids();
    const order = await Order.create({
        customer: new mongoose.Types.ObjectId(), occasion: "Payment test", deliveryDate: new Date("2030-01-01"), deliveryTime: "12:00", orderType: "Pickup",
        items: [{ category: "Cake", name: "Test", quantity: 1, unit: "cake", unitPrice: 100 }],
        payment: { totalAmount: total, paymentMethod: "Cash", paymentStatus: "Pending", advancePaid: 0, remainingAmount: total, ledgerState }, status,
    });
    return { order, actorId: id.actorId };
};
const input = (order, actorId, extra = {}) => ({ orderId: order._id, actorId, amount: "10.00", paymentMethod: "Cash", idempotencyKey: `key-${new mongoose.Types.ObjectId()}`, requestHash: "hash", ...extra });

describe("payment ledger service", () => {
    before(async () => {
        repl = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
        await mongoose.connect(repl.getUri("bakers_at_home_payment_ledger_service_test"));
    });
    afterEach(async () => {
        await Order.deleteMany({});
        await mongoose.connection.db.collection("paymenttransactions").deleteMany({});
    });
    after(async () => { await mongoose.disconnect(); await repl.stop(); });

    test("records exact receipts and refunds and calculates balance", async () => {
        const { order, actorId } = await makeOrder({ total: 100 });
        const receipt = await recordReceipt(input(order, actorId, { amount: "25.10" }));
        assert.equal(receipt.balance.netPaid, "25.10");
        const refund = await recordRefund(input(order, actorId, { amount: "5.10", reason: "Correction" }));
        assert.equal(refund.balance.netPaid, "20.00");
        const history = await getPaymentHistory({ orderId: order._id });
        assert.equal(history.outstanding, "80.00");
        assert.deepEqual(history.transactions.map((item) => item.type), ["RECEIPT", "REFUND"]);
    });

    test("rejects unverified orders, invalid receipt/refund input, overpayment, and over-refund", async () => {
        const unverified = await makeOrder({ ledgerState: "UNVERIFIED" });
        await assert.rejects(recordReceipt(input(unverified.order, unverified.actorId)), (e) => e.code === "PAYMENT_LEDGER_UNVERIFIED");
        const { order, actorId } = await makeOrder({ total: 10 });
        for (const amount of ["0.00", "-1.00", "1.234", "1000000000.00"]) await assert.rejects(recordReceipt(input(order, actorId, { amount })), (e) => e.code === "INVALID_AMOUNT");
        await assert.rejects(recordReceipt(input(order, actorId, { amount: 1 })), (e) => e.code === "INVALID_AMOUNT");
        await assert.rejects(recordReceipt(input(order, actorId, { paymentMethod: "Card" })), (e) => e.code === "INVALID_PAYMENT_METHOD");
        await assert.rejects(recordReceipt(input(order, actorId, { amount: "11.00" })), (e) => e.code === "PAYMENT_OVERPAYMENT");
        await assert.rejects(recordRefund(input(order, actorId, { reason: " " })), (e) => e.code === "INVALID_REFUND_REASON");
    });

    test("rejects missing and null ledger states", async () => {
        for (const state of [undefined, null]) {
            const { order, actorId } = await makeOrder({ ledgerState: state });
            if (state === undefined) {
                await Order.collection.updateOne({ _id: order._id }, { $unset: { "payment.ledgerState": "" } });
            } else {
                await Order.collection.updateOne({ _id: order._id }, { $set: { "payment.ledgerState": null } });
            }
            await assert.rejects(recordReceipt(input(order, actorId)), (e) => e.code === "PAYMENT_LEDGER_UNVERIFIED");
            await Order.collection.deleteOne({ _id: order._id });
        }
    });

    test("supports matching idempotency replay and rejects conflicting reuse", async () => {
        const { order, actorId } = await makeOrder();
        const request = input(order, actorId, { idempotencyKey: "same-key", requestHash: "same-hash" });
        const first = await recordReceipt(request);
        const replay = await recordReceipt(request);
        assert.equal(replay.transaction._id.toString(), first.transaction._id.toString());
        await assert.rejects(recordReceipt({ ...request, amount: "11.00", requestHash: "different" }), (e) => e.code === "IDEMPOTENCY_KEY_CONFLICT");
        assert.equal(await PaymentTransaction.countDocuments({ order: order._id }), 1);
    });

    test("binds idempotency replay to order and complete request context", async () => {
        const first = await makeOrder();
        const second = await makeOrder();
        const request = input(first.order, first.actorId, { idempotencyKey: "context-key", requestHash: "context-hash" });
        const posted = await recordReceipt(request);
        const replay = await recordReceipt(request);
        assert.equal(replay.transaction._id.toString(), posted.transaction._id.toString());

        for (const conflicting of [
            { ...request, orderId: second.order._id },
            { ...request, amount: "9.00" },
            { ...request, paymentMethod: "Google Pay" },
            { ...request, requestHash: "other-hash" },
        ]) {
            await assert.rejects(recordReceipt(conflicting), (error) => error.code === "IDEMPOTENCY_KEY_CONFLICT");
        }
        await assert.rejects(recordRefund({ ...request, reason: "Correction" }), (error) => error.code === "IDEMPOTENCY_KEY_CONFLICT");
        assert.equal(await PaymentTransaction.countDocuments({ idempotencyKey: "context-key" }), 1);
    });

    test("matching replay remains available after ledger verification changes", async () => {
        const { order, actorId } = await makeOrder();
        const request = input(order, actorId, { idempotencyKey: "state-replay", requestHash: "state-replay-hash" });
        const posted = await recordReceipt(request);
        await Order.collection.updateOne({ _id: order._id }, { $set: { "payment.ledgerState": "UNVERIFIED" } });
        const replay = await recordReceipt(request);
        assert.equal(replay.transaction._id.toString(), posted.transaction._id.toString());
        assert.equal(await PaymentTransaction.countDocuments({ order: order._id }), 1);
    });

    test("allows refunds after cancellation and never creates an automatic refund", async () => {
        const { order, actorId } = await makeOrder({ status: "Cancelled" });
        await recordReceipt(input(order, actorId, { amount: "20.00" }));
        const refund = await recordRefund(input(order, actorId, { amount: "20.00", reason: "Cancelled order" }));
        assert.equal(refund.balance.netPaid, "0.00");
        assert.equal(await PaymentTransaction.countDocuments({ order: order._id, type: "REFUND" }), 1);
    });

    test("serializes chronological history and rejects an existing balance above the current total", async () => {
        const { order, actorId } = await makeOrder({ total: 10 });
        await PaymentTransaction.create({ order: order._id, type: "OPENING_BALANCE", amount: "11.00", reason: "Legacy reconciliation", performedBy: actorId, idempotencyKey: "opening", requestHash: "opening" });
        await assert.rejects(getPaymentHistory({ orderId: order._id }), (e) => e.code === "PAYMENT_BALANCE_EXCEEDS_ORDER_TOTAL");
    });

    test("includes a valid opening balance in net paid without fabricating a receipt", async () => {
        const { order, actorId } = await makeOrder({ total: 100 });
        await PaymentTransaction.create({ order: order._id, type: "OPENING_BALANCE", amount: "25.00", reason: "Legacy reconciliation", performedBy: actorId, idempotencyKey: "opening-valid", requestHash: "opening-valid" });
        const history = await getPaymentHistory({ orderId: order._id });
        assert.equal(history.netPaid, "25.00");
        assert.equal(history.transactions.length, 1);
        assert.equal(history.transactions[0].type, "OPENING_BALANCE");
    });

    test("rolls back a failed transaction insertion", async () => {
        const { order, actorId } = await makeOrder();
        const originalSave = PaymentTransaction.prototype.save;
        PaymentTransaction.prototype.save = async function () {
            throw new Error("injected payment insert failure");
        };
        try {
            await assert.rejects(recordReceipt(input(order, actorId)), /injected payment insert failure/);
        } finally {
            PaymentTransaction.prototype.save = originalSave;
        }
        assert.equal(await PaymentTransaction.countDocuments({ order: order._id }), 0);
        assert.equal((await Order.findById(order._id)).__v, order.__v);
    });

    test("recovers a matching transaction after duplicate-key abort and fresh lookup", async () => {
        const { order, actorId } = await makeOrder({ total: 100 });
        const request = input(order, actorId, { amount: "12.34", idempotencyKey: "duplicate-recovery-key", requestHash: "duplicate-recovery-hash" });
        const winnerId = new mongoose.Types.ObjectId();
        let aborted = false;
        let lookupCount = 0;
        const originalStartSession = mongoose.startSession;
        const originalFindOne = PaymentTransaction.findOne;
        const originalSave = PaymentTransaction.prototype.save;
        mongoose.startSession = async (...args) => {
            const session = await originalStartSession(...args);
            const originalAbort = session.abortTransaction.bind(session);
            session.abortTransaction = async (...abortArgs) => {
                const result = await originalAbort(...abortArgs);
                aborted = true;
                await PaymentTransaction.collection.insertOne({ _id: winnerId, order: order._id, type: "RECEIPT", amount: mongoose.Types.Decimal128.fromString("12.34"), paymentMethod: "Cash", performedBy: actorId, idempotencyKey: request.idempotencyKey, requestHash: request.requestHash, status: "POSTED", occurredAt: new Date() });
                return result;
            };
            return session;
        };
        PaymentTransaction.findOne = (...args) => {
            lookupCount += 1;
            if (lookupCount === 2) assert.equal(aborted, true);
            return originalFindOne.apply(PaymentTransaction, args);
        };
        PaymentTransaction.prototype.save = async () => {
            const error = new Error("duplicate idempotency key");
            error.code = 11000;
            error.keyPattern = { idempotencyKey: 1 };
            throw error;
        };
        try {
            const result = await recordReceipt(request);
            assert.equal(result.transaction._id.toString(), winnerId.toString());
            assert.equal(result.balance.netPaid, "12.34");
            assert.equal(result.balance.outstanding, "87.66");
            assert.equal(aborted, true);
            assert.equal(lookupCount, 2);
            assert.equal(await PaymentTransaction.countDocuments({ idempotencyKey: request.idempotencyKey }), 1);
            assert.equal((await getPaymentHistory({ orderId: order._id })).netPaid, "12.34");
        } finally {
            mongoose.startSession = originalStartSession;
            PaymentTransaction.findOne = originalFindOne;
            PaymentTransaction.prototype.save = originalSave;
        }
    });

    test("keeps the same idempotency key across a transient transaction retry", async () => {
        const { order, actorId } = await makeOrder();
        const request = input(order, actorId, { idempotencyKey: "retry-key", requestHash: "retry-hash" });
        const originalSave = PaymentTransaction.prototype.save;
        let attempts = 0;
        PaymentTransaction.prototype.save = async function (...args) {
            attempts += 1;
            if (attempts === 1) {
                const error = new Error("injected transient payment failure");
                error.code = 112;
                error.hasErrorLabel = (label) => label === "TransientTransactionError";
                throw error;
            }
            return originalSave.apply(this, args);
        };
        try {
            const result = await recordReceipt(request);
            assert.equal(result.transaction.idempotencyKey, "retry-key");
        } finally {
            PaymentTransaction.prototype.save = originalSave;
        }
        assert.equal(attempts, 2);
        assert.equal(await PaymentTransaction.countDocuments({ order: order._id }), 1);
    });

    test("concurrent receipts cannot overpay", async () => {
        const { order, actorId } = await makeOrder({ total: 10 });
        const results = await Promise.allSettled([
            recordReceipt(input(order, actorId, { amount: "10.00", idempotencyKey: "r1" })),
            recordReceipt(input(order, actorId, { amount: "10.00", idempotencyKey: "r2" })),
        ]);
        assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
        assert.equal(await PaymentTransaction.countDocuments({ order: order._id }), 1);
    });

    test("concurrent global key collision across orders returns a safe conflict", async () => {
        const first = await makeOrder();
        const second = await makeOrder();
        const key = "concurrent-global-key";
        const results = await Promise.allSettled([
            recordReceipt(input(first.order, first.actorId, { idempotencyKey: key, requestHash: "first" })),
            recordReceipt(input(second.order, second.actorId, { idempotencyKey: key, requestHash: "second" })),
        ]);
        assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
        const rejected = results.find((result) => result.status === "rejected");
        assert.equal(rejected.reason.code, "IDEMPOTENCY_KEY_CONFLICT");
        assert.equal(await PaymentTransaction.countDocuments({ idempotencyKey: key }), 1);
        assert.equal(rejected.reason.transaction, undefined);
    });

    test("concurrent identical requests replay the same persisted transaction", async () => {
        const { order, actorId } = await makeOrder();
        const request = input(order, actorId, { idempotencyKey: "concurrent-replay-key", requestHash: "same-context" });
        const results = await Promise.all([
            recordReceipt(request),
            recordReceipt(request),
        ]);
        assert.equal(results[0].transaction._id.toString(), results[1].transaction._id.toString());
        assert.equal(await PaymentTransaction.countDocuments({ order: order._id }), 1);
    });

    test("concurrent refunds cannot over-refund", async () => {
        const { order, actorId } = await makeOrder({ total: 10 });
        await recordReceipt(input(order, actorId, { amount: "10.00", idempotencyKey: "refund-seed" }));
        const results = await Promise.allSettled([
            recordRefund(input(order, actorId, { amount: "10.00", reason: "Refund one", idempotencyKey: "refund-one" })),
            recordRefund(input(order, actorId, { amount: "10.00", reason: "Refund two", idempotencyKey: "refund-two" })),
        ]);
        assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
        assert.equal(await PaymentTransaction.countDocuments({ order: order._id, type: "REFUND" }), 1);
    });
});
