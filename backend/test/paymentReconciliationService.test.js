import assert from "node:assert/strict";
import { after, before, afterEach, describe, test } from "node:test";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import Order from "../src/models/Orders.js";
import PaymentTransaction from "../src/models/PaymentTransaction.js";
import PaymentReconciliationReservation from "../src/models/PaymentReconciliationReservation.js";
import OrderFinancialEvent from "../src/models/OrderFinancialEvent.js";
import { reconcileOpeningBalance } from "../src/services/paymentReconciliationService.js";
import { recordReceipt, recordRefund } from "../src/services/paymentLedgerService.js";

let repl;
const actorId = new mongoose.Types.ObjectId();
const makeOrder = async (advance = 25, total = 100) => Order.create({ customer: new mongoose.Types.ObjectId(), occasion: "Reconciliation", deliveryDate: new Date("2030-01-01"), deliveryTime: "12:00", orderType: "Pickup", items: [{ category: "Cake", name: "Test", quantity: 1, unit: "cake", unitPrice: 100 }], payment: { totalAmount: total, paymentMethod: "Cash", paymentStatus: "Pending", advancePaid: advance, remainingAmount: total - advance, ledgerState: "UNVERIFIED" } });
const input = (order, extra = {}) => ({ orderId: order._id, actorId, openingBalance: "25.00", reason: "Legacy reconciliation", idempotencyKey: `reconcile-${new mongoose.Types.ObjectId()}`, ...extra });

