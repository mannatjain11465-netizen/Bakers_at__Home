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
import Order from "../src/models/Orders.js";
import ProductionConsumption from "../src/models/ProductionConsumption.js";
import StockMovement from "../src/models/StockMovement.js";
import User from "../src/models/User.js";

const TEST_JWT_SECRET = "production-consumption-api-test-secret";
const TEST_JWT_EXPIRES_IN = "1h";

process.env.JWT_SECRET = TEST_JWT_SECRET;
process.env.JWT_EXPIRES_IN = TEST_JWT_EXPIRES_IN;

const ownerCredentials = {
    email: "production-owner@test.invalid",
    password: "Production-owner-password-123",
};

const employeeCredentials = {
    email: "production-employee@test.invalid",
    password: "Production-employee-password-123",
};

let memoryReplicaSet;
let ownerToken;
let employeeToken;
let ownerId;
let employeeId;

const auth = (token) => ({ Authorization: `Bearer ${token}` });

const createOrder = () => Order.create({
    customer: new mongoose.Types.ObjectId(),
    occasion: "Production API test",
    deliveryDate: new Date("2030-01-01T00:00:00.000Z"),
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
        totalAmount: 10,
        remainingAmount: 10,
    },
});

const orderPayload = () => ({
    customer: new mongoose.Types.ObjectId().toString(),
    occasion: "Production API test",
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
        totalAmount: 10,
        remainingAmount: 10,
    },
});

const createIngredient = ({
    name = `Production API ingredient ${new mongoose.Types.ObjectId()}`,
    unit = "g",
    currentStock = 10,
} = {}) => Ingredient.create({
    name,
    category: "Baking",
    unit,
    currentStock,
    minimumStock: 0,
    costPerUnit: "0.045",
});

const consumptionBody = (ingredientId, quantity = "1") => ({
    reason: "Production batch",
    items: [{ ingredientId: ingredientId.toString(), quantity }],
});

const postConsumption = ({
    orderId,
    token = ownerToken,
    idempotencyKey,
    body,
} = {}) => {
    let builder = request(app)
        .post(`/api/orders/${orderId}/production/consumptions`);
    if (token) builder = builder.set(auth(token));
    if (idempotencyKey !== undefined) {
        builder = builder.set("Idempotency-Key", idempotencyKey);
    }
    return builder.send(body);
};

const getConsumptions = ({ orderId, token = ownerToken } = {}) => {
    let builder = request(app).get(
        `/api/orders/${orderId}/production/consumptions`
    );
    if (token) builder = builder.set(auth(token));
    return builder;
};

const clearCollections = async () => Promise.all([
    Ingredient.deleteMany({}),
    Order.deleteMany({}),
    ProductionConsumption.deleteMany({}),
    StockMovement.deleteMany({}),
    User.deleteMany({}),
]);

