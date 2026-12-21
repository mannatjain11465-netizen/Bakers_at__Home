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
import { MongoMemoryReplSet } from "mongodb-memory-server";
import jwt from "jsonwebtoken";
import request from "supertest";

import app from "../src/app.js";
import Ingredient from "../src/models/Ingredient.js";
import StockMovement from "../src/models/StockMovement.js";
import User from "../src/models/User.js";
import { StockMovementError } from "../src/services/stockMovementService.js";

const TEST_JWT_SECRET = "stock-movement-test-secret-only";
const TEST_JWT_EXPIRES_IN = "1h";

process.env.JWT_SECRET = TEST_JWT_SECRET;
process.env.JWT_EXPIRES_IN = TEST_JWT_EXPIRES_IN;

const ownerCredentials = {
    email: "stock-owner@test.invalid",
    password: "Stock-owner-password-123",
};

const employeeCredentials = {
    email: "stock-employee@test.invalid",
    password: "Stock-employee-password-123",
};

let memoryReplicaSet;
let ownerToken;
let employeeToken;
let ownerId;
let employeeId;

const auth = (token) => ({ Authorization: `Bearer ${token}` });

const createIngredient = async ({
    name = "Stock test ingredient",
    unit = "g",
    currentStock = 0,
    isActive = true,
} = {}) => Ingredient.create({
    name,
    category: "Baking",
    unit,
    currentStock,
    minimumStock: 0,
    costPerUnit: "0.045",
    isActive,
});

const stockRequest = ({
    operation = "stock-in",
    ingredientId,
    quantity = "1",
    reason = "Inventory delivery",
    token = ownerToken,
    idempotencyKey = `stock-key-${new mongoose.Types.ObjectId()}`,
    body = {},
}) =>
    request(app)
        .post(`/api/ingredients/${ingredientId}/${operation}`)
        .set(auth(token))
        .set("Idempotency-Key", idempotencyKey)
        .send({ quantity, reason, ...body });

const historyRequest = ({
    path = "/api/inventory/movements",
    token = ownerToken,
    query,
} = {}) => {
    let requestBuilder = request(app).get(path);
    if (token) requestBuilder = requestBuilder.set(auth(token));
    if (query) requestBuilder = requestBuilder.query(query);
    return requestBuilder;
};

const createHistoryMovement = async ({
    ingredient,
    type = "IN",
    quantity = 1,
    previousStock = 0,
    newStock = previousStock + quantity,
    performedBy = ownerId,
    createdAt = new Date(),
    adjustmentDirection,
} = {}) => StockMovement.create({
    ingredient: ingredient._id,
    type,
    quantity,
    unit: ingredient.unit,
    previousStock,
    newStock,
    ...(adjustmentDirection ? { adjustmentDirection } : {}),
    reason: "History test movement",
    performedBy,
    idempotencyKey: `history-key-${new mongoose.Types.ObjectId()}`,
    requestHash: `history-hash-${new mongoose.Types.ObjectId()}`,
    createdAt,
    updatedAt: createdAt,
});

