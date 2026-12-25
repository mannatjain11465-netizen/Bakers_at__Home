import assert from "node:assert/strict";
import { after, afterEach, before, describe, test } from "node:test";
import mongoose from "mongoose";
import { MongoMemoryReplSet } from "mongodb-memory-server";

let memoryReplicaSet;
const loadModel = async () => (await import("../src/models/PaymentTransaction.js")).default;
const payload = (overrides = {}) => ({
    order: new mongoose.Types.ObjectId(),
    type: "RECEIPT",
    amount: "2000.00",
    paymentMethod: "Cash",
    occurredAt: new Date("2026-12-24T00:00:00.000Z"),
    performedBy: new mongoose.Types.ObjectId(),
    idempotencyKey: `payment-${new mongoose.Types.ObjectId()}`,
    requestHash: "hash-1",
    status: "POSTED",
    ...overrides,
});

describe("PaymentTransaction model", () => {
    before(async () => {
        if (mongoose.connection.readyState !== 0) throw new Error("Tests require a fresh Mongoose connection.");
        memoryReplicaSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
        const uri = memoryReplicaSet.getUri("bakers_at_home_payment_transaction_model_test");
        const host = new URL(uri).hostname;
        if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(host)) throw new Error("MongoDB Memory Replica Set returned a non-local URI.");
        await mongoose.connect(uri);
        assert.equal(mongoose.connection.host, host);
        assert.equal(mongoose.connection.name, "bakers_at_home_payment_transaction_model_test");
    });

    afterEach(async () => {
        if (mongoose.connection.readyState !== 1) return;
        const name = "paymenttransactions";
        if (await mongoose.connection.db.listCollections({ name }).hasNext()) {
            await mongoose.connection.db.collection(name).deleteMany({});
        }
    });

    after(async () => {
        if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
        if (memoryReplicaSet) await memoryReplicaSet.stop();
    });

    test("accepts receipt, refund, and opening balance transactions", async () => {
        const PaymentTransaction = await loadModel();
        for (const overrides of [
            {},
            { type: "REFUND", paymentMethod: undefined, reason: "Customer refund" },
            { type: "OPENING_BALANCE", paymentMethod: undefined, reason: "Legacy reconciliation" },
        ]) {
            const transaction = new PaymentTransaction(payload(overrides));
            await transaction.validate();
        }
    });

    test("serializes exact Decimal128 amounts and accepts the maximum boundary", async () => {
        const PaymentTransaction = await loadModel();
        const transaction = new PaymentTransaction(payload({ amount: "999999999.99" }));
        await transaction.validate();
        assert.ok(transaction.amount instanceof mongoose.Types.Decimal128);
        assert.equal(transaction.amount.toString(), "999999999.99");
        assert.equal(JSON.parse(JSON.stringify(transaction)).amount, "999999999.99");
    });

    test("rejects zero, negative, inexact, over-precision, and excessive amounts", async () => {
        const PaymentTransaction = await loadModel();
        for (const amount of ["0.00", "-1.00", "1.234", "1000000000.00"]) {
            await assert.rejects(new PaymentTransaction(payload({ amount })).validate());
        }
        await assert.rejects(new PaymentTransaction(payload({ amount: 10 })).validate());
        const hydrated = new PaymentTransaction(payload());
        await hydrated.validate();
        hydrated.amount = 10;
        await assert.rejects(hydrated.validate());
    });

    test("requires references, supported type, POSTED status, and type-specific fields", async () => {
        const PaymentTransaction = await loadModel();
        for (const field of ["order", "performedBy", "idempotencyKey", "requestHash"]) {
            const input = payload();
            delete input[field];
            await assert.rejects(new PaymentTransaction(input).validate());
        }
        for (const overrides of [
            { type: "OTHER" },
            { status: "PENDING" },
            { paymentMethod: undefined },
            { type: "REFUND", paymentMethod: undefined },
            { type: "OPENING_BALANCE", paymentMethod: undefined },
            { type: "REFUND", paymentMethod: undefined, reason: "   " },
            { type: "OPENING_BALANCE", paymentMethod: undefined, reason: "   " },
        ]) {
            await assert.rejects(new PaymentTransaction(payload(overrides)).validate());
        }
        await assert.rejects(new PaymentTransaction(payload({ paymentMethod: "Card" })).validate());
    });

    test("defaults occurredAt", async () => {
        const PaymentTransaction = await loadModel();
        const input = payload();
        delete input.occurredAt;
        const transaction = new PaymentTransaction(input);
        assert.ok(transaction.occurredAt instanceof Date);
        assert.ok(Number.isFinite(transaction.occurredAt.getTime()));
        await transaction.validate();
    });

    test("enforces unique idempotency keys and the expected indexes", async () => {
        const PaymentTransaction = await loadModel();
        await PaymentTransaction.init();
        const input = payload();
        await new PaymentTransaction(input).save();
        await assert.rejects(new PaymentTransaction(input).save(), (error) => error.code === 11000);
        const indexes = PaymentTransaction.schema.indexes();
        assert.ok(indexes.some(([fields, options]) => fields.idempotencyKey === 1 && options.unique));
        assert.ok(indexes.some(([fields]) => fields.order === 1 && fields.occurredAt === 1 && fields._id === 1));
    });

    test("rejects document, query, replacement, bulk, and delete mutations", async () => {
        const PaymentTransaction = await loadModel();
        const transaction = await new PaymentTransaction(payload()).save();
        const unchanged = async () => {
            const current = await PaymentTransaction.findById(transaction._id);
            assert.equal(current.amount.toString(), "2000.00");
            assert.equal(current.reason, undefined);
        };
        transaction.amount = mongoose.Types.Decimal128.fromString("1.00");
        await assert.rejects(transaction.save());
        await unchanged();
        for (const operation of [
            PaymentTransaction.findByIdAndUpdate(transaction._id, { $set: { amount: "1.00" } }),
            PaymentTransaction.updateOne({ _id: transaction._id }, { $set: { reason: "Changed" } }),
            PaymentTransaction.updateMany({ _id: transaction._id }, { $set: { amount: "1.00" } }),
            PaymentTransaction.replaceOne({ _id: transaction._id }, payload({ _id: transaction._id })),
            PaymentTransaction.findOneAndReplace({ _id: transaction._id }, payload({ _id: transaction._id })),
            PaymentTransaction.findOneAndDelete({ _id: transaction._id }),
            PaymentTransaction.deleteOne({ _id: transaction._id }),
            PaymentTransaction.deleteMany({ _id: transaction._id }),
        ]) await assert.rejects(operation.exec());
        await unchanged();
        await assert.rejects(PaymentTransaction.bulkWrite([{ updateOne: { filter: { _id: transaction._id }, update: { $set: { amount: "1.00" } } } }]));
        await assert.rejects(PaymentTransaction.bulkWrite([{ deleteOne: { filter: { _id: transaction._id } } }]));
        await unchanged();
    });
});