describe("Production consumption API", () => {
    before(async () => {
        if (mongoose.connection.readyState !== 0) {
            throw new Error("Tests require a fresh Mongoose connection.");
        }

        memoryReplicaSet = await MongoMemoryReplSet.create({
            replSet: { count: 1 },
        });

        const testUri = memoryReplicaSet.getUri(
            "bakers_at_home_production_api_test"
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
                "bakers_at_home_production_api_test"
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
        await clearCollections();

        const [owner, employee] = await Promise.all([
            User.create({
                name: "Production API Owner",
                ...ownerCredentials,
                phone: "5555551001",
                role: "owner",
            }),
            User.create({
                name: "Production API Employee",
                ...employeeCredentials,
                phone: "5555551002",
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

    test("owner and employee can record consumption using their authenticated identity", async () => {
        for (const [index, token] of [ownerToken, employeeToken].entries()) {
            const order = await createOrder();
            const ingredient = await createIngredient({
                name: `Role ingredient ${index}`,
            });
            const response = await postConsumption({
                orderId: order._id,
                token,
                idempotencyKey: `role-consumption-${index}`,
                body: consumptionBody(ingredient._id),
            });
            const expectedPerformerId = index === 0 ? ownerId : employeeId;

            assert.equal(response.status, 201, response.text);
            assert.equal(response.body.success, true);
            assert.equal(
                response.body.data.consumption.performedBy._id,
                expectedPerformerId
            );
            assert.equal(response.body.data.movements[0].performedBy._id, expectedPerformerId);
            const history = await getConsumptions({
                orderId: order._id,
                token,
            });
            assert.equal(history.status, 200, history.text);
            assert.equal(
                (await Ingredient.findById(ingredient._id)).currentStock,
                9
            );
        }
    });

    test("production consumption requires authentication and an idempotency key", async () => {
        const order = await createOrder();
        const ingredient = await createIngredient();
        const body = consumptionBody(ingredient._id);

        const unauthenticated = await postConsumption({
            orderId: order._id,
            token: null,
            idempotencyKey: "unauthenticated-consumption",
            body,
        });
        const unauthenticatedHistory = await getConsumptions({
            orderId: order._id,
            token: null,
        });
        const missingKey = await postConsumption({
            orderId: order._id,
            body,
        });

        assert.equal(unauthenticated.status, 401);
        assert.equal(unauthenticatedHistory.status, 401);
        assert.equal(missingKey.status, 400);
        assert.equal(missingKey.body.code, "IDEMPOTENCY_KEY_REQUIRED");
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 10);
        assert.equal(await ProductionConsumption.countDocuments({}), 0);
    });

    test("consumption endpoints reject authenticated users with a disallowed role", async () => {
        const order = await createOrder();
        const ingredient = await createIngredient();
        const forbiddenUserId = new mongoose.Types.ObjectId();
        await User.collection.insertOne({
            _id: forbiddenUserId,
            name: "Disallowed API Role",
            email: "disallowed-role@test.invalid",
            password: "unused-test-password",
            phone: "5555551003",
            role: "admin",
            isActive: true,
            tokenVersion: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        const forbiddenToken = jwt.sign(
            { id: forbiddenUserId.toString(), tokenVersion: 0 },
            TEST_JWT_SECRET
        );
        const body = consumptionBody(ingredient._id);

        const forbiddenPost = await postConsumption({
            orderId: order._id,
            token: forbiddenToken,
            idempotencyKey: "forbidden-role-consumption",
            body,
        });
        const forbiddenGet = await getConsumptions({
            orderId: order._id,
            token: forbiddenToken,
        });

        assert.equal(forbiddenPost.status, 403);
        assert.equal(forbiddenGet.status, 403);
        assert.equal(await ProductionConsumption.countDocuments({}), 0);
    });

    test("rejects client-supplied consumption metadata and item fields", async () => {
        const order = await createOrder();
        const ingredient = await createIngredient();
        const fields = [
            "performedBy",
            "unit",
            "stockBalance",
            "movementIds",
            "requestHash",
            "idempotencyKey",
        ];

        for (const [index, field] of fields.entries()) {
            const response = await postConsumption({
                orderId: order._id,
                idempotencyKey: `body-field-${index}`,
                body: {
                    ...consumptionBody(ingredient._id),
                    [field]: "client-value",
                },
            });
            assert.equal(response.status, 400, `${field}: ${response.text}`);
        }

        const itemFieldResponse = await postConsumption({
            orderId: order._id,
            idempotencyKey: "body-item-field",
            body: {
                reason: "Production batch",
                items: [
                    {
                        ingredientId: ingredient._id.toString(),
                        quantity: "1",
                        unit: "g",
                    },
                ],
            },
        });

        assert.equal(itemFieldResponse.status, 400, itemFieldResponse.text);
        assert.equal(itemFieldResponse.body.code, "UNEXPECTED_ITEM_FIELD");
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 10);
        assert.equal(await ProductionConsumption.countDocuments({}), 0);
    });

    test("validates order IDs and distinguishes missing orders", async () => {
        const ingredient = await createIngredient();
        const invalidPost = await postConsumption({
            orderId: "not-an-object-id",
            idempotencyKey: "invalid-order-id",
            body: {
                ...consumptionBody(ingredient._id),
                performedBy: ownerId,
            },
        });
        const invalidGet = await getConsumptions({
            orderId: "not-an-object-id",
        });
        const missingOrderId = new mongoose.Types.ObjectId();
        const missingGet = await getConsumptions({
            orderId: missingOrderId,
        });
        const missingPost = await postConsumption({
            orderId: missingOrderId,
            idempotencyKey: "missing-order",
            body: consumptionBody(ingredient._id),
        });

        assert.equal(invalidPost.status, 400);
        assert.equal(invalidPost.body.code, "INVALID_ORDER_ID");
        assert.equal(await ProductionConsumption.countDocuments({}), 0);
        assert.equal(await StockMovement.countDocuments({}), 0);
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 10);
        assert.equal(invalidGet.status, 400);
        assert.equal(invalidGet.body.code, "INVALID_ORDER_ID");
        assert.equal(missingGet.status, 404);
        assert.equal(missingGet.body.code, "ORDER_NOT_FOUND");
        assert.equal(missingPost.status, 404);
        assert.equal(missingPost.body.code, "ORDER_NOT_FOUND");
        assert.equal(await ProductionConsumption.countDocuments({}), 0);
    });

    test("same-key replay returns the original result and changed payload conflicts", async () => {
        const order = await createOrder();
        const ingredient = await createIngredient();
        const idempotencyKey = "api-replay-key";
        const body = consumptionBody(ingredient._id, "1.25");

        const first = await postConsumption({
            orderId: order._id,
            idempotencyKey,
            body,
        });
        const replay = await postConsumption({
            orderId: order._id,
            idempotencyKey,
            body,
        });
        const conflict = await postConsumption({
            orderId: order._id,
            idempotencyKey,
            body: consumptionBody(ingredient._id, "2"),
        });

        assert.equal(first.status, 201, first.text);
        assert.equal(replay.status, 201, replay.text);
        assert.equal(
            replay.body.data.consumption._id,
            first.body.data.consumption._id
        );
        assert.equal(conflict.status, 409);
        assert.equal(conflict.body.code, "IDEMPOTENCY_KEY_REUSED");
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 8.75);
        assert.equal(await ProductionConsumption.countDocuments({}), 1);
        assert.equal(await StockMovement.countDocuments({}), 1);
    });

    test("history is newest-first with populated names and no private fields", async () => {
        const order = await createOrder();
        const ingredient = await createIngredient({ name: "History flour" });
        const first = await postConsumption({
            orderId: order._id,
            idempotencyKey: "history-first",
            body: consumptionBody(ingredient._id),
        });
        const second = await postConsumption({
            orderId: order._id,
            idempotencyKey: "history-second",
            body: consumptionBody(ingredient._id),
        });
        const tiedTimestamp = new Date("2024-01-01T00:00:00.000Z");

        await Promise.all([
            ProductionConsumption.collection.updateOne(
                { _id: new mongoose.Types.ObjectId(first.body.data.consumption._id) },
                { $set: { createdAt: tiedTimestamp } }
            ),
            ProductionConsumption.collection.updateOne(
                { _id: new mongoose.Types.ObjectId(second.body.data.consumption._id) },
                { $set: { createdAt: tiedTimestamp } }
            ),
        ]);

        const response = await getConsumptions({ orderId: order._id });

        assert.equal(response.status, 200, response.text);
        assert.equal(response.body.success, true);
        assert.deepEqual(
            response.body.data.map(({ _id }) => _id),
            [
                second.body.data.consumption._id,
                first.body.data.consumption._id,
            ]
        );
        assert.equal(response.body.data[0].performedBy.name, "Production API Owner");
        assert.equal(
            response.body.data[0].movements[0].ingredient.name,
            "History flour"
        );
        assert.equal(response.body.data[0].movements[0].quantity, "1");
        assert.doesNotMatch(
            JSON.stringify(response.body.data),
            /requestHash|idempotencyKey/
        );
    });

    test("history returns an empty array and requires an existing order", async () => {
        const order = await createOrder();
        const empty = await getConsumptions({ orderId: order._id });
        const missing = await getConsumptions({
            orderId: new mongoose.Types.ObjectId(),
        });

        assert.equal(empty.status, 200, empty.text);
        assert.deepEqual(empty.body.data, []);
        assert.equal(missing.status, 404);
        assert.equal(missing.body.code, "ORDER_NOT_FOUND");
    });

    test("order deletion is blocked by consumption history and employees cannot delete", async () => {
        const order = await createOrder();
        const ingredient = await createIngredient();
        const consumption = await postConsumption({
            orderId: order._id,
            idempotencyKey: "delete-blocked-consumption",
            body: consumptionBody(ingredient._id),
        });
        assert.equal(consumption.status, 201, consumption.text);
        const versionAfterConsumption = (
            await Order.findById(order._id).lean()
        ).__v;

        const employeeDelete = await request(app)
            .delete(`/api/orders/${order._id}`)
            .set(auth(employeeToken));
        const ownerDelete = await request(app)
            .delete(`/api/orders/${order._id}`)
            .set(auth(ownerToken));

        assert.equal(employeeDelete.status, 403);
        assert.equal(ownerDelete.status, 409);
        assert.equal(
            ownerDelete.body.code,
            "ORDER_HAS_PRODUCTION_CONSUMPTIONS"
        );
        const orderAfterBlockedDelete = await Order.findById(order._id).lean();
        assert.ok(orderAfterBlockedDelete);
        assert.equal(orderAfterBlockedDelete.__v, versionAfterConsumption);
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 9);
        assert.equal(await StockMovement.countDocuments({}), 1);
    });

    test("owner can delete an order without consumption history", async () => {
        const order = await createOrder();
        const response = await request(app)
            .delete(`/api/orders/${order._id}`)
            .set(auth(ownerToken));

        assert.equal(response.status, 200, response.text);
        assert.equal(response.body.success, true);
        assert.equal(response.body.data._id, order._id.toString());
        assert.equal(await Order.findById(order._id), null);
    });

    test("deletion first makes later consumption return ORDER_NOT_FOUND without stock changes", async () => {
        const order = await createOrder();
        const ingredient = await createIngredient();
        const deletion = await request(app)
            .delete(`/api/orders/${order._id}`)
            .set(auth(ownerToken));
        const consumption = await postConsumption({
            orderId: order._id,
            idempotencyKey: "consumption-after-deletion",
            body: consumptionBody(ingredient._id),
        });

        assert.equal(deletion.status, 200, deletion.text);
        assert.equal(consumption.status, 404);
        assert.equal(consumption.body.code, "ORDER_NOT_FOUND");
        assert.equal(await Order.findById(order._id), null);
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 10);
        assert.equal(await ProductionConsumption.countDocuments({}), 0);
        assert.equal(await StockMovement.countDocuments({}), 0);
    });

    test("simultaneous consumption and deletion resolve to one safe outcome", async () => {
        const order = await createOrder();
        const ingredient = await createIngredient();
        const originalFindOneAndUpdate = Order.findOneAndUpdate;
        let coordinationCalls = 0;
        let releaseCoordinationBarrier;
        const coordinationBarrier = new Promise((resolve) => {
            releaseCoordinationBarrier = resolve;
        });

        Order.findOneAndUpdate = function (...args) {
            const query = originalFindOneAndUpdate.apply(this, args);
            if (!args[2]?.session || coordinationCalls >= 2) {
                return query;
            }

            coordinationCalls += 1;
            const executeQuery = query.exec.bind(query);
            query.exec = (...executeArgs) => {
                if (coordinationCalls === 2) {
                    releaseCoordinationBarrier();
                }
                return coordinationBarrier.then(() =>
                    executeQuery(...executeArgs)
                );
            };
            return query;
        };

        let consumption;
        let deletion;
        try {
            [consumption, deletion] = await Promise.all([
                postConsumption({
                    orderId: order._id,
                    idempotencyKey: "simultaneous-consumption-delete",
                    body: consumptionBody(ingredient._id),
                }),
                request(app)
                    .delete(`/api/orders/${order._id}`)
                    .set(auth(ownerToken)),
            ]);
        } finally {
            Order.findOneAndUpdate = originalFindOneAndUpdate;
        }

        assert.equal(coordinationCalls, 2);

        if (consumption.status === 201 && deletion.status === 409) {
            assert.equal(
                deletion.body.code,
                "ORDER_HAS_PRODUCTION_CONSUMPTIONS"
            );
            assert.ok(await Order.findById(order._id));
            assert.equal(await ProductionConsumption.countDocuments({ order: order._id }), 1);
            assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 9);
            assert.equal(await StockMovement.countDocuments({}), 1);
        } else {
            assert.equal(deletion.status, 200, deletion.text);
            assert.equal(consumption.status, 404, consumption.text);
            assert.equal(consumption.body.code, "ORDER_NOT_FOUND");
            assert.equal(await Order.findById(order._id), null);
            assert.equal(await ProductionConsumption.countDocuments({}), 0);
            assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 10);
            assert.equal(await StockMovement.countDocuments({}), 0);
        }
    });

    test("unknown deletion commit outcome does not abort or rerun the transaction", async () => {
        const order = await createOrder();
        const originalStartSession = mongoose.startSession;
        let transactionStarts = 0;
        let commitAttempts = 0;
        let abortAttempts = 0;

        mongoose.startSession = async function (...args) {
            const session = await originalStartSession.apply(this, args);
            const originalStart = session.startTransaction.bind(session);
            const originalCommit = session.commitTransaction.bind(session);
            const originalAbort = session.abortTransaction.bind(session);

            session.startTransaction = (...startArgs) => {
                transactionStarts += 1;
                return originalStart(...startArgs);
            };
            session.commitTransaction = async (...commitArgs) => {
                commitAttempts += 1;
                if (commitAttempts === 1) {
                    await originalCommit(...commitArgs);
                }

                const error = new Error("Injected unknown delete commit result.");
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

        let response;
        try {
            response = await request(app)
                .delete(`/api/orders/${order._id}`)
                .set(auth(ownerToken));
        } finally {
            mongoose.startSession = originalStartSession;
        }

        assert.equal(response.status, 503);
        assert.equal(response.body.code, "DELETE_OUTCOME_UNKNOWN");
        assert.equal(transactionStarts, 1);
        assert.equal(commitAttempts, 3);
        assert.equal(abortAttempts, 0);
        assert.equal(await Order.findById(order._id), null);
    });

    test("transaction unavailability never falls back to nontransactional deletion", async () => {
        const order = await createOrder();
        const originalStartSession = mongoose.startSession;
        mongoose.startSession = async () => {
            const error = new Error("Transactions are not supported.");
            error.code = 20;
            throw error;
        };

        let response;
        try {
            response = await request(app)
                .delete(`/api/orders/${order._id}`)
                .set(auth(ownerToken));
        } finally {
            mongoose.startSession = originalStartSession;
        }

        assert.equal(response.status, 503);
        assert.equal(response.body.code, "TRANSACTION_UNAVAILABLE");
        assert.ok(await Order.findById(order._id));
        assert.equal(await ProductionConsumption.countDocuments({}), 0);
        assert.equal(await StockMovement.countDocuments({}), 0);
    });

    test("legacy order snapshots cannot reset __v and operator writes are rejected", async () => {
        const order = await createOrder();
        const initialVersion = order.__v;
        const legacyUpdate = await request(app)
            .put(`/api/orders/${order._id}`)
            .set(auth(ownerToken))
            .send({
                occasion: "Updated occasion",
                __v: initialVersion - 1,
            });
        const operatorUpdate = await request(app)
            .put(`/api/orders/${order._id}`)
            .set(auth(ownerToken))
            .send({
                $set: {
                    occasion: "Should not update",
                    __v: initialVersion + 10,
                },
            });
        const nestedOperatorUpdate = await request(app)
            .put(`/api/orders/${order._id}`)
            .set(auth(ownerToken))
            .send({
                $set: {
                    "details.__v": initialVersion + 10,
                },
            });

        assert.equal(legacyUpdate.status, 200, legacyUpdate.text);
        assert.equal(legacyUpdate.body.data.occasion, "Updated occasion");
        assert.equal(legacyUpdate.body.data.__v, initialVersion);
        assert.equal(operatorUpdate.status, 400);
        assert.equal(operatorUpdate.body.code, "IMMUTABLE_VERSION_KEY");
        assert.equal(nestedOperatorUpdate.status, 400);
        assert.equal(nestedOperatorUpdate.body.code, "IMMUTABLE_VERSION_KEY");

        const unchanged = await Order.findById(order._id).lean();
        assert.equal(unchanged.__v, initialVersion);
        assert.equal(unchanged.occasion, "Updated occasion");
    });

    test("order status cancellation does not change ingredient stock or movements", async () => {
        const order = await createOrder();
        const ingredient = await createIngredient({ currentStock: 4 });
        const response = await request(app)
            .put(`/api/orders/${order._id}/status`)
            .set(auth(employeeToken))
            .send({ status: "Cancelled" });

        assert.equal(response.status, 200, response.text);
        assert.equal(response.body.data.status, "Cancelled");
        assert.equal((await Ingredient.findById(ingredient._id)).currentStock, 4);
        assert.equal(await StockMovement.countDocuments({}), 0);
        assert.equal(await ProductionConsumption.countDocuments({}), 0);
    });

    test("existing order create, list, detail, update and delete behavior remains available", async () => {
        const created = await request(app)
            .post("/api/orders")
            .set(auth(ownerToken))
            .send(orderPayload());
        assert.equal(created.status, 201, created.text);

        const orderId = created.body.data._id;
        const listed = await request(app)
            .get("/api/orders")
            .set(auth(ownerToken));
        const detail = await request(app)
            .get(`/api/orders/${orderId}`)
            .set(auth(ownerToken));
        const updated = await request(app)
            .put(`/api/orders/${orderId}`)
            .set(auth(ownerToken))
            .send({
                ...orderPayload(),
                occasion: "CRUD update",
                __v: created.body.data.__v,
            });
        const deleted = await request(app)
            .delete(`/api/orders/${orderId}`)
            .set(auth(ownerToken));

        assert.equal(listed.status, 200, listed.text);
        assert.ok(listed.body.data.some(({ _id }) => _id === orderId));
        assert.equal(detail.status, 200, detail.text);
        assert.equal(detail.body.data._id, orderId);
        assert.equal(updated.status, 200, updated.text);
        assert.equal(updated.body.data.occasion, "CRUD update");
        assert.equal(deleted.status, 200, deleted.text);
        assert.equal(deleted.body.data._id, orderId);
    });
});