describe("Stock In / Stock Out API", () => {
    before(async () => {
        if (mongoose.connection.readyState !== 0) {
            throw new Error("Tests require a fresh Mongoose connection.");
        }

        memoryReplicaSet = await MongoMemoryReplSet.create({
            replSet: { count: 1 },
        });

        const testUri = memoryReplicaSet.getUri("bakers_at_home_stock_test");
        const testHost = new URL(testUri).hostname;
        const allowedHosts = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

        if (!allowedHosts.has(testHost)) {
            throw new Error("MongoDB Memory Replica Set returned a non-local URI.");
        }

        await mongoose.connect(testUri);

        if (
            mongoose.connection.host !== testHost ||
            mongoose.connection.name !== "bakers_at_home_stock_test"
        ) {
            throw new Error("Mongoose did not connect to the isolated test database.");
        }

        await Promise.all([
            Ingredient.init(),
            StockMovement.init(),
            User.init(),
        ]);
    });

    beforeEach(async () => {
        await Promise.all([
            Ingredient.deleteMany({}),
            StockMovement.deleteMany({}),
            User.deleteMany({}),
        ]);

        const [owner, employee] = await Promise.all([
            User.create({
                name: "Stock Test Owner",
                ...ownerCredentials,
                phone: "3333333333",
                role: "owner",
            }),
            User.create({
                name: "Stock Test Employee",
                ...employeeCredentials,
                phone: "4444444444",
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
            await Promise.all([
                Ingredient.deleteMany({}),
                StockMovement.deleteMany({}),
                User.deleteMany({}),
            ]);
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

    test("owner and employee can perform stock-in and stock-out", async () => {
        const ingredient = await createIngredient();

        const operations = [
            { operation: "stock-in", quantity: "1", token: ownerToken },
            { operation: "stock-out", quantity: "0.25", token: ownerToken },
            { operation: "stock-in", quantity: "0.5", token: employeeToken },
            { operation: "stock-out", quantity: "0.25", token: employeeToken },
        ];

        for (const [index, operation] of operations.entries()) {
            const response = await stockRequest({
                ingredientId: ingredient._id,
                ...operation,
                idempotencyKey: `role-operation-${index}`,
            });
            assert.equal(response.status, 201, response.text);
            assert.equal(response.body.success, true);
        }

        const updated = await Ingredient.findById(ingredient._id).lean();
        const movements = await StockMovement.find({
            ingredient: ingredient._id,
        }).lean();

        assert.equal(updated.currentStock, 1);
        assert.equal(movements.length, 4);
        assert.deepEqual(
            new Set(movements.map((movement) => movement.performedBy.toString())),
            new Set([ownerId, employeeId])
        );
    });

    test("stock-in updates the balance and records the matching movement", async () => {
        const ingredient = await createIngredient({ currentStock: 1.25 });
        const idempotencyKey = "owner-stock-in-success";
        const response = await stockRequest({
            ingredientId: ingredient._id,
            quantity: "0.375",
            idempotencyKey,
        });

        assert.equal(response.status, 201, response.text);
        assert.equal(response.body.data.type, "IN");
        assert.equal(response.body.data.quantity, "0.375");
        assert.equal(response.body.data.unit, "g");
        assert.equal(response.body.data.previousStock, "1.25");
        assert.equal(response.body.data.newStock, "1.625");
        assert.equal(response.body.data.performedBy, ownerId);

        const updated = await Ingredient.findById(ingredient._id).lean();
        const movement = await StockMovement.findOne({
            idempotencyKey,
        }).lean();

        assert.equal(updated.currentStock, 1.625);
        assert.equal(await StockMovement.countDocuments({ ingredient: ingredient._id }), 1);
        assert.equal(movement.newStock, 1.625);
        assert.equal(movement.performedBy.toString(), ownerId);
    });

    test("stock-out succeeds for an employee and records the Ingredient unit", async () => {
        const ingredient = await createIngredient({
            unit: "ml",
            currentStock: 3.5,
        });
        const response = await stockRequest({
            operation: "stock-out",
            ingredientId: ingredient._id,
            quantity: "1.25",
            token: employeeToken,
            idempotencyKey: "employee-stock-out",
        });

        assert.equal(response.status, 201, response.text);
        assert.equal(response.body.data.unit, "ml");
        assert.equal(response.body.data.previousStock, "3.5");
        assert.equal(response.body.data.newStock, "2.25");
        assert.equal(response.body.data.performedBy, employeeId);

        const movement = await StockMovement.findOne({
            idempotencyKey: "employee-stock-out",
        }).lean();
        const updated = await Ingredient.findById(ingredient._id).lean();
        assert.equal(updated.currentStock, 2.25);
        assert.equal(movement.unit, ingredient.unit);
        assert.equal(movement.performedBy.toString(), employeeId);
    });

    test("stock-out rejects insufficient stock without creating a movement", async () => {
        const ingredient = await createIngredient({ currentStock: 0.5 });
        const response = await stockRequest({
            operation: "stock-out",
            ingredientId: ingredient._id,
            quantity: "0.501",
        });

        assert.equal(response.status, 409);
        assert.equal(response.body.code, "INSUFFICIENT_STOCK");
        assert.equal(
            (await Ingredient.findById(ingredient._id)).currentStock,
            0.5
        );
        assert.equal(await StockMovement.countDocuments({}), 0);
    });

    test("missing and inactive ingredients are rejected", async () => {
        const inactive = await createIngredient({ isActive: false });
        const missingId = new mongoose.Types.ObjectId();

        const inactiveResponse = await stockRequest({
            ingredientId: inactive._id,
            idempotencyKey: "inactive-stock",
        });
        const missingResponse = await stockRequest({
            ingredientId: missingId,
            idempotencyKey: "missing-stock",
        });
        const invalidIdResponse = await stockRequest({
            ingredientId: "not-an-object-id",
            idempotencyKey: "invalid-id-stock",
        });

        assert.equal(inactiveResponse.status, 409);
        assert.equal(inactiveResponse.body.code, "INGREDIENT_INACTIVE");
        assert.equal(missingResponse.status, 404);
        assert.equal(missingResponse.body.code, "INGREDIENT_NOT_FOUND");
        assert.equal(invalidIdResponse.status, 400);
        assert.equal(await StockMovement.countDocuments({}), 0);
    });

    test("unauthenticated requests are rejected", async () => {
        const ingredient = await createIngredient();
        const response = await request(app)
            .post(`/api/ingredients/${ingredient._id}/stock-in`)
            .set("Idempotency-Key", "unauthenticated-stock")
            .send({ quantity: "1", reason: "Inventory delivery" });

        assert.equal(response.status, 401);
        assert.equal(await StockMovement.countDocuments({}), 0);
    });

    test("requires an idempotency key and non-empty reason", async () => {
        const ingredient = await createIngredient();
        const missingKey = await request(app)
            .post(`/api/ingredients/${ingredient._id}/stock-in`)
            .set(auth(ownerToken))
            .send({ quantity: "1", reason: "Inventory delivery" });
        const blankKey = await stockRequest({
            ingredientId: ingredient._id,
            idempotencyKey: "   ",
        });
        const blankReason = await stockRequest({
            ingredientId: ingredient._id,
            reason: "   ",
            idempotencyKey: "blank-reason-key",
        });

        assert.equal(missingKey.status, 400);
        assert.equal(blankKey.status, 400);
        assert.equal(blankReason.status, 400);
        assert.equal(await StockMovement.countDocuments({}), 0);
    });

    test("rejects invalid quantities, precision, and non-string JSON numbers", async () => {
        const ingredient = await createIngredient();
        const invalidQuantities = [
            1,
            "0",
            "0.000",
            "-1",
            "1e2",
            " 1",
            "1 ",
            "1.0001",
            "",
            null,
        ];

        for (const [index, quantity] of invalidQuantities.entries()) {
            const response = await stockRequest({
                ingredientId: ingredient._id,
                quantity,
                idempotencyKey: `invalid-quantity-${index}`,
            });
            assert.equal(response.status, 400, `${String(quantity)}: ${response.text}`);
        }

        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 0);
        assert.equal(await StockMovement.countDocuments({}), 0);
    });

    test("pcs accepts positive integer strings and rejects fractions", async () => {
        const ingredient = await createIngredient({ unit: "pcs" });
        const valid = await stockRequest({
            ingredientId: ingredient._id,
            quantity: "3",
            idempotencyKey: "pcs-valid-in",
        });
        assert.equal(valid.status, 201, valid.text);
        assert.equal(valid.body.data.quantity, "3");

        for (const [index, quantity] of ["1.5", "1.0", "0", "2e0"].entries()) {
            const invalid = await stockRequest({
                ingredientId: ingredient._id,
                quantity,
                idempotencyKey: `pcs-invalid-${index}`,
            });
            assert.equal(invalid.status, 400, invalid.text);
        }

        const stockOut = await stockRequest({
            operation: "stock-out",
            ingredientId: ingredient._id,
            quantity: "2",
            idempotencyKey: "pcs-valid-out",
        });
        assert.equal(stockOut.status, 201, stockOut.text);
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 1);
        assert.equal(await StockMovement.countDocuments({}), 2);
    });

    test("rejects unexpected request properties", async () => {
        const ingredient = await createIngredient();
        const forbidden = [
            "unit",
            "performedBy",
            "requestHash",
            "previousStock",
            "newStock",
            "currentStock",
            "idempotencyKey",
        ];

        for (const [index, property] of forbidden.entries()) {
            const response = await stockRequest({
                ingredientId: ingredient._id,
                idempotencyKey: `unexpected-field-${index}`,
                body: { [property]: "forbidden" },
            });
            assert.equal(response.status, 400, `${property}: ${response.text}`);
        }

        assert.equal(await StockMovement.countDocuments({}), 0);
    });

    test("same idempotency key and request returns the original result", async () => {
        const ingredient = await createIngredient();
        const first = await stockRequest({
            ingredientId: ingredient._id,
            quantity: "1.125",
            idempotencyKey: "replay-stock-in",
        });
        await Ingredient.updateOne(
            { _id: ingredient._id },
            { $set: { isActive: false } }
        );
        const replay = await stockRequest({
            ingredientId: ingredient._id,
            quantity: "1.125",
            idempotencyKey: "replay-stock-in",
        });

        assert.equal(first.status, 201, first.text);
        assert.equal(replay.status, 201, replay.text);
        assert.deepEqual(replay.body, first.body);
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 1.125);
        assert.equal(await StockMovement.countDocuments({}), 1);
    });

    test("simultaneous identical requests with one key apply stock once", async () => {
        const ingredient = await createIngredient();
        const options = {
            ingredientId: ingredient._id,
            quantity: "1.125",
            idempotencyKey: "simultaneous-identical-stock",
        };

        const [first, second] = await Promise.all([
            stockRequest(options),
            stockRequest(options),
        ]);

        assert.equal(first.status, 201, first.text);
        assert.equal(second.status, 201, second.text);
        assert.deepEqual(second.body, first.body);
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 1.125);
        assert.equal(await StockMovement.countDocuments({}), 1);
    });

    test("same idempotency key with a different request returns 409", async () => {
        const ingredient = await createIngredient();
        const first = await stockRequest({
            ingredientId: ingredient._id,
            quantity: "1",
            idempotencyKey: "conflicting-stock-key",
        });
        const conflict = await stockRequest({
            ingredientId: ingredient._id,
            quantity: "2",
            idempotencyKey: "conflicting-stock-key",
        });

        assert.equal(first.status, 201, first.text);
        assert.equal(conflict.status, 409);
        assert.equal(conflict.body.code, "IDEMPOTENCY_KEY_REUSED");
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 1);
        assert.equal(await StockMovement.countDocuments({}), 1);
    });

    test("concurrent reuse of an idempotency key cannot create duplicate movements", async () => {
        const [firstIngredient, secondIngredient] = await Promise.all([
            createIngredient({ name: "First concurrent ingredient" }),
            createIngredient({ name: "Second concurrent ingredient" }),
        ]);

        const responses = await Promise.all([
            stockRequest({
                ingredientId: firstIngredient._id,
                idempotencyKey: "racing-global-key",
            }),
            stockRequest({
                ingredientId: secondIngredient._id,
                idempotencyKey: "racing-global-key",
            }),
        ]);

        assert.deepEqual(
            responses.map((response) => response.status).sort(),
            [201, 409]
        );
        assert.equal(await StockMovement.countDocuments({}), 1);

        const balances = [
            (await Ingredient.findById(firstIngredient._id)).currentStock,
            (await Ingredient.findById(secondIngredient._id)).currentStock,
        ].sort();
        assert.deepEqual(balances, [0, 1]);
    });

    test("concurrent stock-in operations preserve balance and movement history", async () => {
        const ingredient = await createIngredient();
        const responses = await Promise.all(
            ["concurrent-stock-1", "concurrent-stock-2", "concurrent-stock-3"]
                .map((idempotencyKey) =>
                    stockRequest({
                        ingredientId: ingredient._id,
                        quantity: "1",
                        idempotencyKey,
                    })
                )
        );

        for (const response of responses) {
            assert.equal(response.status, 201, response.text);
        }

        const updated = await Ingredient.findById(ingredient._id).lean();
        const movements = await StockMovement.find({
            ingredient: ingredient._id,
        }).lean();

        assert.equal(updated.currentStock, 3);
        assert.equal(movements.length, 3);
        assert.deepEqual(
            movements.map(({ previousStock, newStock }) => [
                previousStock,
                newStock,
            ]).sort((left, right) => left[0] - right[0]),
            [[0, 1], [1, 2], [2, 3]]
        );
    });

    test("concurrent stock-outs cannot oversell available stock", async () => {
        const ingredient = await createIngredient({ currentStock: 1 });
        const responses = await Promise.all([
            stockRequest({
                operation: "stock-out",
                ingredientId: ingredient._id,
                quantity: "1",
                idempotencyKey: "concurrent-stock-out-1",
            }),
            stockRequest({
                operation: "stock-out",
                ingredientId: ingredient._id,
                quantity: "1",
                idempotencyKey: "concurrent-stock-out-2",
            }),
        ]);

        assert.deepEqual(
            responses.map((response) => response.status).sort(),
            [201, 409]
        );
        const insufficient = responses.find(
            (response) => response.status === 409
        );
        assert.equal(insufficient.body.code, "INSUFFICIENT_STOCK");
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 0);
        assert.equal(await StockMovement.countDocuments({}), 1);
    });

    test("concurrent stock-in and stock-out preserve the balance history chain", async () => {
        const ingredient = await createIngredient({ currentStock: 1 });
        const responses = await Promise.all([
            stockRequest({
                operation: "stock-in",
                ingredientId: ingredient._id,
                quantity: "1",
                idempotencyKey: "mixed-concurrent-in",
            }),
            stockRequest({
                operation: "stock-out",
                ingredientId: ingredient._id,
                quantity: "1",
                idempotencyKey: "mixed-concurrent-out",
            }),
        ]);

        for (const response of responses) {
            assert.equal(response.status, 201, response.text);
        }

        const movements = await StockMovement.find({
            ingredient: ingredient._id,
        }).lean();
        const finalIngredient = await Ingredient.findById(ingredient._id).lean();
        assert.equal(finalIngredient.currentStock, 1);
        assert.equal(movements.length, 2);

        const balances = new Set(
            movements.map(({ previousStock, newStock }) =>
                `${previousStock}:${newStock}`
            )
        );
        assert.ok(
            (balances.has("0:1") && balances.has("1:0")) ||
            (balances.has("1:2") && balances.has("2:1"))
        );
    });

    test("unknown commit plus abort failure returns 503 and preserves same-key retry guidance", async () => {
        const ingredient = await createIngredient({ currentStock: 2 });
        const originalStartSession = mongoose.startSession;
        let commitAttempts = 0;
        let abortAttempts = 0;

        mongoose.startSession = async function (...args) {
            const session = await originalStartSession.apply(this, args);
            const originalAbort = session.abortTransaction.bind(session);

            session.commitTransaction = async () => {
                commitAttempts += 1;
                const error = new Error("Injected unknown commit result.");
                error.hasErrorLabel = (label) =>
                    label === "UnknownTransactionCommitResult";
                throw error;
            };

            session.abortTransaction = async (...abortArgs) => {
                abortAttempts += 1;
                await originalAbort(...abortArgs);
                throw new Error("Injected abort acknowledgement failure.");
            };

            return session;
        };

        let response;
        try {
            response = await stockRequest({
                ingredientId: ingredient._id,
                quantity: "1",
                idempotencyKey: "ambiguous-commit-retry-key",
            });
        } finally {
            mongoose.startSession = originalStartSession;
        }

        assert.equal(commitAttempts, 3);
        assert.equal(abortAttempts, 1);
        assert.equal(response.status, 503);
        assert.equal(response.body.code, "UNKNOWN_TRANSACTION_OUTCOME");
        assert.match(response.body.message, /SAME Idempotency-Key/);
        assert.match(response.body.message, /do not generate a new key/);
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 2);
        assert.equal(await StockMovement.countDocuments({}), 0);

        const retry = await stockRequest({
            ingredientId: ingredient._id,
            quantity: "1",
            idempotencyKey: "ambiguous-commit-retry-key",
        });
        assert.equal(retry.status, 201, retry.text);
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 3);
        assert.equal(await StockMovement.countDocuments({}), 1);
    });

    test("movement creation failure rolls back the Ingredient balance", async () => {
        const ingredient = await createIngredient({ currentStock: 2 });
        const originalSave = StockMovement.prototype.save;
        StockMovement.prototype.save = async function (...args) {
            if (this.idempotencyKey === "force-movement-failure") {
                throw new StockMovementError(
                    503,
                    "Forced test movement failure.",
                    "FORCED_TEST_FAILURE"
                );
            }
            return originalSave.apply(this, args);
        };

        let response;
        try {
            response = await stockRequest({
                ingredientId: ingredient._id,
                quantity: "1",
                idempotencyKey: "force-movement-failure",
            });
        } finally {
            StockMovement.prototype.save = originalSave;
        }

        assert.equal(response.status, 503);
        assert.equal(
            (await Ingredient.findById(ingredient._id)).currentStock,
            2
        );
        assert.equal(await StockMovement.countDocuments({}), 0);

        const retry = await stockRequest({
            ingredientId: ingredient._id,
            quantity: "1",
            idempotencyKey: "force-movement-failure",
        });
        assert.equal(retry.status, 201, retry.text);
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 3);
        assert.equal(await StockMovement.countDocuments({}), 1);
    });

    test("owners and employees can read nested and global movement history safely", async () => {
        const ingredient = await createIngredient({ name: "History Cocoa" });
        const stockIn = await stockRequest({
            ingredientId: ingredient._id,
            quantity: "2.125",
            idempotencyKey: "history-access-in",
        });
        const stockOut = await stockRequest({
            operation: "stock-out",
            ingredientId: ingredient._id,
            quantity: "0.5",
            token: employeeToken,
            idempotencyKey: "history-access-out",
        });
        assert.equal(stockIn.status, 201, stockIn.text);
        assert.equal(stockOut.status, 201, stockOut.text);

        const paths = [
            `/api/ingredients/${ingredient._id}/movements`,
            "/api/inventory/movements",
        ];
        let nestedEmployeeResponse;
        for (const path of paths) {
            for (const token of [ownerToken, employeeToken]) {
                const response = await historyRequest({ path, token });
                assert.equal(response.status, 200, response.text);
                assert.equal(response.body.success, true);
                assert.equal(response.body.data.length, 2);
                assert.deepEqual(response.body.pagination, {
                    page: 1,
                    limit: 25,
                    hasMore: false,
                    nextPage: null,
                });
                if (path.startsWith("/api/ingredients/") && token === employeeToken) {
                    nestedEmployeeResponse = response;
                }
            }
        }

        const [latest, earliest] = nestedEmployeeResponse.body.data;
        assert.equal(latest.type, "OUT");
        assert.equal(latest.quantity, "0.5");
        assert.equal(latest.unit, "g");
        assert.equal(latest.previousStock, "2.125");
        assert.equal(latest.newStock, "1.625");
        assert.equal(latest.reason, "Inventory delivery");
        assert.equal(latest.ingredient._id, ingredient._id.toString());
        assert.equal(latest.ingredient.name, "History Cocoa");
        assert.equal(latest.performedBy._id, employeeId);
        assert.equal(latest.performedBy.name, "Stock Test Employee");
        assert.equal(earliest.performedBy._id, ownerId);

        assert.deepEqual(
            Object.keys(latest).sort(),
            [
                "_id",
                "createdAt",
                "ingredient",
                "newStock",
                "performedBy",
                "previousStock",
                "quantity",
                "reason",
                "type",
                "unit",
            ].sort()
        );
        assert.deepEqual(Object.keys(latest.ingredient).sort(), ["_id", "name"]);
        assert.deepEqual(Object.keys(latest.performedBy).sort(), ["_id", "name"]);
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 1.625);
        assert.equal(await StockMovement.countDocuments({}), 2);
    });

    test("history endpoints reject unauthenticated and invalid-token requests", async () => {
        const paths = [
            "/api/inventory/movements",
            `/api/ingredients/${new mongoose.Types.ObjectId()}/movements`,
        ];

        for (const path of paths) {
            const unauthenticated = await historyRequest({ path, token: null });
            const invalidToken = await request(app)
                .get(path)
                .set(auth("not-a-valid-token"));
            assert.equal(unauthenticated.status, 401);
            assert.equal(invalidToken.status, 401);
        }
    });

    test("authenticated users with a disallowed role receive 403 on both history endpoints", async () => {
        const restrictedUserId = new mongoose.Types.ObjectId();
        await User.collection.insertOne({
            _id: restrictedUserId,
            name: "Restricted Test User",
            email: "restricted-history@test.invalid",
            role: "manager",
            isActive: true,
            tokenVersion: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        const restrictedToken = jwt.sign(
            { id: restrictedUserId.toString(), tokenVersion: 0 },
            TEST_JWT_SECRET,
            { expiresIn: TEST_JWT_EXPIRES_IN }
        );
        const paths = [
            "/api/inventory/movements",
            `/api/ingredients/${new mongoose.Types.ObjectId()}/movements`,
        ];

        for (const path of paths) {
            const response = await historyRequest({
                path,
                token: restrictedToken,
            });
            assert.equal(response.status, 403, response.text);
        }
    });

    test("history endpoints validate pagination, filters, IDs, dates and query keys", async () => {
        const invalidRequests = [
            historyRequest({ query: { page: "0" } }),
            historyRequest({ query: { page: "1.5" } }),
            historyRequest({ query: { page: "9007199254740991" } }),
            historyRequest({ query: { page: "9007199254740992" } }),
            historyRequest({
                query: {
                    page: String(
                        Math.floor(Number.MAX_SAFE_INTEGER / 100) + 2
                    ),
                    limit: "100",
                },
            }),
            historyRequest({ query: { limit: "-1" } }),
            historyRequest({ query: { limit: "101" } }),
            historyRequest({ query: { type: "in" } }),
            historyRequest({ query: { ingredientId: "not-an-object-id" } }),
            historyRequest({ query: { performerId: "not-an-object-id" } }),
            historyRequest({ query: { from: "2026-02-30T00:00:00Z" } }),
            historyRequest({
                query: {
                    from: "2026-02-02T00:00:00Z",
                    to: "2026-02-01T00:00:00Z",
                },
            }),
            historyRequest({ query: { unknown: "value" } }),
            historyRequest({ query: { $where: "true" } }),
            request(app)
                .get("/api/inventory/movements?page=1&page=2")
                .set(auth(ownerToken)),
            request(app)
                .get("/api/ingredients/not-an-object-id/movements")
                .set(auth(ownerToken)),
            historyRequest({
                path: `/api/ingredients/${new mongoose.Types.ObjectId()}/movements`,
                query: { ingredientId: new mongoose.Types.ObjectId().toString() },
            }),
        ];

        for (const invalidRequest of invalidRequests) {
            const response = await invalidRequest;
            assert.equal(response.status, 400, response.text);
            assert.equal(response.body.success, false);
        }
    });

    test("history filters include the from boundary and exclude the to boundary", async () => {
        const firstIngredient = await createIngredient({ name: "History Flour" });
        const secondIngredient = await createIngredient({ name: "History Sugar" });
        const firstDate = new Date("2026-01-01T00:00:00.000Z");
        const fromDate = new Date("2026-01-02T00:00:00.000Z");
        const toDate = new Date("2026-01-03T00:00:00.000Z");
        const afterToDate = new Date("2026-01-04T00:00:00.000Z");

        const records = [
            await createHistoryMovement({
                ingredient: firstIngredient,
                type: "IN",
                createdAt: firstDate,
            }),
            await createHistoryMovement({
                ingredient: firstIngredient,
                type: "OUT",
                previousStock: 2,
                newStock: 1,
                performedBy: employeeId,
                createdAt: fromDate,
            }),
            await createHistoryMovement({
                ingredient: firstIngredient,
                type: "ADJUSTMENT",
                previousStock: 1,
                newStock: 2,
                adjustmentDirection: "INCREASE",
                createdAt: toDate,
            }),
            await createHistoryMovement({
                ingredient: secondIngredient,
                type: "IN",
                performedBy: employeeId,
                createdAt: afterToDate,
            }),
        ];

        const dateRange = await historyRequest({
            query: {
                from: fromDate.toISOString(),
                to: toDate.toISOString(),
            },
        });
        const byIngredient = await historyRequest({
            query: { ingredientId: firstIngredient._id.toString() },
        });
        const byPerformer = await historyRequest({
            query: { performerId: employeeId },
        });
        const byType = await historyRequest({
            query: { type: "ADJUSTMENT" },
        });
        const nestedFilter = await historyRequest({
            path: `/api/ingredients/${firstIngredient._id}/movements`,
            query: {
                type: "OUT",
                performerId: employeeId,
                from: fromDate.toISOString(),
                to: toDate.toISOString(),
            },
        });

        for (const response of [
            dateRange,
            byIngredient,
            byPerformer,
            byType,
            nestedFilter,
        ]) {
            assert.equal(response.status, 200, response.text);
        }
        assert.deepEqual(dateRange.body.data.map(({ _id }) => _id), [
            records[1]._id.toString(),
        ]);
        assert.deepEqual(
            new Set(byIngredient.body.data.map(({ _id }) => _id)),
            new Set(records.slice(0, 3).map(({ _id }) => _id.toString()))
        );
        assert.deepEqual(
            new Set(byPerformer.body.data.map(({ _id }) => _id)),
            new Set([records[1]._id.toString(), records[3]._id.toString()])
        );
        assert.deepEqual(byType.body.data.map(({ _id }) => _id), [
            records[2]._id.toString(),
        ]);
        assert.deepEqual(nestedFilter.body.data.map(({ _id }) => _id), [
            records[1]._id.toString(),
        ]);
    });

    test("history date filters honor equivalent ISO timestamps with different offsets", async () => {
        const ingredient = await createIngredient();
        const fromBoundary = new Date("2026-04-15T00:00:00.000Z");
        const toBoundary = new Date("2026-04-15T01:00:00.000Z");
        const included = await createHistoryMovement({
            ingredient,
            createdAt: fromBoundary,
        });
        await createHistoryMovement({
            ingredient,
            createdAt: toBoundary,
        });

        assert.equal(
            new Date("2026-04-14T19:00:00-05:00").getTime(),
            fromBoundary.getTime()
        );
        assert.equal(
            new Date("2026-04-15T02:00:00+01:00").getTime(),
            toBoundary.getTime()
        );

        const response = await historyRequest({
            query: {
                ingredientId: ingredient._id.toString(),
                from: "2026-04-14T19:00:00-05:00",
                to: "2026-04-15T02:00:00+01:00",
            },
        });

        assert.equal(response.status, 200, response.text);
        assert.deepEqual(response.body.data.map(({ _id }) => _id), [
            included._id.toString(),
        ]);
    });

    test("history date validation accepts leap day in ISO year 0000", async () => {
        const ingredient = await createIngredient();
        const leapDay = new Date("0000-02-29T00:00:00.000Z");
        const movement = await createHistoryMovement({
            ingredient,
            createdAt: leapDay,
        });

        const response = await historyRequest({
            query: {
                ingredientId: ingredient._id.toString(),
                from: "0000-02-29T00:00:00Z",
                to: "0000-03-01T00:00:00Z",
            },
        });

        assert.equal(response.status, 200, response.text);
        assert.deepEqual(response.body.data.map(({ _id }) => _id), [
            movement._id.toString(),
        ]);
    });

    test("history date validation follows Gregorian leap-year rules for years below 400", async () => {
        const cases = [
            {
                year: "0004",
                status: 200,
            },
            {
                year: "0099",
                status: 400,
            },
            {
                year: "0100",
                status: 400,
            },
            {
                year: "0400",
                status: 200,
            },
        ];

        for (const { year, status } of cases) {
            const response = await historyRequest({
                query: {
                    from: `${year}-02-29T00:00:00Z`,
                    to: `${year}-03-01T00:00:00Z`,
                },
            });
            assert.equal(response.status, status, `${year}: ${response.text}`);
        }
    });

    test("history pagination sorts newest first with an ID tie-breaker", async () => {
        const ingredient = await createIngredient();
        const baseDate = new Date("2026-02-01T00:00:00.000Z");
        const records = [
            await createHistoryMovement({ ingredient, createdAt: baseDate }),
            await createHistoryMovement({
                ingredient,
                createdAt: new Date("2026-02-02T00:00:00.000Z"),
            }),
            await createHistoryMovement({
                ingredient,
                createdAt: new Date("2026-02-02T00:00:00.000Z"),
            }),
            await createHistoryMovement({
                ingredient,
                createdAt: new Date("2026-02-03T00:00:00.000Z"),
            }),
        ];
        const expectedIds = records
            .slice()
            .sort((left, right) =>
                right.createdAt - left.createdAt ||
                right._id.toString().localeCompare(left._id.toString())
            )
            .map(({ _id }) => _id.toString());

        const firstPage = await historyRequest({
            path: `/api/ingredients/${ingredient._id}/movements`,
            query: { page: "1", limit: "2" },
        });
        const secondPage = await historyRequest({
            path: `/api/ingredients/${ingredient._id}/movements`,
            query: { page: "2", limit: "2" },
        });

        assert.equal(firstPage.status, 200, firstPage.text);
        assert.equal(secondPage.status, 200, secondPage.text);
        assert.deepEqual(
            firstPage.body.data.map(({ _id }) => _id),
            expectedIds.slice(0, 2)
        );
        assert.deepEqual(
            secondPage.body.data.map(({ _id }) => _id),
            expectedIds.slice(2)
        );
        assert.equal(firstPage.body.pagination.hasMore, true);
        assert.equal(firstPage.body.pagination.nextPage, 2);
        assert.equal(secondPage.body.pagination.hasMore, false);
        assert.equal(secondPage.body.pagination.nextPage, null);
    });

    test("inactive ingredient history remains visible and empty pages do not change stock", async () => {
        const ingredient = await createIngredient({
            name: "Inactive History Ingredient",
            currentStock: 5,
            isActive: false,
        });
        const movement = await createHistoryMovement({
            ingredient,
            previousStock: 4,
            newStock: 5,
        });
        const stockBefore = (await Ingredient.findById(ingredient._id)).currentStock;
        const historyBefore = await StockMovement.countDocuments({});

        const inactiveHistory = await historyRequest({
            path: `/api/ingredients/${ingredient._id}/movements`,
        });
        const emptyHistory = await historyRequest({
            query: { ingredientId: new mongoose.Types.ObjectId().toString() },
        });

        assert.equal(inactiveHistory.status, 200, inactiveHistory.text);
        assert.equal(inactiveHistory.body.data.length, 1);
        assert.equal(inactiveHistory.body.data[0]._id, movement._id.toString());
        assert.equal(inactiveHistory.body.data[0].ingredient.name, "Inactive History Ingredient");
        assert.equal(emptyHistory.status, 200, emptyHistory.text);
        assert.deepEqual(emptyHistory.body.data, []);
        assert.equal(emptyHistory.body.pagination.hasMore, false);
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, stockBefore);
        assert.equal(await StockMovement.countDocuments({}), historyBefore);
    });

    test("history safely returns IDs and null names for missing populated references", async () => {
        const ingredientId = new mongoose.Types.ObjectId();
        const performedById = new mongoose.Types.ObjectId();
        const movementId = new mongoose.Types.ObjectId();
        const createdAt = new Date("2026-03-01T00:00:00.000Z");

        await StockMovement.collection.insertOne({
            _id: movementId,
            ingredient: ingredientId,
            type: "IN",
            quantity: 1,
            unit: "g",
            previousStock: 0,
            newStock: 1,
            reason: "Orphaned reference test",
            performedBy: performedById,
            idempotencyKey: `orphan-${movementId}`,
            requestHash: "orphan-reference-hash",
            createdAt,
            updatedAt: createdAt,
        });

        const response = await historyRequest({
            query: { ingredientId: ingredientId.toString() },
        });

        assert.equal(response.status, 200, response.text);
        assert.deepEqual(response.body.data[0].ingredient, {
            _id: ingredientId.toString(),
            name: null,
        });
        assert.deepEqual(response.body.data[0].performedBy, {
            _id: performedById.toString(),
            name: null,
        });
    });
});
