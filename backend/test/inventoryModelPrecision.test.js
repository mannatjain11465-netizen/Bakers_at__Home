import assert from "node:assert/strict";
import { test } from "node:test";
import mongoose from "mongoose";

import Ingredient from "../src/models/Ingredient.js";
import StockMovement from "../src/models/StockMovement.js";

const validIngredient = (overrides = {}) =>
    new Ingredient({
        name: "Test ingredient",
        category: "Baking",
        unit: "g",
        costPerUnit: "0.045",
        ...overrides,
    });

const validMovement = (overrides = {}) =>
    new StockMovement({
        ingredient: new mongoose.Types.ObjectId(),
        type: "IN",
        quantity: 0.001,
        unit: "g",
        previousStock: 1.234,
        newStock: 1.235,
        reason: "Test movement",
        performedBy: new mongoose.Types.ObjectId(),
        idempotencyKey: "test-idempotency-key",
        requestHash: "test-request-hash",
        ...overrides,
    });

const getValidationError = async (document) => {
    try {
        await document.validate();
        return null;
    } catch (error) {
        return error;
    }
};

const assertPathInvalid = async (document, path) => {
    const error = await getValidationError(document);

    assert.ok(error, `Expected ${path} validation to fail.`);
    assert.equal(error.name, "ValidationError");
    assert.ok(error.errors[path], `Expected a validation error for ${path}.`);
};

test("ingredient accepts three-decimal g and ml stock and thresholds", async () => {
    await validIngredient({
        unit: "g",
        currentStock: 1.234,
        minimumStock: 0.001,
    }).validate();

    await validIngredient({
        unit: "ml",
        currentStock: 12.345,
        minimumStock: 0.125,
    }).validate();
});

test("ingredient rejects four-decimal g and ml stock and thresholds", async () => {
    await assertPathInvalid(
        validIngredient({ unit: "g", currentStock: 1.2345 }),
        "currentStock"
    );
    await assertPathInvalid(
        validIngredient({ unit: "ml", minimumStock: 0.0001 }),
        "minimumStock"
    );
});

test("ingredient rejects negative and non-finite stock values", async () => {
    await assertPathInvalid(
        validIngredient({ currentStock: -0.001 }),
        "currentStock"
    );
    await assertPathInvalid(
        validIngredient({ minimumStock: Infinity }),
        "minimumStock"
    );
});

test("ingredient requires whole-number pcs stock and thresholds", async () => {
    await assertPathInvalid(
        validIngredient({ unit: "pcs", currentStock: 1.5 }),
        "currentStock"
    );
    await assertPathInvalid(
        validIngredient({ unit: "pcs", minimumStock: 2.5 }),
        "minimumStock"
    );
});

test("ingredient rejects unsafe thousandths magnitudes", async () => {
    await assertPathInvalid(
        validIngredient({ unit: "g", currentStock: Number.MAX_SAFE_INTEGER }),
        "currentStock"
    );
    await assertPathInvalid(
        validIngredient({ unit: "ml", minimumStock: Number.MAX_SAFE_INTEGER }),
        "minimumStock"
    );
});

test("ingredient accepts the safe magnitude limit and rejects values above it", async () => {
    const maximum = Number.MAX_SAFE_INTEGER / 1000;

    await validIngredient({
        unit: "g",
        currentStock: maximum,
        minimumStock: maximum,
    }).validate();

    await assertPathInvalid(
        validIngredient({ unit: "g", currentStock: maximum + 1 }),
        "currentStock"
    );
});

test("ingredient rejects a Number that cannot round-trip to thousandths", async () => {
    const impreciseSum = 0.1 + 0.2;

    await assertPathInvalid(
        validIngredient({ unit: "g", currentStock: impreciseSum }),
        "currentStock"
    );
});

test("movement accepts three-decimal g and ml values", async () => {
    await validMovement({
        type: "IN",
        unit: "g",
        quantity: 0.001,
        previousStock: 1.234,
        newStock: 1.235,
    }).validate();

    await validMovement({
        type: "OUT",
        unit: "ml",
        quantity: 0.125,
        previousStock: 12.345,
        newStock: 12.22,
    }).validate();
});

