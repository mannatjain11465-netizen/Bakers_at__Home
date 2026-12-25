import assert from "node:assert/strict";
import {
    after,
    afterEach,
    before,
    beforeEach,
    describe,
    test,
} from "node:test";
import mongoose from "mongoose";
import {
    MongoMemoryReplSet,
    MongoMemoryServer,
} from "mongodb-memory-server";
import request from "supertest";

import app from "../src/app.js";
import Ingredient from "../src/models/Ingredient.js";
import Order from "../src/models/Orders.js";
import OrderFinancialEvent from "../src/models/OrderFinancialEvent.js";
import ProductionConsumption from "../src/models/ProductionConsumption.js";
import StockMovement from "../src/models/StockMovement.js";
import User from "../src/models/User.js";
import { createOrderWithFinancialEvent } from "../src/services/orderFinancialEventService.js";

const TEST_JWT_SECRET = "order-financial-event-api-test-secret";
const TEST_JWT_EXPIRES_IN = "1h";
const TEST_DATABASE_NAME = "bakers_at_home_order_financial_event_api_test";
const EVENT_COLLECTION = "orderfinancialevents";
const OBJECT_ID = mongoose.Types.ObjectId;

process.env.JWT_SECRET = TEST_JWT_SECRET;
process.env.JWT_EXPIRES_IN = TEST_JWT_EXPIRES_IN;

const ownerCredentials = {
    email: "financial-event-owner@test.invalid",
    password: "Financial-event-owner-password-123",
};

const employeeCredentials = {
    email: "financial-event-employee@test.invalid",
    password: "Financial-event-employee-password-123",
};

let memoryReplicaSet;
let standaloneMongoServer;
let ownerToken;
let employeeToken;
let ownerId;
let employeeId;
let rejectingEventValidator = false;

const auth = (token) => ({ Authorization: `Bearer ${token}` });

const orderPayload = ({
    status = "Inquiry",
    totalAmount = "10.00",
} = {}) => ({
    customer: new OBJECT_ID().toString(),
    occasion: "Financial event API test",
    deliveryDate: "2030-01-01T00:00:00.000Z",
    deliveryTime: "12:00 PM",
    orderType: "Pickup",
    items: [
        {
            category: "Cake",
            name: "Test cake",
            quantity: 1,
            unit: "cake",
            unitPrice: 10,
        },
    ],
    payment: {
        totalAmount,
        paymentMethod: "Cash",
        paymentStatus: "Pending",
        advancePaid: "0.00",
        remainingAmount: totalAmount,
    },
    status,
});

const orderUpdatePayload = (
    order,
    { status = order.status, totalAmount, discussionNotes } = {}
) => ({
    customer: order.customer.toString(),
    occasion: order.occasion,
    celebrant: order.celebrant?.toObject?.() ?? order.celebrant,
    guestCount: order.guestCount,
    deliveryDate: order.deliveryDate.toISOString(),
    deliveryTime: order.deliveryTime,
    orderType: order.orderType,
    address: order.address,
    items: order.items.map((item) => ({
        category: item.category,
        name: item.name,
        quantity: item.quantity,
        unit: item.unit,
        weight: item.weight,
        flavour: item.flavour,
        unitPrice: item.unitPrice,
    })),
    payment: {
        totalAmount: totalAmount ?? String(order.payment.totalAmount),
    },
    status,
    discussionNotes: discussionNotes ?? order.discussionNotes,
    referenceImages: order.referenceImages,
});

const postOrder = (body, token = ownerToken) => {
    let builder = request(app).post("/api/orders");
    if (token) builder = builder.set(auth(token));
    const payment = body.payment?.ledgerState
        ? body.payment
        : { totalAmount: body.payment.totalAmount };
    return builder.send({ ...body, payment });
};

const getEvents = async (orderId) =>
    mongoose.connection.db
        .collection(EVENT_COLLECTION)
        .find({ order: new OBJECT_ID(orderId) })
        .sort({ occurredAt: 1, _id: 1 })
        .toArray();

const allEvents = async () =>
    mongoose.connection.db
        .collection(EVENT_COLLECTION)
        .find({})
        .sort({ occurredAt: 1, _id: 1 })
        .toArray();

const decimalToMinorUnits = (value) => {
    const text = value?.toString?.() ?? String(value);
    const match = /^(-?)(0|[1-9]\d*)(?:\.(\d{1,2}))?$/.exec(text);
    assert.ok(match, `Expected an exact decimal amount, got '${text}'.`);

    const [, sign, whole, fraction = ""] = match;
    const minorUnits =
        BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0") || "0");
    return sign === "-" ? -minorUnits : minorUnits;
};

const minorUnitsToDecimal = (minorUnits) => {
    const sign = minorUnits < 0n ? "-" : "";
    const absolute = minorUnits < 0n ? -minorUnits : minorUnits;
    return `${sign}${absolute / 100n}.${String(absolute % 100n).padStart(2, "0")}`;
};

const assertMoney = (actual, expected) =>
    assert.equal(
        minorUnitsToDecimal(decimalToMinorUnits(actual)),
        expected
    );

const sumEventAmounts = (events) =>
    events.reduce(
        (sum, event) => sum + decimalToMinorUnits(event.amount),
        0n
    );

const financialEventSnapshot = (events) =>
    events.map((event) => ({
        _id: event._id.toString(),
        order: event.order.toString(),
        eventType: event.eventType,
        amount: event.amount.toString(),
        occurredAt: event.occurredAt.toISOString(),
        actor: event.actor.toString(),
        idempotencyKey: event.idempotencyKey,
        previousAmount: event.previousAmount?.toString() ?? null,
        newAmount: event.newAmount?.toString() ?? null,
        historyCompleteness: event.historyCompleteness,
        legacyMarker: event.legacyMarker,
        reason: event.reason ?? null,
    }));

const directOrder = (options = {}) =>
    Order.create(orderPayload(options));

const setRejectingEventValidator = async () => {
    const database = mongoose.connection.db;
    const exists = await database
        .listCollections({ name: EVENT_COLLECTION })
        .hasNext();
    if (!exists) {
        await database.createCollection(EVENT_COLLECTION);
    }

    await database.command({
        collMod: EVENT_COLLECTION,
        validator: {
            $jsonSchema: {
                bsonType: "object",
                required: ["testOnlyRejectEventWrites"],
            },
        },
        validationLevel: "strict",
        validationAction: "error",
    });
    rejectingEventValidator = true;
};

const restoreEventValidator = async () => {
    if (!rejectingEventValidator) return;

    await mongoose.connection.db.command({
        collMod: EVENT_COLLECTION,
        validator: {},
        validationLevel: "off",
        validationAction: "warn",
    });
    rejectingEventValidator = false;
};

const clearCollections = async () => {
    await restoreEventValidator();
    await Promise.all([
        Ingredient.deleteMany({}),
        Order.deleteMany({}),
        ProductionConsumption.deleteMany({}),
        StockMovement.deleteMany({}),
        User.deleteMany({}),
        mongoose.connection.db
            .collection(EVENT_COLLECTION)
            .deleteMany({}),
    ]);
};

const makeIngredient = () =>
    Ingredient.create({
        name: `Financial event test ingredient ${new OBJECT_ID()}`,
        category: "Baking",
        unit: "g",
        currentStock: 10,
        minimumStock: 0,
        costPerUnit: "0.045",
    });

