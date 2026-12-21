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

import Ingredient from "../src/models/Ingredient.js";
import Order from "../src/models/Orders.js";
import ProductionConsumption from "../src/models/ProductionConsumption.js";
import StockMovement from "../src/models/StockMovement.js";
import User from "../src/models/User.js";
import {
    ProductionConsumptionError,
    recordProductionConsumption,
} from "../src/services/productionConsumptionService.js";
import {
    acquireOrderCoordinationWrite,
} from "../src/services/orderCoordinationService.js";

let memoryReplicaSet;
let orderId;
let performerId;
let otherPerformerId;

const createPerformer = async (suffix) => User.create({
    name: `Production Performer ${suffix}`,
    email: `production-performer-${suffix}@test.invalid`,
    password: "Production-test-password-123",
    phone: `555555${String(suffix).padStart(4, "0")}`,
    role: "employee",
});

const createOrder = async () => Order.create({
    customer: new mongoose.Types.ObjectId(),
    occasion: "Production test",
    deliveryDate: new Date("2030-01-01T00:00:00.000Z"),
    deliveryTime: "12:00 PM",
    orderType: "Pickup",
    items: [
        {
            category: "Cake",
            name: "Test cake",
            quantity: 1,
            unit: "cake",
            unitPrice: 1,
        },
    ],
    payment: {
        totalAmount: 1,
        remainingAmount: 1,
    },
});

