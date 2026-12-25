import assert from "node:assert/strict";
import { after, before, afterEach, describe, test } from "node:test";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import jwt from "jsonwebtoken";
import request from "supertest";
import app from "../src/app.js";
import Order from "../src/models/Orders.js";
import PaymentTransaction from "../src/models/PaymentTransaction.js";
import PaymentReconciliationReservation from "../src/models/PaymentReconciliationReservation.js";
import User from "../src/models/User.js";

process.env.JWT_SECRET = "payment-reconciliation-api-test-secret";
let repl; let ownerToken; let employeeToken; let counter = 1;
const auth = (token) => ({ Authorization: `Bearer ${token}` });
const user = async (role) => { const value = await User.create({ name: role, email: `${role}-${new mongoose.Types.ObjectId()}@test.invalid`, phone: String(9100000000 + counter++), password: "Password-123", role }); return jwt.sign({ id: value._id, tokenVersion: value.tokenVersion }, process.env.JWT_SECRET); };
const makeOrder = (advance = 25) => Order.create({ customer: new mongoose.Types.ObjectId(), occasion: "Reconciliation API", deliveryDate: new Date("2030-01-01"), deliveryTime: "12:00", orderType: "Pickup", items: [{ category: "Cake", name: "Test", quantity: 1, unit: "cake", unitPrice: 100 }], payment: { totalAmount: 100, paymentMethod: "Cash", paymentStatus: "Pending", advancePaid: advance, remainingAmount: 100 - advance, ledgerState: "UNVERIFIED" } });

