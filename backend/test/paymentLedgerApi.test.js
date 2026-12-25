import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import jwt from "jsonwebtoken";
import request from "supertest";
import app from "../src/app.js";
import Order from "../src/models/Orders.js";
import PaymentTransaction from "../src/models/PaymentTransaction.js";
import User from "../src/models/User.js";

process.env.JWT_SECRET = "payment-ledger-api-test-secret";
let repl;
let ownerToken;
let employeeToken;
let phoneCounter = 1;
const auth = (token) => ({ Authorization: `Bearer ${token}` });

const makeUser = async (email, role) => {
    const user = await User.create({ name: role, email, phone: String(9000000000 + phoneCounter++), password: "Password-123", role });
    return { user, token: jwt.sign({ id: user._id, tokenVersion: user.tokenVersion }, process.env.JWT_SECRET) };
};
const makeOrder = () => Order.create({
    customer: new mongoose.Types.ObjectId(), occasion: "Payment API", deliveryDate: new Date("2030-01-01"), deliveryTime: "12:00", orderType: "Pickup",
    items: [{ category: "Cake", name: "Test", quantity: 1, unit: "cake", unitPrice: 100 }],
    payment: { totalAmount: 100, remainingAmount: 100, ledgerState: "VERIFIED" },
});

describe("Payment ledger API", () => {
    before(async () => {
        repl = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
        await mongoose.connect(repl.getUri("bakers_at_home_payment_api_test"));
        ownerToken = (await makeUser(`payment-owner-${new mongoose.Types.ObjectId()}@test.invalid`, "owner")).token;
        employeeToken = (await makeUser(`payment-employee-${new mongoose.Types.ObjectId()}@test.invalid`, "employee")).token;
    });
    after(async () => { await mongoose.disconnect(); await repl.stop(); });
    test("owner can record receipts and owner/employee can read history", async () => {
        const order = await makeOrder();
        const receipt = await request(app).post(`/api/orders/${order._id}/payments/receipts`).set(auth(ownerToken)).set("Idempotency-Key", "api-receipt").send({ amount: "25.10", paymentMethod: "Cash" });
        assert.equal(receipt.status, 201, receipt.text);
        assert.equal(receipt.body.data.balance.netPaid, "25.10");
        const history = await request(app).get(`/api/orders/${order._id}/payments`).set(auth(employeeToken));
        assert.equal(history.status, 200, history.text);
        assert.equal(history.body.data.transactions.length, 1);
    });
    test("refunds require owner authorization and preserve idempotent replay", async () => {
        const order = await makeOrder();
        await request(app).post(`/api/orders/${order._id}/payments/receipts`).set(auth(ownerToken)).set("Idempotency-Key", "api-refund-seed").send({ amount: "20.00", paymentMethod: "Google Pay" });
        const body = { amount: "5.00", reason: "Correction" };
        const first = await request(app).post(`/api/orders/${order._id}/payments/refunds`).set(auth(ownerToken)).set("Idempotency-Key", "api-refund").send(body);
        const replay = await request(app).post(`/api/orders/${order._id}/payments/refunds`).set(auth(ownerToken)).set("Idempotency-Key", "api-refund").send(body);
        assert.equal(first.status, 201, first.text);
        assert.equal(replay.status, 201, replay.text);
        assert.equal(first.body.data.transaction._id, replay.body.data.transaction._id);
        assert.equal(await PaymentTransaction.countDocuments({ order: order._id, type: "REFUND" }), 1);
        const employee = await request(app).post(`/api/orders/${order._id}/payments/refunds`).set(auth(employeeToken)).set("Idempotency-Key", "employee-refund").send(body);
        assert.equal(employee.status, 403);
    });

    test("employees cannot create receipts", async () => {
        const order = await makeOrder();
        const response = await request(app).post(`/api/orders/${order._id}/payments/receipts`).set(auth(employeeToken)).set("Idempotency-Key", "employee-receipt").send({ amount: "10.00", paymentMethod: "Cash" });
        assert.equal(response.status, 403);
    });

    test("owner and employee can read payment history", async () => {
        const order = await makeOrder();
        for (const token of [ownerToken, employeeToken]) {
            const response = await request(app).get(`/api/orders/${order._id}/payments`).set(auth(token));
            assert.equal(response.status, 200, response.text);
        }
    });

    test("unverified ledgers reject receipts and refunds", async () => {
        const order = await Order.create({
            customer: new mongoose.Types.ObjectId(), occasion: "Unverified API", deliveryDate: new Date("2030-01-01"), deliveryTime: "12:00", orderType: "Pickup",
            items: [{ category: "Cake", name: "Test", quantity: 1, unit: "cake", unitPrice: 100 }],
            payment: { totalAmount: 100, remainingAmount: 100, ledgerState: "UNVERIFIED" },
        });
        const receipt = await request(app).post(`/api/orders/${order._id}/payments/receipts`).set(auth(ownerToken)).set("Idempotency-Key", "unverified-receipt").send({ amount: "10.00", paymentMethod: "Cash" });
        const refund = await request(app).post(`/api/orders/${order._id}/payments/refunds`).set(auth(ownerToken)).set("Idempotency-Key", "unverified-refund").send({ amount: "1.00", reason: "Correction" });
        assert.equal(receipt.status, 409);
        assert.equal(refund.status, 409);
        assert.equal(receipt.body.code, "PAYMENT_LEDGER_UNVERIFIED");
        assert.equal(refund.body.code, "PAYMENT_LEDGER_UNVERIFIED");
    });

    test("validates amounts, methods, and refund reasons", async () => {
        const order = await makeOrder();
        const invalidAmounts = await request(app).post(`/api/orders/${order._id}/payments/receipts`).set(auth(ownerToken)).set("Idempotency-Key", "invalid-amount").send({ amount: "1.234", paymentMethod: "Cash" });
        const invalidMethod = await request(app).post(`/api/orders/${order._id}/payments/receipts`).set(auth(ownerToken)).set("Idempotency-Key", "invalid-method").send({ amount: "1.00", paymentMethod: "Card" });
        const missingReason = await request(app).post(`/api/orders/${order._id}/payments/refunds`).set(auth(ownerToken)).set("Idempotency-Key", "missing-reason").send({ amount: "1.00" });
        assert.equal(invalidAmounts.status, 400);
        assert.equal(invalidMethod.status, 400);
        assert.equal(missingReason.status, 400);
    });

    test("rejects overpayment and over-refund", async () => {
        const order = await makeOrder();
        const overpayment = await request(app).post(`/api/orders/${order._id}/payments/receipts`).set(auth(ownerToken)).set("Idempotency-Key", "overpayment").send({ amount: "100.01", paymentMethod: "Cash" });
        assert.equal(overpayment.status, 409);
        await request(app).post(`/api/orders/${order._id}/payments/receipts`).set(auth(ownerToken)).set("Idempotency-Key", "refund-seed-api").send({ amount: "10.00", paymentMethod: "Cash" });
        const overrefund = await request(app).post(`/api/orders/${order._id}/payments/refunds`).set(auth(ownerToken)).set("Idempotency-Key", "overrefund").send({ amount: "10.01", reason: "Too much" });
        assert.equal(overrefund.status, 409);
        assert.equal(overrefund.body.code, "REFUND_EXCEEDS_PAID_BALANCE");
    });

    test("rejects idempotency reuse with a different order, method, or reason", async () => {
        const first = await makeOrder();
        const second = await makeOrder();
        const key = "api-context-conflict";
        const original = { amount: "10.00", paymentMethod: "Cash" };
        const posted = await request(app).post(`/api/orders/${first._id}/payments/receipts`).set(auth(ownerToken)).set("Idempotency-Key", key).send(original);
        assert.equal(posted.status, 201, posted.text);
        const differentOrder = await request(app).post(`/api/orders/${second._id}/payments/receipts`).set(auth(ownerToken)).set("Idempotency-Key", key).send(original);
        const differentMethod = await request(app).post(`/api/orders/${first._id}/payments/receipts`).set(auth(ownerToken)).set("Idempotency-Key", key).send({ ...original, paymentMethod: "Google Pay" });
        assert.equal(differentOrder.status, 409);
        assert.equal(differentMethod.status, 409);

        const refundKey = "api-reason-conflict";
        await request(app).post(`/api/orders/${first._id}/payments/refunds`).set(auth(ownerToken)).set("Idempotency-Key", "reason-seed").send({ amount: "1.00", reason: "Initial" });
        const refund = await request(app).post(`/api/orders/${first._id}/payments/refunds`).set(auth(ownerToken)).set("Idempotency-Key", refundKey).send({ amount: "1.00", reason: "First reason" });
        const reasonConflict = await request(app).post(`/api/orders/${first._id}/payments/refunds`).set(auth(ownerToken)).set("Idempotency-Key", refundKey).send({ amount: "1.00", reason: "Second reason" });
        assert.equal(refund.status, 201, refund.text);
        assert.equal(reasonConflict.status, 409);
    });

    test("rejects invalid order IDs and missing or blank idempotency keys", async () => {
        const invalidId = await request(app).get("/api/orders/not-an-id/payments").set(auth(ownerToken));
        assert.equal(invalidId.status, 400);
        const order = await makeOrder();
        const missing = await request(app).post(`/api/orders/${order._id}/payments/receipts`).set(auth(ownerToken)).send({ amount: "1.00", paymentMethod: "Cash" });
        const blank = await request(app).post(`/api/orders/${order._id}/payments/receipts`).set(auth(ownerToken)).set("Idempotency-Key", "   ").send({ amount: "1.00", paymentMethod: "Cash" });
        assert.equal(missing.status, 400);
        assert.equal(blank.status, 400);
        assert.equal(missing.body.code, "INVALID_IDEMPOTENCY_KEY");
        assert.equal(blank.body.code, "INVALID_IDEMPOTENCY_KEY");
    });
    test("maps validation, missing-order, conflict, and authentication errors", async () => {
        const order = await makeOrder();
        const missingAuth = await request(app).get(`/api/orders/${order._id}/payments`);
        assert.equal(missingAuth.status, 401);
        const invalid = await request(app).post(`/api/orders/${order._id}/payments/receipts`).set(auth(ownerToken)).send({ amount: "10.00", paymentMethod: "Cash" });
        assert.equal(invalid.status, 400);
        assert.equal(invalid.body.code, "INVALID_IDEMPOTENCY_KEY");
        const missing = await request(app).get(`/api/orders/${new mongoose.Types.ObjectId()}/payments`).set(auth(ownerToken));
        assert.equal(missing.status, 404);
        const receipt = await request(app).post(`/api/orders/${order._id}/payments/receipts`).set(auth(ownerToken)).set("Idempotency-Key", "api-conflict").send({ amount: "10.00", paymentMethod: "Cash" });
        assert.equal(receipt.status, 201);
        const conflict = await request(app).post(`/api/orders/${order._id}/payments/receipts`).set(auth(ownerToken)).set("Idempotency-Key", "api-conflict").send({ amount: "11.00", paymentMethod: "Cash" });
        assert.equal(conflict.status, 409);
        assert.equal(conflict.body.code, "IDEMPOTENCY_KEY_CONFLICT");
    });
});