const createIngredient = ({
    name = `Production ingredient ${new mongoose.Types.ObjectId()}`,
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

const record = (overrides = {}) =>
    recordProductionConsumption({
        orderId,
        performedBy: performerId,
        reason: "Production batch",
        items: [],
        idempotencyKey: `production-key-${new mongoose.Types.ObjectId()}`,
        ...overrides,
    });

const assertProductionError = async (promise, code, statusCode) => {
    await assert.rejects(
        promise,
        (error) =>
            error instanceof ProductionConsumptionError &&
            error.code === code &&
            error.statusCode === statusCode
    );
};

describe("Production consumption service", () => {
    before(async () => {
        if (mongoose.connection.readyState !== 0) {
            throw new Error("Tests require a fresh Mongoose connection.");
        }

        memoryReplicaSet = await MongoMemoryReplSet.create({
            replSet: { count: 1 },
        });

        const testUri = memoryReplicaSet.getUri(
            "bakers_at_home_production_consumption_test"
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
                "bakers_at_home_production_consumption_test"
        ) {
            throw new Error(
                "Mongoose did not connect to the isolated test database."
            );
        }

        await Promise.all([
            Ingredient.init(),
            Order.init(),
            ProductionConsumption.init(),
            StockMovement.init(),
            User.init(),
        ]);
    });

    beforeEach(async () => {
        await Promise.all([
            Ingredient.deleteMany({}),
            Order.deleteMany({}),
            ProductionConsumption.deleteMany({}),
            StockMovement.deleteMany({}),
            User.deleteMany({}),
        ]);

        const [performer, otherPerformer, order] = await Promise.all([
            createPerformer("0001"),
            createPerformer("0002"),
            createOrder(),
        ]);

        performerId = performer._id.toString();
        otherPerformerId = otherPerformer._id.toString();
        orderId = order._id.toString();
    });

    afterEach(async () => {
        if (mongoose.connection.readyState === 1) {
            await Promise.all([
                Ingredient.deleteMany({}),
                Order.deleteMany({}),
                ProductionConsumption.deleteMany({}),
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

    test("order coordination write requires an active transaction and returns only its version", async () => {
        const orderBefore = await Order.findById(orderId).lean();
        const inactiveSession = await mongoose.startSession();

        try {
            await assert.rejects(
                acquireOrderCoordinationWrite(orderId, inactiveSession),
                TypeError
            );
        } finally {
            await inactiveSession.endSession();
        }

        const session = await mongoose.startSession();
        try {
            session.startTransaction({
                readConcern: { level: "snapshot" },
                writeConcern: { w: "majority" },
                readPreference: "primary",
            });

            const coordinatedOrder = await acquireOrderCoordinationWrite(
                orderId,
                session
            );

            assert.deepEqual(
                Object.keys(coordinatedOrder).sort(),
                ["__v", "_id"]
            );
            assert.equal(coordinatedOrder._id.toString(), orderId);
            assert.equal(coordinatedOrder.__v, orderBefore.__v + 1);

            await session.abortTransaction();
        } finally {
            if (session.inTransaction()) {
                await session.abortTransaction();
            }
            await session.endSession();
        }

        const orderAfterAbort = await Order.findById(orderId).lean();
        assert.equal(orderAfterAbort.__v, orderBefore.__v);

        const missingOrderSession = await mongoose.startSession();
        try {
            missingOrderSession.startTransaction();
            const missingOrder = await acquireOrderCoordinationWrite(
                new mongoose.Types.ObjectId().toString(),
                missingOrderSession
            );
            assert.equal(missingOrder, null);
            await missingOrderSession.abortTransaction();
        } finally {
            if (missingOrderSession.inTransaction()) {
                await missingOrderSession.abortTransaction();
            }
            await missingOrderSession.endSession();
        }
    });

    test("consumes multiple ingredient units and links all movements", async () => {
        const [flour, milk, eggs] = await Promise.all([
            createIngredient({ name: "Production flour", currentStock: 5 }),
            createIngredient({ name: "Production milk", unit: "ml", currentStock: 10 }),
            createIngredient({ name: "Production eggs", unit: "pcs", currentStock: 6 }),
        ]);
        const orderVersionBefore = (await Order.findById(orderId).lean()).__v;
        const idempotencyKey = "multi-item-production-key";

        const result = await record({
            idempotencyKey,
            items: [
                { ingredientId: eggs._id.toString(), quantity: "2" },
                { ingredientId: milk._id.toString(), quantity: "2.5" },
                { ingredientId: flour._id.toString(), quantity: "1.125" },
            ],
        });

        assert.equal(result.movements.length, 3);
        assert.equal(result.consumption.movements.length, 3);
        assert.equal(result.consumption.order._id.toString(), orderId);
        assert.equal(result.consumption.performedBy.name, "Production Performer 0001");
        assert.equal(result.consumption.reason, "Production batch");

        const expected = new Map([
            [flour._id.toString(), ["1.125", "5", "3.875", "g"]],
            [milk._id.toString(), ["2.5", "10", "7.5", "ml"]],
            [eggs._id.toString(), ["2", "6", "4", "pcs"]],
        ]);

        for (const movement of result.movements) {
            const ingredientId = movement.ingredient._id.toString();
            const [quantity, previousStock, newStock, unit] =
                expected.get(ingredientId);

            assert.equal(movement.type, "OUT");
            assert.equal(movement.quantity, quantity);
            assert.equal(movement.previousStock, previousStock);
            assert.equal(movement.newStock, newStock);
            assert.equal(movement.unit, unit);
            assert.equal(movement.reason, "Production batch");
            assert.equal(movement.performedBy._id.toString(), performerId);
            assert.ok(movement.createdAt instanceof Date);
            assert.equal(
                movement.productionConsumption.toString(),
                result.consumption._id.toString()
            );
        }

        assert.equal((await Ingredient.findById(flour._id)).currentStock, 3.875);
        assert.equal((await Ingredient.findById(milk._id)).currentStock, 7.5);
        assert.equal((await Ingredient.findById(eggs._id)).currentStock, 4);
        assert.equal(
            (await Order.findById(orderId).lean()).__v,
            orderVersionBefore + 1
        );

        const storedConsumption = await ProductionConsumption.findById(
            result.consumption._id
        ).lean();
        assert.deepEqual(
            storedConsumption.movements.map(String).sort(),
            result.movements.map(({ _id }) => _id.toString()).sort()
        );
        assert.equal(
            new Set(
                (await StockMovement.find({}).distinct("idempotencyKey"))
            ).size,
            3
        );
        assert.ok(
            (await StockMovement.find({}).distinct("idempotencyKey"))
                .every((key) => key !== idempotencyKey)
        );
    });

    test("insufficient stock rolls back every ingredient update and movement", async () => {
        const orderVersionBefore = (await Order.findById(orderId).lean()).__v;
        const ingredients = await Promise.all([
            createIngredient({ name: "Rollback ingredient A", currentStock: 5 }),
            createIngredient({ name: "Rollback ingredient B", currentStock: 5 }),
        ]);
        ingredients.sort((left, right) =>
            left._id.toString().localeCompare(right._id.toString())
        );
        await Ingredient.updateOne(
            { _id: ingredients[1]._id },
            { $set: { currentStock: 0.5 } }
        );

        await assertProductionError(
            record({
                items: ingredients.map(({ _id }) => ({
                    ingredientId: _id.toString(),
                    quantity: "1",
                })),
            }),
            "INSUFFICIENT_STOCK",
            409
        );

        assert.equal(
            (await Ingredient.findById(ingredients[0]._id)).currentStock,
            5
        );
        assert.equal(
            (await Ingredient.findById(ingredients[1]._id)).currentStock,
            0.5
        );
        assert.equal(await StockMovement.countDocuments({}), 0);
        assert.equal(await ProductionConsumption.countDocuments({}), 0);
        assert.equal(
            (await Order.findById(orderId).lean()).__v,
            orderVersionBefore
        );
    });

    test("same-key normalized replay returns the original result without another deduction", async () => {
        const [ingredient, unavailableIngredient] = await Promise.all([
            createIngredient({
                name: "Replay ingredient",
                currentStock: 5,
            }),
            createIngredient({
                name: "Unavailable replay ingredient",
                unit: "ml",
                currentStock: 8,
            }),
        ]);
        const idempotencyKey = "production-replay-key";
        const orderVersionBefore = (await Order.findById(orderId).lean()).__v;
        const items = [
            { ingredientId: ingredient._id.toString(), quantity: "1.250" },
            { ingredientId: unavailableIngredient._id.toString(), quantity: "2" },
        ];
        const first = await record({
            idempotencyKey,
            reason: "  Batch usage  ",
            items,
        });
        const versionAfterFirst = (await Order.findById(orderId).lean()).__v;

        await Ingredient.updateOne(
            { _id: ingredient._id },
            { $set: { currentStock: 0, isActive: false } }
        );
        await Ingredient.deleteOne({ _id: unavailableIngredient._id });

        const replay = await record({
            idempotencyKey,
            reason: "Batch usage",
            items: [
                { ingredientId: ingredient._id.toString(), quantity: "1.25" },
                { ingredientId: unavailableIngredient._id.toString(), quantity: "2.000" },
            ],
        });

        assert.equal(replay.consumption._id.toString(), first.consumption._id.toString());
        assert.deepEqual(
            replay.movements.map(({ _id }) => _id.toString()),
            first.movements.map(({ _id }) => _id.toString())
        );
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 0);
        assert.equal(await Ingredient.findById(unavailableIngredient._id), null);
        assert.equal(await ProductionConsumption.countDocuments({}), 1);
        assert.equal(await StockMovement.countDocuments({}), 2);
        assert.equal(versionAfterFirst, orderVersionBefore + 1);
        assert.equal(
            (await Order.findById(orderId).lean()).__v,
            versionAfterFirst
        );
    });

    test("same key with changed payload or performer conflicts without ingredient reads", async () => {
        const ingredient = await createIngredient({
            name: "Conflict ingredient",
            currentStock: 5,
        });
        const orderVersionBefore = (await Order.findById(orderId).lean()).__v;
        const idempotencyKey = "production-conflict-key";
        const original = {
            idempotencyKey,
            items: [
                { ingredientId: ingredient._id.toString(), quantity: "1" },
            ],
        };
        await record(original);
        const versionAfterFirst = (await Order.findById(orderId).lean()).__v;
        await Ingredient.deleteOne({ _id: ingredient._id });

        await assertProductionError(
            record({
                ...original,
                items: [
                    { ingredientId: ingredient._id.toString(), quantity: "2" },
                ],
            }),
            "IDEMPOTENCY_KEY_REUSED",
            409
        );
        await assertProductionError(
            record({
                ...original,
                orderId: new mongoose.Types.ObjectId().toString(),
            }),
            "IDEMPOTENCY_KEY_REUSED",
            409
        );
        await assertProductionError(
            record({
                ...original,
                reason: "Different reason",
            }),
            "IDEMPOTENCY_KEY_REUSED",
            409
        );
        await assertProductionError(
            record({
                ...original,
                items: [
                    {
                        ingredientId: new mongoose.Types.ObjectId().toString(),
                        quantity: "1",
                    },
                ],
            }),
            "IDEMPOTENCY_KEY_REUSED",
            409
        );
        await assertProductionError(
            record({
                ...original,
                performedBy: otherPerformerId,
            }),
            "IDEMPOTENCY_KEY_REUSED",
            409
        );

        assert.equal(await ProductionConsumption.countDocuments({}), 1);
        assert.equal(await StockMovement.countDocuments({}), 1);
        assert.equal(versionAfterFirst, orderVersionBefore + 1);
        assert.equal(
            (await Order.findById(orderId).lean()).__v,
            versionAfterFirst
        );
    });

    test("concurrent same-key submissions commit one consumption", async () => {
        const ingredient = await createIngredient({
            name: "Concurrent replay ingredient",
            currentStock: 5,
        });
        const orderVersionBefore = (await Order.findById(orderId).lean()).__v;
        const input = {
            idempotencyKey: "concurrent-production-key",
            items: [
                { ingredientId: ingredient._id.toString(), quantity: "2" },
            ],
        };

        const [first, second] = await Promise.all([
            recordProductionConsumption({
                ...input,
                orderId,
                performedBy: performerId,
                reason: "Concurrent batch",
            }),
            recordProductionConsumption({
                ...input,
                orderId,
                performedBy: performerId,
                reason: "Concurrent batch",
            }),
        ]);

        assert.equal(first.consumption._id.toString(), second.consumption._id.toString());
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 3);
        assert.equal(await ProductionConsumption.countDocuments({}), 1);
        assert.equal(await StockMovement.countDocuments({}), 1);
        assert.equal(
            (await Order.findById(orderId).lean()).__v,
            orderVersionBefore + 1
        );
    });

    test("unknown commit outcome skips abort and same-key retry does not deduct twice", async () => {
        const ingredient = await createIngredient({
            name: "Unknown commit ingredient",
            currentStock: 5,
        });
        const originalStartSession = mongoose.startSession;
        let commitAttempts = 0;
        let abortAttempts = 0;
        let unknownOutcome;

        mongoose.startSession = async function (...args) {
            const session = await originalStartSession.apply(this, args);
            const originalCommit = session.commitTransaction.bind(session);
            const originalAbort = session.abortTransaction.bind(session);

            session.commitTransaction = async (...commitArgs) => {
                commitAttempts += 1;
                if (commitAttempts === 1) {
                    await originalCommit(...commitArgs);
                }

                const error = new Error("Injected unknown commit result.");
                error.hasErrorLabel = (label) =>
                    label === "UnknownTransactionCommitResult";
                throw error;
            };
            session.abortTransaction = async (...abortArgs) => {
                abortAttempts += 1;
                return originalAbort(...abortArgs);
            };

            return session;
        };

        const input = {
            idempotencyKey: "unknown-production-commit-key",
            items: [
                { ingredientId: ingredient._id.toString(), quantity: "2" },
            ],
        };

        try {
            await assert.rejects(
                record(input),
                (error) => {
                    unknownOutcome = error;
                    return (
                        error instanceof ProductionConsumptionError &&
                        error.code === "UNKNOWN_TRANSACTION_OUTCOME" &&
                        error.statusCode === 503
                    );
                }
            );
        } finally {
            mongoose.startSession = originalStartSession;
        }

        assert.equal(commitAttempts, 3);
        assert.equal(abortAttempts, 0);
        assert.match(unknownOutcome.message, /SAME Idempotency-Key/);
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 3);
        assert.equal(await ProductionConsumption.countDocuments({}), 1);
        assert.equal(await StockMovement.countDocuments({}), 1);

        const replay = await record(input);
        assert.equal(await Ingredient.findById(ingredient._id).then(({ currentStock }) => currentStock), 3);
        assert.equal(await ProductionConsumption.countDocuments({}), 1);
        assert.equal(await StockMovement.countDocuments({}), 1);
        assert.ok(replay.consumption._id);
    });

    test("committed result-fetch failure returns same-key guidance and replay does not deduct twice", async () => {
        const ingredient = await createIngredient({
            name: "Post-commit result ingredient",
            currentStock: 5,
        });
        const originalStartSession = mongoose.startSession;
        const originalFindById = ProductionConsumption.findById;
        let abortAttempts = 0;
        let failNextResultFetch = true;

        mongoose.startSession = async function (...args) {
            const session = await originalStartSession.apply(this, args);
            const originalAbort = session.abortTransaction.bind(session);

            session.abortTransaction = async (...abortArgs) => {
                abortAttempts += 1;
                return originalAbort(...abortArgs);
            };

            return session;
        };
        ProductionConsumption.findById = function (...args) {
            const query = originalFindById.apply(this, args);
            if (!failNextResultFetch) return query;

            failNextResultFetch = false;
            query.exec = async () => {
                throw new Error("Injected post-commit result-fetch failure.");
            };
            return query;
        };

        const input = {
            idempotencyKey: "post-commit-result-fetch-key",
            items: [
                { ingredientId: ingredient._id.toString(), quantity: "2" },
            ],
        };

        try {
            await assert.rejects(
                record(input),
                (error) =>
                    error instanceof ProductionConsumptionError &&
                    error.code === "COMMITTED_RESULT_UNAVAILABLE" &&
                    error.statusCode === 503 &&
                    /committed/i.test(error.message) &&
                    /SAME Idempotency-Key/.test(error.message)
            );
        } finally {
            mongoose.startSession = originalStartSession;
            ProductionConsumption.findById = originalFindById;
        }

        assert.equal(abortAttempts, 0);
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 3);
        assert.equal(await ProductionConsumption.countDocuments({}), 1);
        assert.equal(await StockMovement.countDocuments({}), 1);

        const committedConsumption = await ProductionConsumption.findOne({
            idempotencyKey: input.idempotencyKey,
        }).lean();
        const replay = await record(input);

        assert.equal(
            replay.consumption._id,
            committedConsumption._id.toString()
        );
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 3);
        assert.equal(await ProductionConsumption.countDocuments({}), 1);
        assert.equal(await StockMovement.countDocuments({}), 1);
    });

    test("duplicate ingredient IDs are rejected", async () => {
        const ingredient = await createIngredient({
            name: "Duplicate ingredient",
            currentStock: 5,
        });
        const ingredientId = ingredient._id.toString();

        await assertProductionError(
            record({
                items: [
                    { ingredientId, quantity: "1" },
                    { ingredientId, quantity: "2" },
                ],
            }),
            "DUPLICATE_INGREDIENT",
            400
        );

        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 5);
        assert.equal(await ProductionConsumption.countDocuments({}), 0);
        assert.equal(await StockMovement.countDocuments({}), 0);
    });

    test("quantities follow the ingredient unit precision rules", async () => {
        const [grams, pieces] = await Promise.all([
            createIngredient({
                name: "Precision grams",
                currentStock: 5,
            }),
            createIngredient({
                name: "Precision pieces",
                unit: "pcs",
                currentStock: 5,
            }),
        ]);

        await assertProductionError(
            record({
                items: [
                    { ingredientId: grams._id.toString(), quantity: "1.0001" },
                ],
            }),
            "INVALID_QUANTITY",
            400
        );
        await assertProductionError(
            record({
                items: [
                    { ingredientId: pieces._id.toString(), quantity: "1.5" },
                ],
            }),
            "INVALID_QUANTITY",
            400
        );

        assert.equal((await Ingredient.findById(grams._id)).currentStock, 5);
        assert.equal((await Ingredient.findById(pieces._id)).currentStock, 5);
        assert.equal(await ProductionConsumption.countDocuments({}), 0);
        assert.equal(await StockMovement.countDocuments({}), 0);
    });

    test("missing orders or ingredients and inactive ingredients are rejected", async () => {
        const orderVersionBefore = (await Order.findById(orderId).lean()).__v;
        const activeIngredient = await createIngredient({
            name: "Missing order ingredient",
            currentStock: 5,
        });
        await assertProductionError(
            record({
                orderId: new mongoose.Types.ObjectId().toString(),
                items: [
                    {
                        ingredientId: activeIngredient._id.toString(),
                        quantity: "1",
                    },
                ],
            }),
            "ORDER_NOT_FOUND",
            404
        );

        const missingIngredientId = new mongoose.Types.ObjectId().toString();
        await assertProductionError(
            record({
                items: [
                    { ingredientId: missingIngredientId, quantity: "1" },
                ],
            }),
            "INGREDIENT_NOT_FOUND",
            404
        );

        const inactiveIngredient = await createIngredient({
            name: "Inactive production ingredient",
            currentStock: 5,
            isActive: false,
        });
        await assertProductionError(
            record({
                items: [
                    {
                        ingredientId: inactiveIngredient._id.toString(),
                        quantity: "1",
                    },
                ],
            }),
            "INGREDIENT_INACTIVE",
            409
        );

        assert.equal(await ProductionConsumption.countDocuments({}), 0);
        assert.equal(await StockMovement.countDocuments({}), 0);
        assert.equal(
            (await Order.findById(orderId).lean()).__v,
            orderVersionBefore
        );
    });

    test("concurrent stock changes cannot overspend an ingredient", async () => {
        const ingredient = await createIngredient({
            name: "Concurrent stock ingredient",
            currentStock: 5,
        });
        const makeRequest = (idempotencyKey) =>
            recordProductionConsumption({
                orderId,
                performedBy: performerId,
                reason: "Concurrent consumption",
                idempotencyKey,
                items: [
                    { ingredientId: ingredient._id.toString(), quantity: "4" },
                ],
            });

        const outcomes = await Promise.allSettled([
            makeRequest("concurrent-stock-a"),
            makeRequest("concurrent-stock-b"),
        ]);
        const successes = outcomes.filter(
            (outcome) => outcome.status === "fulfilled"
        );
        const failures = outcomes.filter(
            (outcome) => outcome.status === "rejected"
        );

        assert.equal(successes.length, 1);
        assert.equal(failures.length, 1);
        assert.ok(
            [
                "INSUFFICIENT_STOCK",
                "CONCURRENT_STOCK_CHANGE",
                "TRANSACTION_RETRIES_EXHAUSTED",
            ].includes(failures[0].reason.code)
        );
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 1);
        assert.equal(await ProductionConsumption.countDocuments({}), 1);
        assert.equal(await StockMovement.countDocuments({}), 1);
    });

    test("transaction unavailability is explicit and leaves no partial writes", async () => {
        const ingredient = await createIngredient({
            name: "Unavailable transaction ingredient",
            currentStock: 5,
        });
        const originalStartSession = mongoose.startSession;

        mongoose.startSession = async function (...args) {
            const session = await originalStartSession.apply(this, args);
            session.startTransaction = () => {
                const error = new Error(
                    "Transaction numbers are only allowed on a replica set member or mongos."
                );
                error.code = 20;
                error.codeName = "IllegalOperation";
                throw error;
            };
            return session;
        };

        try {
            await assertProductionError(
                record({
                    idempotencyKey: "transaction-unavailable-key",
                    items: [
                        {
                            ingredientId: ingredient._id.toString(),
                            quantity: "1",
                        },
                    ],
                }),
                "TRANSACTION_UNAVAILABLE",
                503
            );
        } finally {
            mongoose.startSession = originalStartSession;
        }

        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 5);
        assert.equal(await ProductionConsumption.countDocuments({}), 0);
        assert.equal(await StockMovement.countDocuments({}), 0);
    });

    test("client cannot provide movement, balance, unit, or hash fields", async () => {
        const ingredient = await createIngredient({
            name: "Strict payload ingredient",
            currentStock: 5,
        });
        const ingredientId = ingredient._id.toString();

        await assertProductionError(
            record({
                items: [
                    {
                        ingredientId,
                        quantity: "1",
                        unit: "g",
                    },
                ],
            }),
            "UNEXPECTED_ITEM_FIELD",
            400
        );
        await assertProductionError(
            record({
                items: [{ ingredientId, quantity: "1" }],
                requestHash: "client-supplied",
            }),
            "UNEXPECTED_FIELD",
            400
        );

        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 5);
        assert.equal(await ProductionConsumption.countDocuments({}), 0);
        assert.equal(await StockMovement.countDocuments({}), 0);
    });
});
