import assert from "node:assert/strict";
import {
    after,
    before,
    describe,
    test,
} from "node:test";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";

import Expense from "../src/models/Expense.js";

let memoryServer;

const validExpense = (overrides = {}) =>
    new Expense({
        expenseDate: new Date("2026-12-21T00:00:00.000Z"),
        amount: "125.50",
        category: "Ingredients",
        description: "Flour purchase",
        paymentMethod: "UPI",
        createdBy: new mongoose.Types.ObjectId(),
        ...overrides,
    });

const assertPathInvalid = async (expense, path) => {
    await assert.rejects(
        expense.validate(),
        (error) =>
            error.name === "ValidationError" &&
            Boolean(error.errors[path])
    );
};

describe("Expense model", () => {
    before(async () => {
        if (mongoose.connection.readyState !== 0) {
            throw new Error("Tests require a fresh Mongoose connection.");
        }

        memoryServer = await MongoMemoryServer.create();
        const testUri = memoryServer.getUri("bakers_at_home_expense_test");
        const testHost = new URL(testUri).hostname;
        const allowedHosts = new Set([
            "127.0.0.1",
            "localhost",
            "[::1]",
            "::1",
        ]);

        if (!allowedHosts.has(testHost)) {
            throw new Error("MongoDB Memory Server returned a non-local URI.");
        }

        await mongoose.connect(testUri);

        if (
            mongoose.connection.host !== testHost ||
            mongoose.connection.name !== "bakers_at_home_expense_test"
        ) {
            throw new Error("Mongoose did not connect to the isolated test database.");
        }

        await Expense.init();
    });

    after(async () => {
        try {
            if (mongoose.connection.readyState !== 0) {
                await mongoose.disconnect();
            }
        } finally {
            if (memoryServer) {
                await memoryServer.stop();
            }
        }
    });

    test("creates a valid expense with timestamps", async () => {
        const expense = await validExpense().save();

        assert.ok(expense._id);
        assert.ok(expense.createdAt instanceof Date);
        assert.ok(expense.updatedAt instanceof Date);
        assert.equal(expense.isVoided, false);
    });

    test("rejects invalid dates and persists valid expense dates", async () => {
        await assertPathInvalid(
            validExpense({ expenseDate: new Date(Number.NaN) }),
            "expenseDate"
        );
        await assertPathInvalid(
            validExpense({ expenseDate: "not-a-date" }),
            "expenseDate"
        );

        const expectedDate = new Date("2026-12-19T14:30:00.000Z");
        const expense = await validExpense({ expenseDate: expectedDate }).save();
        const persistedExpense = await Expense.findById(expense._id);

        assert.equal(persistedExpense.expenseDate.getTime(), expectedDate.getTime());
    });

    test("requires expense date, amount, category, description, payment method and creator", async () => {
        const requiredFields = [
            "expenseDate",
            "amount",
            "category",
            "description",
            "paymentMethod",
            "createdBy",
        ];

        for (const field of requiredFields) {
            await assertPathInvalid(validExpense({ [field]: undefined }), field);
        }
    });

    test("rejects categories and payment methods outside their enums", async () => {
        await assertPathInvalid(
            validExpense({ category: "Custom category" }),
            "category"
        );
        await assertPathInvalid(
            validExpense({ paymentMethod: "Cheque" }),
            "paymentMethod"
        );
    });

    test("rejects JavaScript Number amount inputs", async () => {
        await assertPathInvalid(validExpense({ amount: 125.5 }), "amount");
    });

    test("rejects zero, negative, malformed and non-finite amounts", async () => {
        for (const amount of [
            "0",
            "0.00",
            "-0.01",
            "NaN",
            "Infinity",
            "-Infinity",
            "not-an-amount",
            "1e2",
            "1E+2",
        ]) {
            await assertPathInvalid(validExpense({ amount }), "amount");
        }
    });

    test("rejects more than two fractional digits", async () => {
        await assertPathInvalid(validExpense({ amount: "1.001" }), "amount");
    });

    test("accepts Decimal128 values for internal document handling", async () => {
        const amount = mongoose.Types.Decimal128.fromString("125.50");
        const expense = validExpense({ amount });

        await expense.validate();
        assert.equal(expense.amount.toString(), "125.50");
    });

    test("accepts the maximum amount and rejects amounts above the limit", async () => {
        await validExpense({ amount: "999999999.99" }).validate();
        await assertPathInvalid(
            validExpense({ amount: "1000000000.00" }),
            "amount"
        );
    });

    test("rejects an empty description after trimming", async () => {
        await assertPathInvalid(validExpense({ description: "   " }), "description");
    });

    test("trims description and vendor whitespace", async () => {
        const expense = validExpense({
            description: "  Butter purchase  ",
            vendor: "  Local market  ",
        });

        await expense.validate();

        assert.equal(expense.description, "Butter purchase");
        assert.equal(expense.vendor, "Local market");
    });

    test("vendor is optional", async () => {
        const expense = validExpense();

        await expense.validate();
        assert.equal(expense.vendor, undefined);
    });

    test("accepts a voided expense with a trimmed reason", async () => {
        const expense = validExpense({
            isVoided: true,
            voidReason: "  Duplicate entry  ",
        });

        await expense.validate();
        assert.equal(expense.voidReason, "Duplicate entry");
    });

    test("valid voided expenses remain valid when ordinary fields are edited", async () => {
        const expense = await validExpense({
            isVoided: true,
            voidReason: "Duplicate entry",
        }).save();

        expense.description = "Corrected description";
        expense.updatedBy = new mongoose.Types.ObjectId();
        await expense.save();

        const persistedExpense = await Expense.findById(expense._id);
        assert.equal(persistedExpense.isVoided, true);
        assert.equal(persistedExpense.voidReason, "Duplicate entry");
        assert.equal(persistedExpense.description, "Corrected description");
    });

    test("rejects a voided expense without a non-empty reason", async () => {
        await assertPathInvalid(
            validExpense({ isVoided: true }),
            "voidReason"
        );
        await assertPathInvalid(
            validExpense({ isVoided: true, voidReason: "   " }),
            "voidReason"
        );
    });

    test("rejects a void reason on a non-voided expense", async () => {
        await assertPathInvalid(
            validExpense({ voidReason: "Not voided" }),
            "voidReason"
        );
    });

    test("prevents unvoiding a persisted expense through document save", async () => {
        const expense = await validExpense({
            isVoided: true,
            voidReason: "Duplicate entry",
        }).save();

        expense.isVoided = false;
        expense.voidReason = undefined;

        await assert.rejects(
            expense.save(),
            (error) =>
                error.name === "ValidationError" &&
                Boolean(error.errors.isVoided)
        );

        const persistedExpense = await Expense.findById(expense._id);
        assert.equal(persistedExpense.isVoided, true);
        assert.equal(persistedExpense.voidReason, "Duplicate entry");
    });

    test("ordinary non-voided expenses remain editable through document save", async () => {
        const expense = await validExpense().save();
        expense.description = "Updated flour purchase";
        expense.vendor = "Updated vendor";
        expense.updatedBy = new mongoose.Types.ObjectId();

        await expense.save();

        const persistedExpense = await Expense.findById(expense._id);
        assert.equal(persistedExpense.isVoided, false);
        assert.equal(persistedExpense.description, "Updated flour purchase");
        assert.equal(persistedExpense.vendor, "Updated vendor");
    });

    test("ordinary document saves cannot remove or modify a persisted void reason", async () => {
        for (const changedReason of [undefined, "Changed reason"]) {
            const expense = await validExpense({
                isVoided: true,
                voidReason: "Duplicate entry",
            }).save();

            expense.voidReason = changedReason;

            await assert.rejects(
                expense.save(),
                (error) =>
                    error.name === "ValidationError" &&
                    Boolean(error.errors.voidReason)
            );

            const persistedExpense = await Expense.findById(expense._id);
            assert.equal(persistedExpense.isVoided, true);
            assert.equal(persistedExpense.voidReason, "Duplicate entry");
        }
    });

    test("round-trips Decimal128 amounts as precise decimal strings", async () => {
        const originalAmount = "123456789.12";
        const expense = await validExpense({ amount: originalAmount }).save();
        const serialized = JSON.parse(JSON.stringify(expense));

        assert.equal(expense.amount.toString(), originalAmount);
        assert.equal(serialized.amount, originalAmount);
    });

    test("defines date and category/date filtering indexes", () => {
        const indexes = Expense.schema.indexes();

        assert.ok(indexes.some(([fields, options]) =>
            fields.expenseDate === -1 &&
            fields._id === -1 &&
            options.name === "expense_date_v1"
        ));
        assert.ok(indexes.some(([fields, options]) =>
            fields.category === 1 &&
            fields.expenseDate === -1 &&
            fields._id === -1 &&
            options.name === "expense_category_date_v1"
        ));
    });

    test("uses timestamps and references User for audit fields", () => {
        const schema = Expense.schema;

        assert.equal(schema.options.timestamps, true);
        assert.equal(schema.path("createdBy").options.ref, "User");
        assert.equal(schema.path("updatedBy").options.ref, "User");
        assert.equal(schema.path("createdBy").options.immutable, true);
        assert.equal(schema.path("updatedBy").options.required, undefined);
    });
});
