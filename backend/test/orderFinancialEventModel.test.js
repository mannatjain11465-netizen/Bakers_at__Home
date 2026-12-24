import assert from "node:assert/strict";
import {
    after,
    afterEach,
    before,
    describe,
    test,
} from "node:test";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

let memoryReplicaSet;

const loadEventModel = async () =>
    (await import("../src/models/OrderFinancialEvent.js")).default;

const eventPayload = (overrides = {}) => ({
    order: new mongoose.Types.ObjectId(),
    eventType: "BOOKED",
    amount: "2000.00",
    occurredAt: new Date("2026-12-24T00:00:00.000Z"),
    actor: new mongoose.Types.ObjectId(),
    idempotencyKey: `financial-event-${new mongoose.Types.ObjectId()}`,
    historyCompleteness: "COMPLETE",
    legacyMarker: false,
    newAmount: "2000.00",
    ...overrides,
});

describe("OrderFinancialEvent model", () => {
    before(async () => {
        if (mongoose.connection.readyState !== 0) {
            throw new Error("Tests require a fresh Mongoose connection.");
        }

        memoryReplicaSet = await MongoMemoryReplSet.create({
            replSet: { count: 1 },
        });

        const testUri = memoryReplicaSet.getUri(
            "bakers_at_home_order_financial_event_model_test"
        );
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
                "bakers_at_home_order_financial_event_model_test"
        ) {
            throw new Error(
                "Mongoose did not connect to the isolated test database."
            );
        }
    });

    afterEach(async () => {
        if (mongoose.connection.readyState !== 1) return;

        const collectionName = "orderfinancialevents";
        const exists = await mongoose.connection.db
            .listCollections({ name: collectionName })
            .hasNext();
        if (exists) {
            await mongoose.connection.db
                .collection(collectionName)
                .deleteMany({});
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

    test("accepts a booked event and serializes exact monetary strings", async () => {
        const OrderFinancialEvent = await loadEventModel();
        const event = new OrderFinancialEvent(eventPayload());

        await event.validate();

        assert.equal(event.amount.toString(), "2000.00");
        const serialized = JSON.parse(JSON.stringify(event));
        assert.equal(serialized.amount, "2000.00");
        assert.equal(serialized.newAmount, "2000.00");
        assert.equal(serialized.historyCompleteness, "COMPLETE");
        assert.equal(serialized.legacyMarker, false);
    });

    test("accepts positive and negative adjustments with amount snapshots", async () => {
        const OrderFinancialEvent = await loadEventModel();

        const increase = new OrderFinancialEvent(eventPayload({
            eventType: "ADJUSTMENT",
            amount: "300.00",
            previousAmount: "2000.00",
            newAmount: "2300.00",
        }));
        const decrease = new OrderFinancialEvent(eventPayload({
            eventType: "ADJUSTMENT",
            amount: "-450.00",
            previousAmount: "2300.00",
            newAmount: "1850.00",
        }));

        await increase.validate();
        await decrease.validate();

        assert.equal(increase.amount.toString(), "300.00");
        assert.equal(decrease.amount.toString(), "-450.00");
        assert.equal(increase.previousAmount.toString(), "2000.00");
        assert.equal(increase.newAmount.toString(), "2300.00");
        assert.equal(decrease.previousAmount.toString(), "2300.00");
        assert.equal(decrease.newAmount.toString(), "1850.00");
    });

    test("accepts a complete-history cancellation reversal", async () => {
        const OrderFinancialEvent = await loadEventModel();
        const event = new OrderFinancialEvent(eventPayload({
            eventType: "CANCELLATION",
            amount: "-2300.00",
            previousAmount: "2300.00",
            newAmount: "0.00",
        }));

        await event.validate();

        assert.equal(event.amount.toString(), "-2300.00");
        assert.equal(event.historyCompleteness, "COMPLETE");
        assert.equal(event.legacyMarker, false);
    });

    test("accepts a zero cancellation marker only with an explicit legacy marker", async () => {
        const OrderFinancialEvent = await loadEventModel();
        const marker = new OrderFinancialEvent(eventPayload({
            eventType: "CANCELLATION",
            amount: "0.00",
            previousAmount: "0.00",
            newAmount: "0.00",
            historyCompleteness: "LEGACY_INCOMPLETE",
            legacyMarker: true,
        }));

        await marker.validate();

        assert.equal(marker.amount.toString(), "0.00");
        assert.equal(marker.historyCompleteness, "LEGACY_INCOMPLETE");
        assert.equal(marker.legacyMarker, true);
    });

    test("rejects zero legacy cancellation markers with invalid snapshots", async () => {
        const OrderFinancialEvent = await loadEventModel();
        const markerFields = {
            eventType: "CANCELLATION",
            amount: "0.00",
            historyCompleteness: "LEGACY_INCOMPLETE",
            legacyMarker: true,
        };

        for (const overrides of [
            { previousAmount: undefined, newAmount: "0.00" },
            { previousAmount: "0.00", newAmount: undefined },
            { previousAmount: "1.00", newAmount: "0.00" },
            { previousAmount: "0.00", newAmount: "1.00" },
        ]) {
            const event = new OrderFinancialEvent(eventPayload({
                ...markerFields,
                ...overrides,
            }));
            await assert.rejects(event.validate());
        }
    });

    test("requires the supported event type and history completeness enum", async () => {
        const OrderFinancialEvent = await loadEventModel();

        for (const overrides of [
            { eventType: "REFUND" },
            { historyCompleteness: "UNKNOWN" },
            { historyCompleteness: undefined },
        ]) {
            const event = new OrderFinancialEvent(eventPayload(overrides));
            await assert.rejects(event.validate());
        }
    });

    test("requires a valid amount and rejects unsupported precision", async () => {
        const OrderFinancialEvent = await loadEventModel();

        for (const amount of [
            undefined,
            "not-a-number",
            "NaN",
            "1.234",
            "1000000000.00",
        ]) {
            const event = new OrderFinancialEvent(eventPayload({ amount }));
            await assert.rejects(event.validate());
        }
    });

    test("rejects inexact decimal inputs and validates hydrated Decimal128 values", async () => {
        const OrderFinancialEvent = await loadEventModel();
        const exactDecimal = mongoose.Types.Decimal128.fromString("2000.00");

        const numericInput = new OrderFinancialEvent(eventPayload({
            amount: 2000,
        }));
        await assert.rejects(numericInput.validate());

        const overPrecisionDecimal = new OrderFinancialEvent(eventPayload({
            amount: mongoose.Types.Decimal128.fromString("2000.001"),
        }));
        await assert.rejects(overPrecisionDecimal.validate());

        const reassignedNumber = new OrderFinancialEvent(eventPayload());
        await reassignedNumber.validate();
        reassignedNumber.amount = 2000;
        await assert.rejects(reassignedNumber.validate());

        const reassignedOverPrecision = new OrderFinancialEvent(eventPayload());
        await reassignedOverPrecision.validate();
        reassignedOverPrecision.amount = "2000.001";
        await assert.rejects(reassignedOverPrecision.validate());

        const persisted = await new OrderFinancialEvent(eventPayload({
            amount: exactDecimal,
            newAmount: exactDecimal,
        })).save();
        const hydrated = await OrderFinancialEvent.findById(persisted._id);

        assert.ok(hydrated.amount instanceof mongoose.Types.Decimal128);
        await hydrated.validate();
        assert.equal(hydrated.amount.toString(), "2000.00");
    });

    test("requires order, actor, and idempotency key", async () => {
        const OrderFinancialEvent = await loadEventModel();

        for (const field of ["order", "actor", "idempotencyKey"]) {
            const payload = eventPayload();
            delete payload[field];
            const event = new OrderFinancialEvent(payload);
            await assert.rejects(event.validate());
        }
    });

    test("defaults occurredAt and rejects an invalid date", async () => {
        const OrderFinancialEvent = await loadEventModel();
        const payload = eventPayload();
        delete payload.occurredAt;

        const event = new OrderFinancialEvent(payload);
        assert.ok(event.occurredAt instanceof Date);
        assert.ok(Number.isFinite(event.occurredAt.getTime()));
        await event.validate();

        const invalidDate = new OrderFinancialEvent(eventPayload({
            occurredAt: "not-a-date",
        }));
        await assert.rejects(invalidDate.validate());
    });

    test("BOOKED requires a positive amount", async () => {
        const OrderFinancialEvent = await loadEventModel();

        for (const amount of ["0.00", "-1.00"]) {
            const event = new OrderFinancialEvent(eventPayload({
                amount,
                newAmount: amount,
            }));
            await assert.rejects(event.validate());
        }
    });

    test("requires adjustment snapshots and a nonzero signed adjustment", async () => {
        const OrderFinancialEvent = await loadEventModel();

        for (const overrides of [
            {
                eventType: "ADJUSTMENT",
                amount: "1.00",
                previousAmount: undefined,
                newAmount: "2.00",
            },
            {
                eventType: "ADJUSTMENT",
                amount: "0.00",
                previousAmount: "2.00",
                newAmount: "2.00",
            },
            {
                eventType: "ADJUSTMENT",
                amount: "1.00",
                previousAmount: "2.00",
                newAmount: "4.00",
            },
        ]) {
            const event = new OrderFinancialEvent(eventPayload(overrides));
            await assert.rejects(event.validate());
        }
    });

    test("rejects a zero-valued complete-history cancellation", async () => {
        const OrderFinancialEvent = await loadEventModel();
        const event = new OrderFinancialEvent(eventPayload({
            eventType: "CANCELLATION",
            amount: "0.00",
            previousAmount: "0.00",
            newAmount: "0.00",
            historyCompleteness: "COMPLETE",
        }));

        await assert.rejects(event.validate());
    });

    test("rejects a zero legacy cancellation without its explicit marker", async () => {
        const OrderFinancialEvent = await loadEventModel();
        const event = new OrderFinancialEvent(eventPayload({
            eventType: "CANCELLATION",
            amount: "0.00",
            previousAmount: "0.00",
            newAmount: "0.00",
            historyCompleteness: "LEGACY_INCOMPLETE",
            legacyMarker: false,
        }));

        await assert.rejects(event.validate());
    });

    test("enforces unique event idempotency keys", async () => {
        const OrderFinancialEvent = await loadEventModel();
        await OrderFinancialEvent.init();
        const payload = eventPayload();

        await new OrderFinancialEvent(payload).save();

        await assert.rejects(
            new OrderFinancialEvent(payload).save(),
            (error) => error.code === 11000
        );
    });

    test("rejects document, query, replacement, bulk, and delete mutations", async () => {
        const OrderFinancialEvent = await loadEventModel();
        const event = await new OrderFinancialEvent(eventPayload()).save();
        const snapshot = {
            order: event.order.toString(),
            eventType: event.eventType,
            amount: event.amount.toString(),
            occurredAt: event.occurredAt.toISOString(),
            actor: event.actor.toString(),
            idempotencyKey: event.idempotencyKey,
            historyCompleteness: event.historyCompleteness,
            legacyMarker: event.legacyMarker,
            previousAmount: event.previousAmount?.toString() ?? null,
            newAmount: event.newAmount?.toString() ?? null,
            reason: event.reason ?? null,
        };
        const assertPersistedUnchanged = async () => {
            const persisted = await OrderFinancialEvent.findById(event._id);
            assert.ok(persisted);
            assert.deepEqual({
                order: persisted.order.toString(),
                eventType: persisted.eventType,
                amount: persisted.amount.toString(),
                occurredAt: persisted.occurredAt.toISOString(),
                actor: persisted.actor.toString(),
                idempotencyKey: persisted.idempotencyKey,
                historyCompleteness: persisted.historyCompleteness,
                legacyMarker: persisted.legacyMarker,
                previousAmount: persisted.previousAmount?.toString() ?? null,
                newAmount: persisted.newAmount?.toString() ?? null,
                reason: persisted.reason ?? null,
            }, snapshot);
        };

        const documentMutation = await OrderFinancialEvent.findById(event._id);
        documentMutation.amount = mongoose.Types.Decimal128.fromString("1.00");

        await assert.rejects(documentMutation.save());
        await assertPersistedUnchanged();

        await assert.rejects(
            OrderFinancialEvent.findByIdAndUpdate(
                event._id,
                { $set: { reason: "Changed" } },
                { new: true }
            ).exec()
        );
        await assertPersistedUnchanged();

        const replacement = {
            ...eventPayload({
                order: event.order,
                actor: event.actor,
                idempotencyKey: "replacement-financial-event",
            }),
            _id: event._id,
        };
        await assert.rejects(
            OrderFinancialEvent.replaceOne(
                { _id: event._id },
                replacement
            ).exec()
        );
        await assertPersistedUnchanged();
        await assert.rejects(
            OrderFinancialEvent.findOneAndReplace(
                { _id: event._id },
                replacement
            ).exec()
        );
        await assertPersistedUnchanged();

        await assert.rejects(
            OrderFinancialEvent.bulkWrite([{
                updateOne: {
                    filter: { _id: event._id },
                    update: { $set: { amount: "1.00" } },
                },
            }])
        );
        await assertPersistedUnchanged();
        await assert.rejects(
            OrderFinancialEvent.bulkWrite([{
                deleteOne: { filter: { _id: event._id } },
            }])
        );
        await assertPersistedUnchanged();

        await assert.rejects(
            OrderFinancialEvent.findOneAndDelete({ _id: event._id }).exec()
        );
        await assertPersistedUnchanged();
        await assert.rejects(
            OrderFinancialEvent.deleteOne({ _id: event._id }).exec()
        );
        await assertPersistedUnchanged();
        await assert.rejects(
            OrderFinancialEvent.deleteMany({ _id: event._id }).exec()
        );
        await assertPersistedUnchanged();
    });

    test("document deletion and updateMany preserve persisted event data", async () => {
        const OrderFinancialEvent = await loadEventModel();
        const event = await new OrderFinancialEvent(eventPayload()).save();
        const snapshot = {
            amount: event.amount.toString(),
            reason: event.reason ?? null,
        };
        const assertPersistedUnchanged = async () => {
            const persisted = await OrderFinancialEvent.findById(event._id);
            assert.ok(persisted);
            assert.deepEqual({
                amount: persisted.amount.toString(),
                reason: persisted.reason ?? null,
            }, snapshot);
        };

        await assert.rejects(event.deleteOne());
        await assertPersistedUnchanged();

        await assert.rejects(
            OrderFinancialEvent.updateMany(
                { _id: event._id },
                { $set: { reason: "Changed" } }
            ).exec()
        );
        await assertPersistedUnchanged();
    });

    test("does not permit changes to financial snapshots or history completeness", async () => {
        const OrderFinancialEvent = await loadEventModel();
        const event = await new OrderFinancialEvent(eventPayload()).save();

        await assert.rejects(
            OrderFinancialEvent.updateOne(
                { _id: event._id },
                {
                    $set: {
                        amount: "1.00",
                        previousAmount: "2.00",
                        newAmount: "3.00",
                        historyCompleteness: "LEGACY_INCOMPLETE",
                    },
                }
            ).exec()
        );

        const persisted = await OrderFinancialEvent.findById(event._id);
        assert.equal(persisted.amount.toString(), "2000.00");
        assert.equal(persisted.historyCompleteness, "COMPLETE");
    });
});