test("movement rejects four-decimal quantity and balances", async () => {
    await assertPathInvalid(
        validMovement({
            quantity: 0.0001,
            previousStock: 1,
            newStock: 1.0001,
        }),
        "quantity"
    );
    await assertPathInvalid(
        validMovement({
            quantity: 1,
            previousStock: 1.0001,
            newStock: 2.0001,
        }),
        "previousStock"
    );
    await assertPathInvalid(
        validMovement({
            quantity: 1,
            previousStock: 1,
            newStock: 2.0001,
        }),
        "newStock"
    );
});

test("movement rejects negative and non-finite quantities or balances", async () => {
    await assertPathInvalid(
        validMovement({ quantity: -0.001 }),
        "quantity"
    );
    await assertPathInvalid(
        validMovement({ previousStock: -0.001 }),
        "previousStock"
    );
    await assertPathInvalid(
        validMovement({ newStock: Infinity }),
        "newStock"
    );
});

test("movement requires whole-number pcs quantities and balances", async () => {
    await assertPathInvalid(
        validMovement({
            unit: "pcs",
            quantity: 1.5,
            previousStock: 2,
            newStock: 3.5,
        }),
        "quantity"
    );
    await assertPathInvalid(
        validMovement({
            unit: "pcs",
            quantity: 1,
            previousStock: 1.5,
            newStock: 2.5,
        }),
        "previousStock"
    );
    await assertPathInvalid(
        validMovement({
            unit: "pcs",
            quantity: 1,
            previousStock: 1,
            newStock: 2.5,
        }),
        "newStock"
    );
});

test("movement rejects unsafe thousandths magnitudes", async () => {
    await assertPathInvalid(
        validMovement({
            quantity: Number.MAX_SAFE_INTEGER,
            previousStock: 0,
            newStock: Number.MAX_SAFE_INTEGER,
        }),
        "quantity"
    );
    await assertPathInvalid(
        validMovement({
            quantity: 1,
            previousStock: Number.MAX_SAFE_INTEGER,
            newStock: Number.MAX_SAFE_INTEGER,
        }),
        "previousStock"
    );
    await assertPathInvalid(
        validMovement({
            quantity: 1,
            previousStock: 0,
            newStock: Number.MAX_SAFE_INTEGER,
        }),
        "newStock"
    );
});

test("movement accepts the safe magnitude limit and rejects values above it", async () => {
    const maximum = Number.MAX_SAFE_INTEGER / 1000;

    await validMovement({
        quantity: maximum,
        previousStock: 0,
        newStock: maximum,
    }).validate();

    await assertPathInvalid(
        validMovement({
            quantity: maximum + 1,
            previousStock: 0,
            newStock: maximum + 1,
        }),
        "quantity"
    );
});

test("movement rejects a Number that cannot round-trip to thousandths", async () => {
    const impreciseSum = 0.1 + 0.2;

    await assertPathInvalid(
        validMovement({
            quantity: impreciseSum,
            previousStock: 0,
            newStock: impreciseSum,
        }),
        "quantity"
    );
});

test("movement arithmetic and adjustment-direction rules remain enforced", async () => {
    await validMovement({
        type: "ADJUSTMENT",
        adjustmentDirection: "INCREASE",
        quantity: 0.25,
        previousStock: 1,
        newStock: 1.25,
    }).validate();

    await validMovement({
        type: "ADJUSTMENT",
        adjustmentDirection: "DECREASE",
        quantity: 0.25,
        previousStock: 1.25,
        newStock: 1,
    }).validate();

    await assertPathInvalid(
        validMovement({
            quantity: 1,
            previousStock: 1,
            newStock: 3,
        }),
        "newStock"
    );
    await assertPathInvalid(
        validMovement({
            type: "OUT",
            quantity: 2,
            previousStock: 1,
            newStock: 0,
        }),
        "newStock"
    );
    await assertPathInvalid(
        validMovement({
            type: "IN",
            adjustmentDirection: "INCREASE",
            quantity: 1,
            previousStock: 1,
            newStock: 2,
        }),
        "adjustmentDirection"
    );
});