describe("Payment reconciliation API", () => {
    before(async () => { repl = await MongoMemoryReplSet.create({ replSet: { count: 1 } }); await mongoose.connect(repl.getUri("payment_reconciliation_api_test")); ownerToken = await user("owner"); employeeToken = await user("employee"); });
    afterEach(async () => { await Order.collection.deleteMany({}); await PaymentTransaction.collection.deleteMany({}); await PaymentReconciliationReservation.collection.deleteMany({}); });
    after(async () => { await mongoose.disconnect(); await repl.stop(); });

    test("owner reconciles positive and zero balances with replay", async () => {
        const order = await makeOrder();
        const body = { openingBalance: "25.00", reason: "Legacy records", idempotencyKey: "api-reconcile" };
        const first = await request(app).post(`/api/orders/${order._id}/payments/reconciliation`).set(auth(ownerToken)).send(body);
        assert.equal(first.status, 201, first.text);
        assert.equal(first.body.data.transaction.type, "OPENING_BALANCE");
        const replay = await request(app).post(`/api/orders/${order._id}/payments/reconciliation`).set(auth(ownerToken)).send(body);
        assert.equal(replay.status, 201, replay.text);
        assert.equal(await PaymentTransaction.countDocuments({ order: order._id }), 1);
        const zero = await makeOrder(0);
        const zeroResponse = await request(app).post(`/api/orders/${zero._id}/payments/reconciliation`).set(auth(ownerToken)).send({ openingBalance: "0.00", reason: "No legacy payment", idempotencyKey: "api-zero" });
        assert.equal(zeroResponse.status, 201, zeroResponse.text);
        assert.equal(zeroResponse.body.data.transaction, null);
    });

    test("authorization, validation, missing orders and conflicts are mapped", async () => {
        const order = await makeOrder();
        const body = { openingBalance: "25.00", reason: "Legacy records", idempotencyKey: "api-auth" };
        assert.equal((await request(app).post(`/api/orders/${order._id}/payments/reconciliation`).set(auth(employeeToken)).send(body)).status, 403);
        assert.equal((await request(app).post(`/api/orders/${order._id}/payments/reconciliation`).send(body)).status, 401);
        assert.equal((await request(app).post("/api/orders/not-an-id/payments/reconciliation").set(auth(ownerToken)).send(body)).status, 400);
        assert.equal((await request(app).post(`/api/orders/${order._id}/payments/reconciliation`).set(auth(ownerToken)).send({ openingBalance: "25.00", reason: "", idempotencyKey: "" })).status, 400);
        const first = await request(app).post(`/api/orders/${order._id}/payments/reconciliation`).set(auth(ownerToken)).send(body);
        assert.equal(first.status, 201);
        const conflict = await request(app).post(`/api/orders/${order._id}/payments/reconciliation`).set(auth(ownerToken)).send({ ...body, reason: "Changed" });
        assert.equal(conflict.status, 409);
        assert.equal(conflict.body.code, "IDEMPOTENCY_KEY_CONFLICT");
    });

    test("validates missing order and required reconciliation fields", async () => {
        const missingOrderId = new mongoose.Types.ObjectId();
        const valid = { openingBalance: "25.00", reason: "Legacy records", idempotencyKey: "required-fields" };
        const missingOrder = await request(app).post(`/api/orders/${missingOrderId}/payments/reconciliation`).set(auth(ownerToken)).send(valid);
        assert.equal(missingOrder.status, 404, missingOrder.text);

        const order = await makeOrder();
        for (const body of [
            { reason: valid.reason, idempotencyKey: "missing-amount" },
            { openingBalance: "25.00", idempotencyKey: "missing-reason" },
            { openingBalance: "25.00", reason: valid.reason },
        ]) {
            const response = await request(app).post(`/api/orders/${order._id}/payments/reconciliation`).set(auth(ownerToken)).send(body);
            assert.equal(response.status, 400, response.text);
        }
    });

    test("maps legacy balance and projection inconsistencies", async () => {
        const order = await makeOrder();
        const mismatch = await request(app).post(`/api/orders/${order._id}/payments/reconciliation`).set(auth(ownerToken)).send({ openingBalance: "20.00", reason: "Legacy records", idempotencyKey: "legacy-mismatch" });
        assert.equal(mismatch.status, 409, mismatch.text);
        assert.equal(mismatch.body.code, "LEGACY_BALANCE_MISMATCH");

        order.payment.remainingAmount = 99;
        await order.save();
        const inconsistent = await request(app).post(`/api/orders/${order._id}/payments/reconciliation`).set(auth(ownerToken)).send({ openingBalance: "25.00", reason: "Legacy records", idempotencyKey: "legacy-inconsistent" });
        assert.equal(inconsistent.status, 409, inconsistent.text);
        assert.equal(inconsistent.body.code, "INVALID_LEGACY_PAYMENT_DATA");
    });

    test("ignores client-supplied server-managed reconciliation fields", async () => {
        const order = await makeOrder();
        const response = await request(app)
            .post(`/api/orders/${order._id}/payments/reconciliation`)
            .set(auth(ownerToken))
            .send({
                openingBalance: "25.00",
                reason: "Legacy records",
                idempotencyKey: "server-managed-fields",
                actorId: new mongoose.Types.ObjectId().toString(),
                ledgerState: "VERIFIED",
                reconciliation: { actorId: new mongoose.Types.ObjectId().toString(), reason: "Injected" },
                type: "RECEIPT",
                amount: "999.99",
                paymentMethod: "Google Pay",
                performedBy: new mongoose.Types.ObjectId().toString(),
            });
        assert.equal(response.status, 201, response.text);
        const persisted = await Order.findById(order._id).lean();
        assert.equal(persisted.payment.ledgerState, "VERIFIED");
        assert.equal(persisted.payment.reconciliation.actorId.toString(), jwt.decode(ownerToken).id.toString());
        assert.equal(persisted.payment.reconciliation.reason, "Legacy records");
        assert.equal(persisted.payment.advancePaid, 25);
        assert.equal(persisted.payment.remainingAmount, 75);
        assert.equal(await PaymentTransaction.countDocuments({ order: order._id }), 1);
    });
});