describe("payment reconciliation service", () => {
    before(async () => { repl = await MongoMemoryReplSet.create({ replSet: { count: 1 } }); await mongoose.connect(repl.getUri("payment_reconciliation_service_test")); });
    afterEach(async () => { await Order.collection.deleteMany({}); await PaymentTransaction.collection.deleteMany({}); await PaymentReconciliationReservation.collection.deleteMany({}); });
    after(async () => { await mongoose.disconnect(); await repl.stop(); });

    test("posts a positive opening balance and verifies projections", async () => {
        const order = await makeOrder();
        const result = await reconcileOpeningBalance(input(order));
        assert.equal(result.transaction.type, "OPENING_BALANCE");
        assert.equal(result.transaction.paymentMethod, undefined);
        const saved = await Order.findById(order._id).lean();
        assert.equal(saved.payment.ledgerState, "VERIFIED");
        assert.equal(saved.payment.remainingAmount, 75);
        assert.equal(saved.payment.paymentStatus, "Partially Paid");
        assert.equal(await PaymentTransaction.countDocuments({ order: order._id }), 1);
    });

    test("zero balance verifies without creating a transaction", async () => {
        const order = await makeOrder(0);
        const result = await reconcileOpeningBalance(input(order, { openingBalance: "0.00" }));
        assert.equal(result.transaction, null);
        assert.equal(await PaymentTransaction.countDocuments({ order: order._id }), 0);
        assert.equal((await Order.findById(order._id)).payment.ledgerState, "VERIFIED");
    });

    test("rejects mismatch, existing history, and verified new-key reconciliation", async () => {
        const order = await makeOrder();
        await assert.rejects(reconcileOpeningBalance(input(order, { openingBalance: "20.00" })), (e) => e.code === "LEGACY_BALANCE_MISMATCH");
        await PaymentTransaction.create({ order: order._id, type: "RECEIPT", amount: "1.00", paymentMethod: "Cash", performedBy: actorId, idempotencyKey: "old", requestHash: "old", status: "POSTED" });
        await assert.rejects(reconcileOpeningBalance(input(order)), (e) => e.code === "RECONCILIATION_CONFLICT");
    });

    test("matching positive and zero replays do not duplicate transactions", async () => {
        const positive = await makeOrder();
        const positiveInput = input(positive, { idempotencyKey: "positive-replay" });
        await reconcileOpeningBalance(positiveInput);
        await reconcileOpeningBalance(positiveInput);
        assert.equal(await PaymentTransaction.countDocuments({ order: positive._id }), 1);

        const zero = await makeOrder(0);
        const zeroInput = input(zero, { openingBalance: "0.00", idempotencyKey: "zero-replay" });
        await reconcileOpeningBalance(zeroInput);
        await reconcileOpeningBalance(zeroInput);
        assert.equal(await PaymentTransaction.countDocuments({ order: zero._id }), 0);
    });

    test("conflicts on changed request context and cross-order reuse", async () => {
        const first = await makeOrder();
        const second = await makeOrder();
        const request = input(first, { idempotencyKey: "shared-reconciliation-key" });
        await reconcileOpeningBalance(request);
        for (const changed of [
            { openingBalance: "24.00" },
            { reason: "Different reason" },
            { orderId: second._id },
        ]) await assert.rejects(reconcileOpeningBalance({ ...request, ...changed }), (e) => e.code === "IDEMPOTENCY_KEY_CONFLICT");
        await assert.rejects(reconcileOpeningBalance(input(first, { idempotencyKey: "new-key" })), (e) => e.code === "PAYMENT_LEDGER_ALREADY_VERIFIED");
    });

    test("rolls back the transaction and permits incomplete financial history", async () => {
        const order = await makeOrder();
        await OrderFinancialEvent.collection.insertOne({ order: order._id, eventType: "ADJUSTMENT", amount: mongoose.Types.Decimal128.fromString("0.00"), actor: actorId, idempotencyKey: "legacy-event", historyCompleteness: "LEGACY_INCOMPLETE", occurredAt: new Date() });
        const originalSave = Order.prototype.save;
        Order.prototype.save = async function () { throw new Error("forced reconciliation failure"); };
        try { await assert.rejects(reconcileOpeningBalance(input(order))); }
        finally { Order.prototype.save = originalSave; }
        assert.equal(await PaymentTransaction.countDocuments({ order: order._id }), 0);
        assert.equal((await Order.findById(order._id)).payment.ledgerState, "UNVERIFIED");
    });

    test("concurrent reconciliation creates one opening balance", async () => {
        const order = await makeOrder();
        const requests = [1, 2].map(() => reconcileOpeningBalance(input(order, { idempotencyKey: "concurrent-reconciliation" })));
        const results = await Promise.allSettled(requests);
        assert.ok(results.some((result) => result.status === "fulfilled"));
        assert.equal(await PaymentTransaction.countDocuments({ order: order._id }), 1);
    });

    test("recovers a cross-order idempotency collision after abort without leaking the winner", async () => {
        const loser = await makeOrder();
        const winner = await makeOrder();
        const request = input(loser, { idempotencyKey: "cross-order-reconciliation-collision" });
        const originalFindOne = PaymentTransaction.findOne;
        const originalSave = PaymentTransaction.prototype.save;
        let lookupCount = 0;
        let keyLookupCount = 0;
        PaymentTransaction.findOne = (...args) => {
            lookupCount += 1;
            if (args[0]?.idempotencyKey) keyLookupCount += 1;
            if (args[0]?.idempotencyKey && keyLookupCount === 2) {
                return {
                    session() { return this; },
                    select() { return this; },
                    then(resolve, reject) {
                        return PaymentTransaction.collection.insertOne({
                            order: winner._id,
                            type: "OPENING_BALANCE",
                            amount: mongoose.Types.Decimal128.fromString("25.00"),
                            reason: request.reason,
                            performedBy: actorId,
                            idempotencyKey: request.idempotencyKey,
                            requestHash: "winner-hash",
                            status: "POSTED",
                            occurredAt: new Date(),
                        }).then(() => originalFindOne.apply(PaymentTransaction, args).then(resolve, reject));
                    },
                };
            }
            return originalFindOne.apply(PaymentTransaction, args);
        };
        PaymentTransaction.prototype.save = async function () {
            const error = new Error("duplicate payment idempotency key");
            error.code = 11000;
            error.keyPattern = { idempotencyKey: 1 };
            error.index = "payment_transaction_idempotency_key_unique";
            throw error;
        };
        try {
            await assert.rejects(
                reconcileOpeningBalance(request),
                (error) => error.code === "IDEMPOTENCY_KEY_CONFLICT" && error.transaction === undefined
            );
        } finally {
            PaymentTransaction.findOne = originalFindOne;
            PaymentTransaction.prototype.save = originalSave;
        }
        assert.equal(keyLookupCount, 2);
        assert.equal(await PaymentTransaction.countDocuments({ idempotencyKey: request.idempotencyKey }), 1);
        assert.equal((await Order.findById(loser._id)).payment.ledgerState, "UNVERIFIED");
        assert.equal((await Order.findById(winner._id)).payment.ledgerState, "UNVERIFIED");
    });

    test("replays original reconciliation after later receipt or refund", async () => {
        const positive = await makeOrder();
        const positiveRequest = input(positive, { idempotencyKey: "replay-after-receipt" });
        const original = await reconcileOpeningBalance(positiveRequest);
        await recordReceipt({ orderId: positive._id, actorId, amount: "10.00", paymentMethod: "Cash", idempotencyKey: "later-receipt", requestHash: "later-receipt" });
        const receiptReplay = await reconcileOpeningBalance(positiveRequest);
        assert.equal(receiptReplay.transaction._id.toString(), original.transaction._id.toString());
        assert.equal(await PaymentTransaction.countDocuments({ order: positive._id }), 2);

        const refundOrder = await makeOrder();
        const refundRequest = input(refundOrder, { idempotencyKey: "replay-after-refund" });
        const refundOriginal = await reconcileOpeningBalance(refundRequest);
        await recordRefund({ orderId: refundOrder._id, actorId, amount: "5.00", reason: "Correction", idempotencyKey: "later-refund", requestHash: "later-refund" });
        const refundReplay = await reconcileOpeningBalance(refundRequest);
        assert.equal(refundReplay.transaction._id.toString(), refundOriginal.transaction._id.toString());
    });

    test("replays zero reconciliation after a later receipt", async () => {
        const order = await makeOrder(0);
        const request = input(order, { openingBalance: "0.00", idempotencyKey: "zero-after-receipt" });
        await reconcileOpeningBalance(request);
        await recordReceipt({ orderId: order._id, actorId, amount: "10.00", paymentMethod: "Cash", idempotencyKey: "zero-later-receipt", requestHash: "zero-later-receipt" });
        const replay = await reconcileOpeningBalance(request);
        assert.equal(replay.transaction, null);
    });
});