describe("Order financial event API", () => {
    before(async () => {
        if (mongoose.connection.readyState !== 0) {
            throw new Error("Tests require a fresh Mongoose connection.");
        }

        memoryReplicaSet = await MongoMemoryReplSet.create({
            replSet: { count: 1 },
        });

        const testUri = memoryReplicaSet.getUri(TEST_DATABASE_NAME);
        const testHost = new URL(testUri).hostname;
        const allowedHosts = new Set([
            "127.0.0.1",
            "localhost",
            "[::1]",
            "::1",
        ]);

        if (!allowedHosts.has(testHost)) {
            throw new Error(
                "MongoDB Memory Replica Set returned a non-local URI."
            );
        }

        await mongoose.connect(testUri);

        if (
            mongoose.connection.host !== testHost ||
            mongoose.connection.name !==
                "bakers_at_home_order_financial_event_api_test"
        ) {
            throw new Error(
                "Mongoose did not connect to the isolated test database."
            );
        }

        await Promise.all([Order.init(), Ingredient.init(), User.init()]);
    });

    beforeEach(async () => {
        await clearCollections();

        const [owner, employee] = await Promise.all([
            User.create({
                name: "Financial Event Test Owner",
                ...ownerCredentials,
                phone: "5555552001",
                role: "owner",
            }),
            User.create({
                name: "Financial Event Test Employee",
                ...employeeCredentials,
                phone: "5555552002",
                role: "employee",
            }),
        ]);
        ownerId = owner._id.toString();
        employeeId = employee._id.toString();

        const [ownerLogin, employeeLogin] = await Promise.all([
            request(app).post("/api/auth/login").send(ownerCredentials),
            request(app).post("/api/auth/login").send(employeeCredentials),
        ]);
        assert.equal(ownerLogin.status, 200, ownerLogin.text);
        assert.equal(employeeLogin.status, 200, employeeLogin.text);
        ownerToken = ownerLogin.body.token;
        employeeToken = employeeLogin.body.token;
    });

    afterEach(async () => {
        if (mongoose.connection.readyState === 1) {
            await clearCollections();
        }
    });

    after(async () => {
        try {
            if (mongoose.connection.readyState !== 0) {
                await mongoose.disconnect();
            }
        } finally {
            if (memoryReplicaSet) {
                await memoryReplicaSet.stop();
            }
        }
    });

    test("creating a confirmed order atomically records its amount and actor", async () => {
        const response = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "2000.00" })
        );

        assert.equal(response.status, 201, response.text);
        const events = await getEvents(response.body.data._id);
        assert.equal(events.length, 1);
        assert.equal(events[0].eventType, "BOOKED");
        assertMoney(events[0].amount, "2000.00");
        assertMoney(events[0].newAmount, "2000.00");
        assert.equal(events[0].order.toString(), response.body.data._id);
        assert.equal(events[0].actor.toString(), ownerId);
        assert.equal(events[0].historyCompleteness, "COMPLETE");
        assert.ok(events[0].occurredAt instanceof Date);
        assert.ok(events[0].idempotencyKey);
    });

    test("creating any non-confirmed order creates no booking event", async () => {
        for (const status of [
            "Inquiry",
            "In Progress",
            "Ready",
            "Delivered",
            "Cancelled",
        ]) {
            const response = await postOrder(orderPayload({ status }));

            assert.equal(response.status, 201, response.text);
            assert.deepEqual(await getEvents(response.body.data._id), []);
        }
    });

    test("creating a confirmed order as an employee records that employee as actor", async () => {
        const response = await postOrder(
            orderPayload({ status: "Confirmed" }),
            employeeToken
        );

        assert.equal(response.status, 201, response.text);
        const events = await getEvents(response.body.data._id);
        assert.equal(events.length, 1);
        assert.equal(events[0].eventType, "BOOKED");
        assert.equal(events[0].actor.toString(), employeeId);
        assert.equal(events[0].historyCompleteness, "COMPLETE");
    });

    test("a general order update that confirms an order creates one booking event", async () => {
        const order = await directOrder({
            status: "In Progress",
            totalAmount: "125.50",
        });
        const response = await request(app)
            .put(`/api/orders/${order._id}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(order, { status: "Confirmed" }));

        assert.equal(response.status, 200, response.text);
        const events = await getEvents(order._id);
        assert.equal(events.length, 1);
        assert.equal(events[0].eventType, "BOOKED");
        assertMoney(events[0].amount, "125.50");
        assert.equal(events[0].order.toString(), order._id.toString());
        assert.equal(events[0].actor.toString(), ownerId);
        assert.equal(events[0].historyCompleteness, "COMPLETE");
    });

    test("a non-confirmed to confirmed transition creates one booking event", async () => {
        const order = await directOrder({ status: "Ready" });
        const response = await request(app)
            .put(`/api/orders/${order._id}/status`)
            .set(auth(ownerToken))
            .send({ status: "Confirmed" });

        assert.equal(response.status, 200, response.text);
        const events = await getEvents(order._id);
        assert.equal(events.length, 1);
        assert.equal(events[0].eventType, "BOOKED");
        assertMoney(events[0].amount, "10.00");
        assert.equal(events[0].actor.toString(), ownerId);
        assert.equal(events[0].historyCompleteness, "COMPLETE");
    });

    test("employees retain permission to confirm orders and create the booking event", async () => {
        const order = await directOrder();
        const response = await request(app)
            .put(`/api/orders/${order._id}/status`)
            .set(auth(employeeToken))
            .send({ status: "Confirmed" });

        assert.equal(response.status, 200, response.text);
        const events = await getEvents(order._id);
        assert.equal(events.length, 1);
        assert.equal(events[0].actor.toString(), employeeId);
    });

    test("concurrent confirmations create one booking event", async () => {
        const order = await directOrder();
        const [first, second] = await Promise.all([
            request(app)
                .put(`/api/orders/${order._id}/status`)
                .set(auth(ownerToken))
                .send({ status: "Confirmed" }),
            request(app)
                .put(`/api/orders/${order._id}/status`)
                .set(auth(employeeToken))
                .send({ status: "Confirmed" }),
        ]);

        assert.equal(first.status, 200, first.text);
        assert.equal(second.status, 200, second.text);
        const events = await getEvents(order._id);
        assert.equal(events.length, 1);
        assert.equal(events[0].eventType, "BOOKED");
        assertMoney(events[0].amount, "10.00");
    });

    test("repeated confirmation and unrelated edits do not duplicate booking events", async () => {
        const order = await directOrder();
        const firstConfirmation = await request(app)
            .put(`/api/orders/${order._id}/status`)
            .set(auth(ownerToken))
            .send({ status: "Confirmed" });
        const repeatedConfirmation = await request(app)
            .put(`/api/orders/${order._id}/status`)
            .set(auth(ownerToken))
            .send({ status: "Confirmed" });
        const confirmedOrder = await Order.findById(order._id);
        const unrelatedEdit = await request(app)
            .put(`/api/orders/${order._id}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(confirmedOrder, {
                discussionNotes: "Updated non-financial note",
            }));

        assert.equal(firstConfirmation.status, 200, firstConfirmation.text);
        assert.equal(repeatedConfirmation.status, 200, repeatedConfirmation.text);
        assert.equal(unrelatedEdit.status, 200, unrelatedEdit.text);
        const events = await getEvents(order._id);
        assert.equal(events.length, 1);
        assert.equal(events[0].eventType, "BOOKED");
    });

    test("re-confirmation after another status never creates another booking", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "10.00" })
        );
        const orderId = created.body.data._id;
        const moveToProgress = await request(app)
            .put(`/api/orders/${orderId}/status`)
            .set(auth(ownerToken))
            .send({ status: "In Progress" });
        const reconfirmation = await request(app)
            .put(`/api/orders/${orderId}/status`)
            .set(auth(ownerToken))
            .send({ status: "Confirmed" });
        const eventsAfterReconfirmation = await getEvents(orderId);
        const repeatedReconfirmation = await request(app)
            .put(`/api/orders/${orderId}/status`)
            .set(auth(ownerToken))
            .send({ status: "Confirmed" });
        const eventsAfterRepeat = await getEvents(orderId);

        assert.equal(moveToProgress.status, 200, moveToProgress.text);
        assert.equal(reconfirmation.status, 200, reconfirmation.text);
        assert.equal(repeatedReconfirmation.status, 200, repeatedReconfirmation.text);
        assert.equal((await Order.findById(orderId)).status, "Confirmed");
        assert.equal(
            eventsAfterReconfirmation.filter(({ eventType }) =>
                eventType === "BOOKED").length,
            1
        );
        assert.deepEqual(
            eventsAfterRepeat.map(({ _id, eventType, amount, idempotencyKey }) => ({
                _id: _id.toString(),
                eventType,
                amount: amount.toString(),
                idempotencyKey,
            })),
            eventsAfterReconfirmation.map(({ _id, eventType, amount, idempotencyKey }) => ({
                _id: _id.toString(),
                eventType,
                amount: amount.toString(),
                idempotencyKey,
            }))
        );
    });

    test("concurrent re-confirmation does not duplicate an existing booking", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "10.00" })
        );
        const orderId = created.body.data._id;
        const moveToReady = await request(app)
            .put(`/api/orders/${orderId}/status`)
            .set(auth(ownerToken))
            .send({ status: "Ready" });

        const [first, second] = await Promise.all([
            request(app)
                .put(`/api/orders/${orderId}/status`)
                .set(auth(ownerToken))
                .send({ status: "Confirmed" }),
            request(app)
                .put(`/api/orders/${orderId}/status`)
                .set(auth(employeeToken))
                .send({ status: "Confirmed" }),
        ]);

        assert.equal(moveToReady.status, 200, moveToReady.text);
        assert.equal(first.status, 200, first.text);
        assert.equal(second.status, 200, second.text);
        const events = await getEvents(orderId);
        assert.equal(events.filter(({ eventType }) =>
            eventType === "BOOKED").length, 1);
        assert.equal(events.length, 1);
    });

    test("increasing and decreasing a confirmed total records exact signed adjustments", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "2000.00" })
        );
        const orderId = created.body.data._id;
        const persisted = await Order.findById(orderId);

        const increase = await request(app)
            .put(`/api/orders/${orderId}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(persisted, { totalAmount: "2300.00" }));
        const afterIncrease = await Order.findById(orderId);
        const decrease = await request(app)
            .put(`/api/orders/${orderId}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(afterIncrease, { totalAmount: "1850.00" }));

        assert.equal(increase.status, 200, increase.text);
        assert.equal(decrease.status, 200, decrease.text);
        const events = await getEvents(orderId);
        assert.equal(events.length, 3);
        assert.deepEqual(events.map(({ eventType }) => eventType), [
            "BOOKED",
            "ADJUSTMENT",
            "ADJUSTMENT",
        ]);
        assertMoney(events[0].amount, "2000.00");
        assertMoney(events[1].amount, "300.00");
        assertMoney(events[1].previousAmount, "2000.00");
        assertMoney(events[1].newAmount, "2300.00");
        assertMoney(events[2].amount, "-450.00");
        assertMoney(events[2].previousAmount, "2300.00");
        assertMoney(events[2].newAmount, "1850.00");
        assert.equal(events[1].historyCompleteness, "COMPLETE");
        assert.equal(events[2].historyCompleteness, "COMPLETE");
    });

    test("decimal adjustments use exact decimal arithmetic rather than binary floating point", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "0.10" })
        );
        const persisted = await Order.findById(created.body.data._id);
        const response = await request(app)
            .put(`/api/orders/${created.body.data._id}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(persisted, { totalAmount: "0.20" }));

        assert.equal(response.status, 200, response.text);
        const events = await getEvents(created.body.data._id);
        assert.equal(events.length, 2);
        assertMoney(events[0].amount, "0.10");
        assertMoney(events[1].amount, "0.10");
        assertMoney(events[1].previousAmount, "0.10");
        assertMoney(events[1].newAmount, "0.20");
    });

    test("unchanged totals create no event and distinct amount changes remain distinct", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "10.00" })
        );
        const orderId = created.body.data._id;
        const first = await Order.findById(orderId);
        const unchanged = await request(app)
            .put(`/api/orders/${orderId}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(first, { totalAmount: "10.00" }));
        const beforeIncrease = await Order.findById(orderId);
        const increase = await request(app)
            .put(`/api/orders/${orderId}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(beforeIncrease, { totalAmount: "12.00" }));
        const beforeSecondIncrease = await Order.findById(orderId);
        const secondIncrease = await request(app)
            .put(`/api/orders/${orderId}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(beforeSecondIncrease, {
                totalAmount: "15.00",
            }));

        assert.equal(unchanged.status, 200, unchanged.text);
        assert.equal(increase.status, 200, increase.text);
        assert.equal(secondIncrease.status, 200, secondIncrease.text);
        const events = await getEvents(orderId);
        assert.equal(events.length, 3);
        assertMoney(events[1].amount, "2.00");
        assertMoney(events[2].amount, "3.00");
        assert.notEqual(events[1].idempotencyKey, events[2].idempotencyKey);
    });

    test("non-confirmed amount changes do not create booking or adjustment events", async () => {
        const order = await directOrder({
            status: "Inquiry",
            totalAmount: "20.00",
        });
        const response = await request(app)
            .put(`/api/orders/${order._id}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(order, { totalAmount: "30.00" }));

        assert.equal(response.status, 200, response.text);
        assert.deepEqual(await getEvents(order._id), []);
    });

    test("confirmed amount edits do not create a second BOOKED event", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "10.00" })
        );
        const order = await Order.findById(created.body.data._id);
        const response = await request(app)
            .put(`/api/orders/${order._id}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(order, { totalAmount: "11.00" }));

        assert.equal(response.status, 200, response.text);
        const events = await getEvents(order._id);
        assert.deepEqual(events.map(({ eventType }) => eventType), [
            "BOOKED",
            "ADJUSTMENT",
        ]);
    });

    test("payment-status changes are rejected without creating events", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "10.00" })
        );
        const order = await Order.findById(created.body.data._id);
        const payload = orderUpdatePayload(order);
        payload.payment.paymentStatus = "Paid";
        payload.payment.advancePaid = "10.00";
        payload.payment.remainingAmount = "0.00";
        const response = await request(app)
            .put(`/api/orders/${order._id}`)
            .set(auth(ownerToken))
            .send(payload);

        assert.equal(response.status, 400, response.text);
        const events = await getEvents(order._id);
        assert.equal(events.length, 1);
        assert.equal(events[0].eventType, "BOOKED");
    });

    test("total-only updates preserve protected payment projections and record the adjustment", async () => {
        const created = await postOrder(orderPayload({ status: "Confirmed", totalAmount: "10.00" }));
        const order = await Order.findById(created.body.data._id);
        const payload = orderUpdatePayload(order, { totalAmount: "12.50" });
        const response = await request(app).put(`/api/orders/${order._id}`).set(auth(ownerToken)).send(payload);
        assert.equal(response.status, 200, response.text);
        assert.equal(response.body.data.payment.totalAmount, 12.5);
        assert.equal(response.body.data.payment.advancePaid, order.payment.advancePaid);
        assert.equal(response.body.data.payment.remainingAmount, order.payment.remainingAmount);
        assert.equal(response.body.data.payment.paymentStatus, order.payment.paymentStatus);
        assert.equal(response.body.data.payment.paymentMethod, order.payment.paymentMethod);
        const events = await getEvents(order._id);
        assert.deepEqual(events.map(({ eventType }) => eventType), ["BOOKED", "ADJUSTMENT"]);
    });

    test("rejects zero, negative, over-limit, and over-precision order totals", async () => {
        for (const totalAmount of [
            0,
            "-1",
            1000000000,
            "1.234",
        ]) {
            const response = await postOrder(
                orderPayload({ totalAmount })
            );

            assert.ok(
                response.status < 200 || response.status >= 300,
                `Expected '${totalAmount}' to be rejected: ${response.text}`
            );
        }

        assert.deepEqual(await allEvents(), []);
    });

    test("accepts exact decimal totals including the configured maximum", async () => {
        for (const totalAmount of [1, 1.25, "999999999.99"]) {
            const response = await postOrder(
                orderPayload({ status: "Confirmed", totalAmount })
            );

            assert.equal(response.status, 201, response.text);
            const events = await getEvents(response.body.data._id);
            assert.equal(events.length, 1);
            assertMoney(
                events[0].amount,
                minorUnitsToDecimal(decimalToMinorUnits(totalAmount))
            );
        }
    });

    test("rejects invalid monetary changes without mutating a confirmed order", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "10.00" })
        );
        const orderId = created.body.data._id;

        for (const totalAmount of [0, "-1", 1000000000, "1.234"]) {
            const persisted = await Order.findById(orderId);
            const response = await request(app)
                .put(`/api/orders/${orderId}`)
                .set(auth(ownerToken))
                .send(orderUpdatePayload(persisted, { totalAmount }));

            assert.ok(
                response.status < 200 || response.status >= 300,
                `Expected update amount '${totalAmount}' to be rejected: ${response.text}`
            );
            assertMoney(
                (await Order.findById(orderId)).payment.totalAmount,
                "10.00"
            );
            assert.equal((await getEvents(orderId)).length, 1);
        }
    });

    test("cancelling a complete confirmed order reverses its outstanding booked value", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "2000.00" })
        );
        const response = await request(app)
            .put(`/api/orders/${created.body.data._id}/status`)
            .set(auth(employeeToken))
            .send({ status: "Cancelled" });

        assert.equal(response.status, 200, response.text);
        const events = await getEvents(created.body.data._id);
        assert.equal(events.length, 2);
        assert.equal(events[1].eventType, "CANCELLATION");
        assertMoney(events[1].amount, "-2000.00");
        assertMoney(events[1].previousAmount, "2000.00");
        assertMoney(events[1].newAmount, "0.00");
        assert.equal(events[1].historyCompleteness, "COMPLETE");
        assert.equal(events[1].legacyMarker, false);
        assert.equal(sumEventAmounts(events), 0n);
    });

    test("cancellation after adjustments reverses the net event-ledger amount", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "2000.00" })
        );
        const orderId = created.body.data._id;
        const beforeIncrease = await Order.findById(orderId);
        const increase = await request(app)
            .put(`/api/orders/${orderId}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(beforeIncrease, {
                totalAmount: "2300.00",
            }));
        const beforeDecrease = await Order.findById(orderId);
        const decrease = await request(app)
            .put(`/api/orders/${orderId}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(beforeDecrease, {
                totalAmount: "1850.00",
            }));
        const cancellation = await request(app)
            .put(`/api/orders/${orderId}/status`)
            .set(auth(ownerToken))
            .send({ status: "Cancelled" });

        assert.equal(increase.status, 200, increase.text);
        assert.equal(decrease.status, 200, decrease.text);
        assert.equal(cancellation.status, 200, cancellation.text);
        const events = await getEvents(orderId);
        assert.deepEqual(events.map(({ eventType }) => eventType), [
            "BOOKED",
            "ADJUSTMENT",
            "ADJUSTMENT",
            "CANCELLATION",
        ]);
        assertMoney(events[3].amount, "-1850.00");
        assertMoney(events[3].previousAmount, "1850.00");
        assert.equal(events[3].historyCompleteness, "COMPLETE");
        assert.equal(events[3].legacyMarker, false);
        assert.equal(sumEventAmounts(events), 0n);
    });

    test("combined amount update and cancellation records adjustment before reversal", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "2000.00" })
        );
        const order = await Order.findById(created.body.data._id);
        const response = await request(app)
            .put(`/api/orders/${order._id}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(order, {
                status: "Cancelled",
                totalAmount: "2300.00",
            }));

        assert.equal(response.status, 200, response.text);
        const events = await getEvents(order._id);
        assert.deepEqual(events.map(({ eventType }) => eventType), [
            "BOOKED",
            "ADJUSTMENT",
            "CANCELLATION",
        ]);
        assertMoney(events[1].amount, "300.00");
        assertMoney(events[2].amount, "-2300.00");
        assert.equal(events[1].historyCompleteness, "COMPLETE");
        assert.equal(events[2].historyCompleteness, "COMPLETE");
        assert.ok(
            events[1].occurredAt < events[2].occurredAt ||
                (
                    events[1].occurredAt.getTime() ===
                        events[2].occurredAt.getTime() &&
                    events[1]._id.toString() < events[2]._id.toString()
                )
        );
        assert.equal(sumEventAmounts(events), 0n);
        assert.equal(response.body.data.status, "Cancelled");
    });

    test("repeated cancellation does not create a duplicate reversal", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "10.00" })
        );
        const route = `/api/orders/${created.body.data._id}/status`;
        const first = await request(app)
            .put(route)
            .set(auth(ownerToken))
            .send({ status: "Cancelled" });
        const repeated = await request(app)
            .put(route)
            .set(auth(ownerToken))
            .send({ status: "Cancelled" });

        assert.equal(first.status, 200, first.text);
        assert.equal(repeated.status, 200, repeated.text);
        const events = await getEvents(created.body.data._id);
        assert.equal(events.filter(({ eventType }) =>
            eventType === "CANCELLATION").length, 1);
        assert.equal(sumEventAmounts(events), 0n);
    });

    test("concurrent cancellation creates at most one effective reversal", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "10.00" })
        );
        const route = `/api/orders/${created.body.data._id}/status`;
        const [first, second] = await Promise.all([
            request(app)
                .put(route)
                .set(auth(ownerToken))
                .send({ status: "Cancelled" }),
            request(app)
                .put(route)
                .set(auth(employeeToken))
                .send({ status: "Cancelled" }),
        ]);

        assert.equal(first.status, 200, first.text);
        assert.equal(second.status, 200, second.text);
        assert.equal((await Order.findById(created.body.data._id)).status, "Cancelled");
        const events = await getEvents(created.body.data._id);
        assert.equal(events.filter(({ eventType }) =>
            eventType === "CANCELLATION").length, 1);
        assert.equal(sumEventAmounts(events), 0n);
    });

    test("cancelled orders cannot be reopened or have their total changed", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "10.00" })
        );
        const orderId = created.body.data._id;
        const cancellation = await request(app)
            .put(`/api/orders/${orderId}/status`)
            .set(auth(ownerToken))
            .send({ status: "Cancelled" });
        const reopen = await request(app)
            .put(`/api/orders/${orderId}/status`)
            .set(auth(ownerToken))
            .send({ status: "Confirmed" });
        const cancelledOrder = await Order.findById(orderId);
        const amountEdit = await request(app)
            .put(`/api/orders/${orderId}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(cancelledOrder, {
                totalAmount: "11.00",
            }));

        assert.equal(cancellation.status, 200, cancellation.text);
        assert.ok(
            reopen.status < 200 || reopen.status >= 300,
            reopen.text
        );
        assert.ok(
            amountEdit.status < 200 || amountEdit.status >= 300,
            amountEdit.text
        );
        assert.equal((await Order.findById(orderId)).status, "Cancelled");
        const events = await getEvents(orderId);
        assert.equal(events.length, 2);
        assert.equal(sumEventAmounts(events), 0n);
    });

    test("cancelled orders allow non-financial edits without adding events", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "10.00" })
        );
        const orderId = created.body.data._id;
        await request(app)
            .put(`/api/orders/${orderId}/status`)
            .set(auth(ownerToken))
            .send({ status: "Cancelled" });
        const cancelledOrder = await Order.findById(orderId);
        const response = await request(app)
            .put(`/api/orders/${orderId}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(cancelledOrder, {
                discussionNotes: "Administrative note",
            }));

        assert.equal(response.status, 200, response.text);
        assert.equal(response.body.data.status, "Cancelled");
        assert.equal(response.body.data.discussionNotes, "Administrative note");
        assert.equal((await getEvents(orderId)).length, 2);
    });

    test("legacy confirmed reads and unrelated edits do not fabricate booking history", async () => {
        const legacyOrder = await directOrder({
            status: "Confirmed",
            totalAmount: "75.00",
        });

        const read = await request(app)
            .get(`/api/orders/${legacyOrder._id}`)
            .set(auth(ownerToken));
        const update = await request(app)
            .put(`/api/orders/${legacyOrder._id}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(legacyOrder, {
                discussionNotes: "Legacy note updated",
            }));

        assert.equal(read.status, 200, read.text);
        assert.equal(update.status, 200, update.text);
        assert.deepEqual(await getEvents(legacyOrder._id), []);
    });

    test("legacy incomplete history rejects confirmation even when BOOKED exists", async () => {
        const order = await directOrder({ status: "Inquiry", totalAmount: "75.00" });
        await mongoose.connection.db.collection(EVENT_COLLECTION).insertMany([
            {
                order: order._id,
                actor: new OBJECT_ID(ownerId),
                eventType: "BOOKED",
                amount: mongoose.Types.Decimal128.fromString("75.00"),
                previousAmount: mongoose.Types.Decimal128.fromString("0.00"),
                newAmount: mongoose.Types.Decimal128.fromString("75.00"),
                historyCompleteness: "COMPLETE",
                idempotencyKey: `test-booked-${new OBJECT_ID()}`,
                occurredAt: new Date(),
            },
            {
                order: order._id,
                actor: new OBJECT_ID(ownerId),
                eventType: "ADJUSTMENT",
                amount: mongoose.Types.Decimal128.fromString("5.00"),
                previousAmount: mongoose.Types.Decimal128.fromString("75.00"),
                newAmount: mongoose.Types.Decimal128.fromString("80.00"),
                historyCompleteness: "LEGACY_INCOMPLETE",
                idempotencyKey: `test-adjustment-${new OBJECT_ID()}`,
                occurredAt: new Date(),
            },
        ]);

        const response = await request(app)
            .put(`/api/orders/${order._id}/status`)
            .set(auth(ownerToken))
            .send({ status: "Confirmed" });

        assert.equal(response.status, 409, response.text);
        assert.equal(response.body.code, "LEGACY_FINANCIAL_HISTORY_INCOMPLETE");
        assert.equal((await Order.findById(order._id)).status, "Inquiry");
        assert.equal((await getEvents(order._id)).length, 2);
    });

    test("order ID is immutable and legacy __v input cannot change coordination version", async () => {
        const order = await directOrder();
        const initialVersion = order.__v;
        const idAttempt = await request(app)
            .put(`/api/orders/${order._id}`)
            .set(auth(ownerToken))
            .send({ _id: new OBJECT_ID().toString(), occasion: "Rejected" });
        const versionAttempt = await request(app)
            .put(`/api/orders/${order._id}`)
            .set(auth(ownerToken))
            .send({ __v: initialVersion + 100, occasion: "Accepted safely" });

        assert.equal(idAttempt.status, 400, idAttempt.text);
        assert.equal(idAttempt.body.code, "IMMUTABLE_ORDER_ID");
        assert.equal(versionAttempt.status, 200, versionAttempt.text);
        const persisted = await Order.findById(order._id).lean();
        assert.equal(persisted.occasion, "Accepted safely");
        assert.equal(persisted.__v, initialVersion);
    });

    test("cancelling a legacy confirmed order records a distinguishable zero marker", async () => {
        const legacyOrder = await directOrder({
            status: "Confirmed",
            totalAmount: "75.00",
        });
        const response = await request(app)
            .put(`/api/orders/${legacyOrder._id}/status`)
            .set(auth(ownerToken))
            .send({ status: "Cancelled" });

        assert.equal(response.status, 200, response.text);
        const events = await getEvents(legacyOrder._id);
        assert.equal(events.length, 1);
        assert.equal(events[0].eventType, "CANCELLATION");
        assertMoney(events[0].amount, "0.00");
        assert.equal(events[0].historyCompleteness, "LEGACY_INCOMPLETE");
        assert.equal(events[0].legacyMarker, true);
        assert.equal(
            events.some(({ eventType }) => eventType === "BOOKED"),
            false
        );
    });

    test("legacy amount changes preserve only provable adjustments as incomplete history", async () => {
        const legacyOrder = await directOrder({
            status: "Confirmed",
            totalAmount: "500.00",
        });
        const firstUpdate = await request(app)
            .put(`/api/orders/${legacyOrder._id}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(legacyOrder, {
                totalAmount: "550.00",
            }));
        const afterFirst = await Order.findById(legacyOrder._id);
        const secondUpdate = await request(app)
            .put(`/api/orders/${legacyOrder._id}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(afterFirst, {
                totalAmount: "520.00",
            }));

        assert.equal(firstUpdate.status, 200, firstUpdate.text);
        assert.equal(secondUpdate.status, 200, secondUpdate.text);
        const events = await getEvents(legacyOrder._id);
        assert.deepEqual(events.map(({ eventType }) => eventType), [
            "ADJUSTMENT",
            "ADJUSTMENT",
        ]);
        assertMoney(events[0].amount, "50.00");
        assertMoney(events[0].previousAmount, "500.00");
        assertMoney(events[0].newAmount, "550.00");
        assertMoney(events[1].amount, "-30.00");
        assertMoney(events[1].previousAmount, "550.00");
        assertMoney(events[1].newAmount, "520.00");
        assert.ok(events.every(
            ({ historyCompleteness }) =>
                historyCompleteness === "LEGACY_INCOMPLETE"
        ));
        assert.ok(events.every(({ legacyMarker }) => legacyMarker === false));
        assert.equal(
            events.some(({ eventType }) => eventType === "BOOKED"),
            false
        );
        assert.equal(minorUnitsToDecimal(sumEventAmounts(events)), "20.00");
    });

    test("legacy adjustments and later cancellation remain explicitly incomplete", async () => {
        const legacyOrder = await directOrder({
            status: "Confirmed",
            totalAmount: "500.00",
        });
        const adjustment = await request(app)
            .put(`/api/orders/${legacyOrder._id}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(legacyOrder, {
                totalAmount: "550.00",
            }));
        const cancellation = await request(app)
            .put(`/api/orders/${legacyOrder._id}/status`)
            .set(auth(ownerToken))
            .send({ status: "Cancelled" });

        assert.equal(adjustment.status, 200, adjustment.text);
        assert.equal(cancellation.status, 200, cancellation.text);
        const events = await getEvents(legacyOrder._id);
        assert.deepEqual(events.map(({ eventType }) => eventType), [
            "ADJUSTMENT",
            "CANCELLATION",
        ]);
        assertMoney(events[1].amount, "-50.00");
        assertMoney(events[1].previousAmount, "50.00");
        assertMoney(events[1].newAmount, "0.00");
        assert.ok(events.every(
            ({ historyCompleteness }) =>
                historyCompleteness === "LEGACY_INCOMPLETE"
        ));
        assert.ok(events.every(({ legacyMarker }) => legacyMarker === false));
        assert.equal(
            events.some(({ eventType }) => eventType === "BOOKED"),
            false
        );
        assert.equal(sumEventAmounts(events), 0n);
    });

    test("negative legacy adjustment balance blocks cancellation without mutation", async () => {
        const legacyOrder = await directOrder({
            status: "Confirmed",
            totalAmount: "500.00",
        });
        const reduction = await request(app)
            .put(`/api/orders/${legacyOrder._id}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(legacyOrder, {
                totalAmount: "400.00",
            }));

        assert.equal(reduction.status, 200, reduction.text);
        const eventsBefore = await getEvents(legacyOrder._id);
        assert.equal(eventsBefore.length, 1);
        assert.equal(eventsBefore[0].eventType, "ADJUSTMENT");
        assertMoney(eventsBefore[0].amount, "-100.00");
        assert.equal(
            eventsBefore[0].historyCompleteness,
            "LEGACY_INCOMPLETE"
        );
        const orderBefore = JSON.parse(JSON.stringify(
            await Order.findById(legacyOrder._id).lean()
        ));
        const cancellation = await request(app)
            .put(`/api/orders/${legacyOrder._id}/status`)
            .set(auth(ownerToken))
            .send({ status: "Cancelled" });

        assert.equal(cancellation.status, 409, cancellation.text);
        assert.deepEqual(
            JSON.parse(JSON.stringify(
                await Order.findById(legacyOrder._id).lean()
            )),
            orderBefore
        );
        const eventsAfter = await getEvents(legacyOrder._id);
        assert.deepEqual(
            financialEventSnapshot(eventsAfter),
            financialEventSnapshot(eventsBefore)
        );
        assert.equal(
            eventsAfter.some(({ eventType }) => eventType === "CANCELLATION"),
            false
        );
    });

    test("zero legacy adjustment balance uses a zero cancellation marker", async () => {
        const legacyOrder = await directOrder({
            status: "Confirmed",
            totalAmount: "500.00",
        });
        const increase = await request(app)
            .put(`/api/orders/${legacyOrder._id}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(legacyOrder, {
                totalAmount: "550.00",
            }));
        const afterIncrease = await Order.findById(legacyOrder._id);
        const decrease = await request(app)
            .put(`/api/orders/${legacyOrder._id}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(afterIncrease, {
                totalAmount: "500.00",
            }));
        const cancellation = await request(app)
            .put(`/api/orders/${legacyOrder._id}/status`)
            .set(auth(ownerToken))
            .send({ status: "Cancelled" });

        assert.equal(increase.status, 200, increase.text);
        assert.equal(decrease.status, 200, decrease.text);
        assert.equal(cancellation.status, 200, cancellation.text);
        const events = await getEvents(legacyOrder._id);
        assert.deepEqual(events.map(({ eventType }) => eventType), [
            "ADJUSTMENT",
            "ADJUSTMENT",
            "CANCELLATION",
        ]);
        assertMoney(events[0].amount, "50.00");
        assertMoney(events[1].amount, "-50.00");
        assertMoney(events[2].amount, "0.00");
        assertMoney(events[2].previousAmount, "0.00");
        assertMoney(events[2].newAmount, "0.00");
        assert.equal(events[2].historyCompleteness, "LEGACY_INCOMPLETE");
        assert.equal(events[2].legacyMarker, true);
        assert.ok(events.every(
            ({ historyCompleteness }) =>
                historyCompleteness === "LEGACY_INCOMPLETE"
        ));
        assert.equal(
            events.some(({ eventType }) => eventType === "BOOKED"),
            false
        );
        assert.equal(sumEventAmounts(events), 0n);
    });

    test("legacy incomplete history cannot be upgraded by later confirmation", async () => {
        const legacyOrder = await directOrder({
            status: "Confirmed",
            totalAmount: "500.00",
        });
        const adjustment = await request(app)
            .put(`/api/orders/${legacyOrder._id}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(legacyOrder, {
                totalAmount: "550.00",
            }));
        const moveToProgress = await request(app)
            .put(`/api/orders/${legacyOrder._id}/status`)
            .set(auth(ownerToken))
            .send({ status: "In Progress" });

        assert.equal(adjustment.status, 200, adjustment.text);
        assert.equal(moveToProgress.status, 200, moveToProgress.text);
        const orderBefore = JSON.parse(JSON.stringify(
            await Order.findById(legacyOrder._id).lean()
        ));
        const eventsBefore = await getEvents(legacyOrder._id);
        const confirmation = await request(app)
            .put(`/api/orders/${legacyOrder._id}/status`)
            .set(auth(ownerToken))
            .send({ status: "Confirmed" });

        assert.equal(confirmation.status, 409, confirmation.text);
        assert.deepEqual(
            JSON.parse(JSON.stringify(
                await Order.findById(legacyOrder._id).lean()
            )),
            orderBefore
        );
        const eventsAfter = await getEvents(legacyOrder._id);
        assert.deepEqual(
            financialEventSnapshot(eventsAfter),
            financialEventSnapshot(eventsBefore)
        );
        assert.equal(
            eventsAfter.some(({ eventType, historyCompleteness }) =>
                eventType === "BOOKED" ||
                historyCompleteness === "COMPLETE"),
            false
        );
    });

    test("event persistence failure rolls back confirmed order creation", async () => {
        await setRejectingEventValidator();
        const response = await postOrder(
            orderPayload({ status: "Confirmed" })
        );

        assert.notEqual(response.status, 201, response.text);
        assert.equal(await Order.countDocuments({}), 0);
        assert.deepEqual(await allEvents(), []);
    });

    test("event persistence failure rolls back confirmation", async () => {
        const order = await directOrder({ status: "Inquiry" });
        await setRejectingEventValidator();
        const response = await request(app)
            .put(`/api/orders/${order._id}/status`)
            .set(auth(ownerToken))
            .send({ status: "Confirmed" });

        assert.notEqual(response.status, 200, response.text);
        assert.equal((await Order.findById(order._id)).status, "Inquiry");
        assert.deepEqual(await getEvents(order._id), []);
    });

    test("event persistence failure rolls back a confirmed amount update", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "10.00" })
        );
        const order = await Order.findById(created.body.data._id);
        await setRejectingEventValidator();
        const response = await request(app)
            .put(`/api/orders/${order._id}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(order, { totalAmount: "11.00" }));

        assert.notEqual(response.status, 200, response.text);
        assertMoney((await Order.findById(order._id)).payment.totalAmount, "10.00");
        const events = await getEvents(order._id);
        assert.equal(events.length, 1);
        assert.equal(events[0].eventType, "BOOKED");
    });

    test("event persistence failure rolls back cancellation", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "10.00" })
        );
        await setRejectingEventValidator();
        const response = await request(app)
            .put(`/api/orders/${created.body.data._id}/status`)
            .set(auth(ownerToken))
            .send({ status: "Cancelled" });

        assert.notEqual(response.status, 200, response.text);
        assert.equal(
            (await Order.findById(created.body.data._id)).status,
            "Confirmed"
        );
        assert.equal((await getEvents(created.body.data._id)).length, 1);
    });

    test("event persistence failure rolls back combined adjustment and cancellation", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "10.00" })
        );
        const order = await Order.findById(created.body.data._id);
        await setRejectingEventValidator();
        const response = await request(app)
            .put(`/api/orders/${order._id}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(order, {
                status: "Cancelled",
                totalAmount: "12.00",
            }));

        assert.notEqual(response.status, 200, response.text);
        const persisted = await Order.findById(order._id);
        assert.equal(persisted.status, "Confirmed");
        assertMoney(persisted.payment.totalAmount, "10.00");
        const events = await getEvents(order._id);
        assert.equal(events.length, 1);
        assert.equal(events[0].eventType, "BOOKED");
    });

    test("invalid order persistence leaves no financial event", async () => {
        const response = await postOrder({
            ...orderPayload({ status: "Confirmed" }),
            occasion: "",
        });

        assert.notEqual(response.status, 201, response.text);
        assert.equal(await Order.countDocuments({}), 0);
        assert.deepEqual(await allEvents(), []);
    });

    test("transaction unavailability fails confirmed order creation without fallback", async () => {
        const replicaSetUri = memoryReplicaSet.getUri(TEST_DATABASE_NAME);
        const owner = await User.findById(ownerId)
            .select("_id role isActive +tokenVersion")
            .lean();
        let response;
        let orderCount;
        let events;

        await mongoose.disconnect();
        try {
            standaloneMongoServer = await MongoMemoryServer.create();
            await mongoose.connect(
                standaloneMongoServer.getUri(
                    "bakers_at_home_order_financial_event_standalone_test"
                )
            );
            await Promise.all([Order.init(), User.init()]);
            await mongoose.connection.db.collection("users").insertOne({
                _id: owner._id,
                role: owner.role,
                isActive: true,
                tokenVersion: owner.tokenVersion ?? 0,
            });

            response = await postOrder(
                orderPayload({ status: "Confirmed" })
            );
            orderCount = await Order.countDocuments({});
            events = await allEvents();
        } finally {
            if (mongoose.connection.readyState !== 0) {
                await mongoose.disconnect();
            }
            if (standaloneMongoServer) {
                await standaloneMongoServer.stop();
                standaloneMongoServer = null;
            }
            await mongoose.connect(replicaSetUri);
            await Promise.all([Order.init(), User.init()]);
        }

        assert.ok(
            response.status < 200 || response.status >= 300,
            `Expected transaction-unavailable creation to fail: ${response.text}`
        );
        assert.equal(orderCount, 0);
        assert.deepEqual(events, []);
    });

    test("unknown commit outcome does not duplicate the booking event", async () => {
        const originalStartSession = mongoose.startSession;
        let injectedUnknownCommit = false;

        mongoose.startSession = async function (...args) {
            const session = await originalStartSession.apply(this, args);
            const originalCommit = session.commitTransaction.bind(session);

            session.commitTransaction = async (...commitArgs) => {
                await originalCommit(...commitArgs);
                if (!injectedUnknownCommit) {
                    injectedUnknownCommit = true;
                    const error = new Error(
                        "Injected unknown financial-event commit result."
                    );
                    error.hasErrorLabel = (label) =>
                        label === "UnknownTransactionCommitResult";
                    throw error;
                }
            };

            return session;
        };

        let response;
        try {
            response = await postOrder(
                orderPayload({ status: "Confirmed" })
            );
        } finally {
            mongoose.startSession = originalStartSession;
        }

        const orders = await Order.find({});
        const events = await allEvents();
        assert.equal(injectedUnknownCommit, true);
        assert.equal(orders.length, 1);
        assert.equal(events.length, 1);
        assert.equal(events[0].eventType, "BOOKED");
        assert.equal(events[0].order.toString(), orders[0]._id.toString());
        assert.equal(events[0].actor.toString(), ownerId);
        assertMoney(events[0].amount, "10.00");
        if (response.body?.data?._id) {
            assert.equal(response.body.data._id, orders[0]._id.toString());
        }
    });

    test("financial-event idempotency keys remain stable across transaction retries", async () => {
        const originalSave = OrderFinancialEvent.prototype.save;
        const attemptedKeys = [];
        let injectedTransientError = false;

        OrderFinancialEvent.prototype.save = async function (...args) {
            attemptedKeys.push(this.idempotencyKey);
            if (!injectedTransientError) {
                injectedTransientError = true;
                const error = new Error(
                    "Injected transient financial-event transaction error."
                );
                error.hasErrorLabel = (label) =>
                    label === "TransientTransactionError";
                throw error;
            }

            return originalSave.apply(this, args);
        };

        let response;
        try {
            response = await postOrder(
                orderPayload({ status: "Confirmed", totalAmount: "10.00" })
            );
        } finally {
            OrderFinancialEvent.prototype.save = originalSave;
        }

        assert.equal(injectedTransientError, true);
        assert.equal(response.status, 201, response.text);
        assert.ok(attemptedKeys.length >= 2);
        assert.equal(new Set(attemptedKeys).size, 1);
        const events = await getEvents(response.body.data._id);
        assert.equal(events.length, 1);
        assert.equal(events[0].idempotencyKey, attemptedKeys[0]);
    });

    test("concurrent amount updates serialize deltas from the latest persisted total", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "10.00" })
        );
        const orderId = created.body.data._id;
        const staleOrderA = await Order.findById(orderId);
        const staleOrderB = await Order.findById(orderId);

        const [first, second] = await Promise.all([
            request(app)
                .put(`/api/orders/${orderId}`)
                .set(auth(ownerToken))
                .send(orderUpdatePayload(staleOrderA, {
                    totalAmount: "12.00",
                })),
            request(app)
                .put(`/api/orders/${orderId}`)
                .set(auth(ownerToken))
                .send(orderUpdatePayload(staleOrderB, {
                    totalAmount: "13.00",
                })),
        ]);

        assert.equal(first.status, 200, first.text);
        assert.equal(second.status, 200, second.text);
        const order = await Order.findById(orderId);
        const events = await getEvents(orderId);
        assert.equal(events[0].eventType, "BOOKED");
        assertMoney(events[0].amount, "10.00");
        assert.equal(events.length, 3);
        assert.equal(sumEventAmounts(events), decimalToMinorUnits(order.payment.totalAmount));

        let priorSnapshot = "10.00";
        for (const event of events.slice(1)) {
            assert.equal(event.eventType, "ADJUSTMENT");
            assertMoney(event.previousAmount, priorSnapshot);
            assert.equal(
                decimalToMinorUnits(event.amount),
                decimalToMinorUnits(event.newAmount) -
                    decimalToMinorUnits(event.previousAmount)
            );
            priorSnapshot = minorUnitsToDecimal(
                decimalToMinorUnits(event.newAmount)
            );
        }
        assert.equal(
            decimalToMinorUnits(priorSnapshot),
            decimalToMinorUnits(order.payment.totalAmount)
        );
        assert.equal(
            new Set(events.map(({ idempotencyKey }) => idempotencyKey)).size,
            events.length
        );
    });

    test("confirmation racing with deletion cannot leave orphaned financial history", async () => {
        const order = await directOrder({ status: "Inquiry" });
        const [confirmation, deletion] = await Promise.all([
            request(app)
                .put(`/api/orders/${order._id}/status`)
                .set(auth(ownerToken))
                .send({ status: "Confirmed" }),
            request(app)
                .delete(`/api/orders/${order._id}`)
                .set(auth(ownerToken)),
        ]);

        const persistedOrder = await Order.findById(order._id);
        const events = await getEvents(order._id);

        if (deletion.status === 200) {
            assert.equal(confirmation.status, 404, confirmation.text);
            assert.equal(persistedOrder, null);
            assert.deepEqual(events, []);
        } else {
            assert.equal(deletion.status, 409, deletion.text);
            assert.equal(confirmation.status, 200, confirmation.text);
            assert.equal(persistedOrder.status, "Confirmed");
            assert.equal(events.length, 1);
            assert.equal(events[0].eventType, "BOOKED");
        }
    });

    test("confirmation racing with production consumption preserves both writes", async () => {
        const order = await directOrder({ status: "Inquiry" });
        const ingredient = await makeIngredient();
        const [confirmation, consumption] = await Promise.all([
            request(app)
                .put(`/api/orders/${order._id}/status`)
                .set(auth(ownerToken))
                .send({ status: "Confirmed" }),
            request(app)
                .post(`/api/orders/${order._id}/production/consumptions`)
                .set(auth(employeeToken))
                .set("Idempotency-Key", "financial-event-consumption-race")
                .send({
                    reason: "Concurrent production",
                    items: [{
                        ingredientId: ingredient._id.toString(),
                        quantity: "1",
                    }],
                }),
        ]);

        assert.equal(confirmation.status, 200, confirmation.text);
        assert.equal(consumption.status, 201, consumption.text);
        assert.equal((await Order.findById(order._id)).status, "Confirmed");
        assert.equal((await getEvents(order._id)).length, 1);
        assert.equal(
            await ProductionConsumption.countDocuments({ order: order._id }),
            1
        );
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 9);
        assert.equal(await StockMovement.countDocuments({}), 1);
    });

    test("deletion is rejected for BOOKED, ADJUSTMENT, and CANCELLATION history", async () => {
        const booked = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "10.00" })
        );
        const bookedDelete = await request(app)
            .delete(`/api/orders/${booked.body.data._id}`)
            .set(auth(ownerToken));

        const adjusted = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "10.00" })
        );
        const adjustedOrder = await Order.findById(adjusted.body.data._id);
        await request(app)
            .put(`/api/orders/${adjusted.body.data._id}`)
            .set(auth(ownerToken))
            .send(orderUpdatePayload(adjustedOrder, {
                totalAmount: "11.00",
            }));
        const adjustmentDelete = await request(app)
            .delete(`/api/orders/${adjusted.body.data._id}`)
            .set(auth(ownerToken));

        const cancelled = await postOrder(
            orderPayload({ status: "Confirmed", totalAmount: "10.00" })
        );
        await request(app)
            .put(`/api/orders/${cancelled.body.data._id}/status`)
            .set(auth(ownerToken))
            .send({ status: "Cancelled" });
        const cancellationDelete = await request(app)
            .delete(`/api/orders/${cancelled.body.data._id}`)
            .set(auth(ownerToken));

        for (const response of [
            bookedDelete,
            adjustmentDelete,
            cancellationDelete,
        ]) {
            assert.equal(response.status, 409, response.text);
            assert.equal(response.body.success, false);
        }
        for (const orderId of [
            booked.body.data._id,
            adjusted.body.data._id,
            cancelled.body.data._id,
        ]) {
            assert.ok(await Order.findById(orderId));
            assert.ok((await getEvents(orderId)).length > 0);
        }
    });

    test("owner-only full update and authenticated order permissions remain enforced", async () => {
        const order = await directOrder();
        const unauthenticatedCreate = await postOrder(
            orderPayload({ status: "Confirmed" }),
            null
        );
        const employeeUpdate = await request(app)
            .put(`/api/orders/${order._id}`)
            .set(auth(employeeToken))
            .send(orderUpdatePayload(order, { totalAmount: "11.00" }));
        const unauthenticatedStatus = await request(app)
            .put(`/api/orders/${order._id}/status`)
            .send({ status: "Confirmed" });
        const employeeStatus = await request(app)
            .put(`/api/orders/${order._id}/status`)
            .set(auth(employeeToken))
            .send({ status: "Confirmed" });

        assert.equal(unauthenticatedCreate.status, 401, unauthenticatedCreate.text);
        assert.equal(employeeUpdate.status, 403, employeeUpdate.text);
        assert.equal(unauthenticatedStatus.status, 401, unauthenticatedStatus.text);
        assert.equal(employeeStatus.status, 200, employeeStatus.text);
        assert.equal((await getEvents(order._id)).length, 1);
    });

    test("client-supplied event fields cannot override actor, amount, order, type, or key", async () => {
        const payload = {
            ...orderPayload({ status: "Confirmed", totalAmount: "25.00" }),
            financialEvents: [{
                order: new OBJECT_ID().toString(),
                eventType: "CANCELLATION",
                amount: "-999.00",
                actor: new OBJECT_ID().toString(),
                historyCompleteness: "LEGACY_INCOMPLETE",
                idempotencyKey: "attacker-selected-event-key",
            }],
            orderFinancialEvent: {
                order: new OBJECT_ID().toString(),
                eventType: "ADJUSTMENT",
                amount: "999.00",
                actor: new OBJECT_ID().toString(),
                idempotencyKey: "attacker-selected-single-event-key",
            },
        };
        const response = await postOrder(payload);

        assert.equal(response.status, 201, response.text);
        const events = await getEvents(response.body.data._id);
        assert.equal(events.length, 1);
        assert.equal(events[0].eventType, "BOOKED");
        assertMoney(events[0].amount, "25.00");
        assert.equal(events[0].order.toString(), response.body.data._id);
        assert.equal(events[0].actor.toString(), ownerId);
        assert.equal(events[0].historyCompleteness, "COMPLETE");
        assert.notEqual(events[0].idempotencyKey, "attacker-selected-event-key");
        assert.notEqual(
            events[0].idempotencyKey,
            "attacker-selected-single-event-key"
        );
    });

    test("no public endpoint permits financial event updates or deletion", async () => {
        const created = await postOrder(
            orderPayload({ status: "Confirmed" })
        );
        const events = await getEvents(created.body.data._id);
        const eventId = events[0]._id.toString();
        const update = await request(app)
            .put(`/api/order-financial-events/${eventId}`)
            .set(auth(ownerToken))
            .send({ amount: "0.01" });
        const deletion = await request(app)
            .delete(`/api/order-financial-events/${eventId}`)
            .set(auth(ownerToken));

        assert.ok(
            update.status < 200 || update.status >= 300,
            update.text
        );
        assert.ok(
            deletion.status < 200 || deletion.status >= 300,
            deletion.text
        );
        assert.equal((await getEvents(created.body.data._id)).length, 1);
    });

    test("payment ledger state defaults to UNVERIFIED and cannot be client-controlled", async () => {
        const created = await postOrder(orderPayload());
        assert.equal(created.status, 201, created.text);
        assert.equal(created.body.data.payment.ledgerState, "UNVERIFIED");

        await Order.collection.updateOne(
            { _id: new OBJECT_ID(created.body.data._id) },
            { $unset: { "payment.ledgerState": "" } }
        );
        const legacy = await Order.findById(created.body.data._id).lean();
        assert.notEqual(legacy.payment.ledgerState, "VERIFIED");

        const invalid = await Order.findById(created.body.data._id);
        invalid.payment.ledgerState = "UNKNOWN";
        await assert.rejects(invalid.validate());

        const blockedShapes = [
            { payment: { ledgerState: "VERIFIED" } },
            { "payment.ledgerState": "VERIFIED" },
            { $set: { "payment.ledgerState": "VERIFIED" } },
            { $set: { payment: { ledgerState: "VERIFIED" } } },
            { $set: { payment: { "ledgerState": "VERIFIED" } }, $inc: { "payment.advancePaid": 1 } },
        ];
        for (const shape of blockedShapes) {
            const update = await request(app)
                .put(`/api/orders/${created.body.data._id}`)
                .set(auth(ownerToken))
                .send(shape);
            assert.equal(update.status, 400, update.text);
            assert.equal(update.body.code, "IMMUTABLE_PAYMENT_LEDGER_STATE");

            const createAttempt = await postOrder({
                ...orderPayload(),
                ...shape,
                payment: {
                    ...orderPayload().payment,
                    ...(shape.payment ?? {}),
                },
            });
            assert.equal(createAttempt.status, 400, createAttempt.text);
            assert.equal(createAttempt.body.code, "IMMUTABLE_PAYMENT_LEDGER_STATE");
        }

        const beforeDirectCreation = await Order.countDocuments();
        const beforeDirectEvents = await OrderFinancialEvent.countDocuments();
        await assert.rejects(
            createOrderWithFinancialEvent({
                orderData: {
                    ...orderPayload(),
                    payment: { ...orderPayload().payment, ledgerState: "VERIFIED" },
                },
                actorId: ownerId,
            }),
            (error) => error.code === "IMMUTABLE_PAYMENT_FIELD"
        );
        assert.equal(await Order.countDocuments(), beforeDirectCreation);
        assert.equal(await OrderFinancialEvent.countDocuments(), beforeDirectEvents);

        const protectedFields = ["advancePaid", "remainingAmount", "paymentStatus", "paymentMethod", "ledgerState"];
        const creationShapes = (field) => [
            { payment: { [field]: field === "ledgerState" ? "VERIFIED" : "Paid" } },
            { [`payment.${field}`]: field === "ledgerState" ? "VERIFIED" : "Paid" },
            { $set: { [`payment.${field}`]: field === "ledgerState" ? "VERIFIED" : "Paid" } },
            { $set: { payment: { [field]: field === "ledgerState" ? "VERIFIED" : "Paid" } } },
        ];
        for (const field of protectedFields) {
            for (const shape of creationShapes(field)) {
                const beforeOrders = await Order.countDocuments();
                const beforeEvents = await OrderFinancialEvent.countDocuments();
                await assert.rejects(
                    createOrderWithFinancialEvent({
                        orderData: { ...orderPayload(), ...shape },
                        actorId: ownerId,
                    }),
                    (error) => error.code === "IMMUTABLE_PAYMENT_FIELD"
                );
                assert.equal(await Order.countDocuments(), beforeOrders);
                assert.equal(await OrderFinancialEvent.countDocuments(), beforeEvents);
            }
        }

        const totalOnly = await createOrderWithFinancialEvent({
            orderData: { ...orderPayload(), payment: { totalAmount: "25.50" } },
            actorId: ownerId,
        });
        assert.equal(totalOnly.payment.totalAmount.toString(), "25.5");
        assert.equal(totalOnly.payment.paymentMethod, "Cash");
        assert.equal(totalOnly.payment.paymentStatus, "Pending");
        assert.equal(totalOnly.payment.advancePaid, 0);
        assert.equal(totalOnly.payment.remainingAmount, 25.5);
        assert.equal(totalOnly.payment.ledgerState, "UNVERIFIED");
    });

    test("all protected payment fields are blocked through operator and nested shapes", async () => {
        const order = await directOrder();
        const fields = ["advancePaid", "remainingAmount", "paymentStatus", "paymentMethod", "ledgerState"];
        const shapes = (field) => [
            { payment: { [field]: field === "ledgerState" ? "VERIFIED" : "Paid" } },
            { [`payment.${field}`]: field === "ledgerState" ? "VERIFIED" : "Paid" },
            { $set: { [`payment.${field}`]: field === "ledgerState" ? "VERIFIED" : "Paid" } },
            { $set: { payment: { [field]: field === "ledgerState" ? "VERIFIED" : "Paid" } } },
            { $inc: { [`payment.${field}`]: 1 } },
            { $set: { note: "legitimate", nested: [{ payment: { [field]: "Paid" } }] } },
        ];
        for (const field of fields) {
            for (const shape of shapes(field)) {
                const response = await request(app).put(`/api/orders/${order._id}`).set(auth(ownerToken)).send(shape);
                assert.equal(response.status, 400, `${field}: ${JSON.stringify(shape)}`);
                assert.ok(["IMMUTABLE_PAYMENT_FIELD", "IMMUTABLE_PAYMENT_LEDGER_STATE"].includes(response.body.code));
            }
        }
        const total = await request(app).put(`/api/orders/${order._id}`).set(auth(ownerToken)).send({ payment: { totalAmount: "12.50" } });
        assert.equal(total.status, 200, total.text);
        assert.equal(total.body.data.payment.totalAmount, 12.5);
    });

    test("reconciliation metadata is complete, server-controlled, and protected", async () => {
        const complete = await Order.create({
            ...orderPayload(),
            payment: {
                totalAmount: 10,
                paymentMethod: "Cash",
                paymentStatus: "Pending",
                advancePaid: 0,
                remainingAmount: 10,
                ledgerState: "UNVERIFIED",
                reconciliation: {
                    actorId: ownerId,
                    reconciledAt: new Date("2030-01-01T00:00:00.000Z"),
                    reason: "Legacy reconciliation",
                    idempotencyKey: "reconciliation-test-key",
                    requestHash: "reconciliation-test-hash",
                },
            },
        });
        assert.equal(complete.payment.reconciliation.reason, "Legacy reconciliation");

        const partial = new Order({
            ...orderPayload(),
            payment: {
                totalAmount: 10,
                reconciliation: { actorId: ownerId, reason: "Incomplete" },
            },
        });
        await assert.rejects(partial.validate());

        const reconciliation = {
            actorId: ownerId,
            reconciledAt: new Date("2030-01-01T00:00:00.000Z"),
            reason: "Legacy reconciliation",
            idempotencyKey: "reconciliation-edge-key",
            requestHash: "reconciliation-edge-hash",
        };
        const invalidMetadata = [
            {},
            { actorId: null, reconciledAt: null, reason: null, idempotencyKey: null, requestHash: null },
            ...Object.keys(reconciliation).map((field) => {
                const value = { ...reconciliation };
                delete value[field];
                return value;
            }),
            { ...reconciliation, actorId: "not-an-object-id" },
            { ...reconciliation, reconciledAt: "not-a-date" },
            { ...reconciliation, reason: "   " },
            { ...reconciliation, idempotencyKey: "   " },
            { ...reconciliation, requestHash: "   " },
        ];
        for (const metadata of invalidMetadata) {
            const invalidOrder = new Order({
                ...orderPayload(),
                payment: { totalAmount: 10, reconciliation: metadata },
            });
            await assert.rejects(invalidOrder.validate(), JSON.stringify(metadata));
        }

        const order = await directOrder();
        const shapes = [
            { payment: { reconciliation: { actorId: ownerId } } },
            { "payment.reconciliation.reason": "Injected" },
            { $set: { "payment.reconciliation.reason": "Injected" } },
            { $set: { payment: { reconciliation: { reason: "Injected" } } } },
            { $inc: { "payment.reconciliation.requestHash": 1 } },
            { $set: { note: "legitimate", nested: [{ payment: { reconciliation: { reason: "Injected" } } }] } },
        ];
        for (const shape of shapes) {
            const update = await request(app).put(`/api/orders/${order._id}`).set(auth(ownerToken)).send(shape);
            assert.equal(update.status, 400, JSON.stringify(shape));
            assert.equal(update.body.code, "IMMUTABLE_PAYMENT_FIELD");

            const createAttempt = await request(app)
                .post("/api/orders")
                .set(auth(ownerToken))
                .send({ ...orderPayload(), ...shape });
            assert.equal(createAttempt.status, 400, JSON.stringify(shape));
            assert.equal(createAttempt.body.code, "IMMUTABLE_PAYMENT_FIELD");
        }
    });

    test("assigns reconciliation metadata once on an existing order and keeps it immutable", async () => {
        const order = await directOrder();
        assert.equal(order.payment.reconciliation, undefined);
        await order.validate();

        const metadata = {
            actorId: ownerId,
            reconciledAt: new Date("2030-02-01T00:00:00.000Z"),
            reason: "Legacy reconciliation",
            idempotencyKey: "existing-order-reconciliation-key",
            requestHash: "existing-order-reconciliation-hash",
        };
        const loaded = await Order.findById(order._id);
        loaded.payment.reconciliation = metadata;
        await loaded.save();

        loaded.payment.reconciliation.reason = "Second assignment";
        await assert.rejects(loaded.save(), /immutable/i);
        loaded.payment.reconciliation = undefined;
        await assert.rejects(loaded.save(), /immutable/i);

        const persisted = await Order.findById(order._id).lean();
        assert.equal(persisted.payment.reconciliation.actorId.toString(), ownerId.toString());
        assert.equal(persisted.payment.reconciliation.reconciledAt.toISOString(), metadata.reconciledAt.toISOString());
        assert.equal(persisted.payment.reconciliation.reason, metadata.reason);
        assert.equal(persisted.payment.reconciliation.idempotencyKey, metadata.idempotencyKey);
        assert.equal(persisted.payment.reconciliation.requestHash, metadata.requestHash);

        loaded.payment.reconciliation = metadata;
        loaded.occasion = "Unrelated update";
        await loaded.save();
        assert.equal((await Order.findById(order._id)).occasion, "Unrelated update");

        const changed = await Order.findById(order._id);
        changed.payment.reconciliation.reason = "Changed reason";
        changed.payment.reconciliation.requestHash = "changed-hash";
        await assert.rejects(changed.save(), /immutable/i);

        const unchanged = await Order.findById(order._id).lean();
        assert.equal(unchanged.payment.reconciliation.reason, metadata.reason);
        assert.equal(unchanged.payment.reconciliation.requestHash, metadata.requestHash);

        for (const remove of [
            (document) => { document.payment.reconciliation = undefined; },
            (document) => { document.payment.reconciliation = null; },
            (document) => { delete document.payment.reconciliation; },
            (document) => {
                document.payment.reconciliation = {
                    actorId: ownerId,
                    reconciledAt: new Date("2030-03-01T00:00:00.000Z"),
                    reason: "Replacement",
                    idempotencyKey: "replacement-key",
                    requestHash: "replacement-hash",
                };
            },
        ]) {
            const candidate = await Order.findById(order._id);
            remove(candidate);
            await assert.rejects(candidate.save(), /immutable/i);
            const afterRejectedSave = await Order.findById(order._id).lean();
            assert.equal(afterRejectedSave.payment.reconciliation.reason, metadata.reason);
            assert.equal(afterRejectedSave.payment.reconciliation.requestHash, metadata.requestHash);
        }
        assert.ok(await Order.findById(order._id));
    });
});
