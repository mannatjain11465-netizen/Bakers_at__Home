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

const TEST_JWT_SECRET = "low-stock-test-secret-only";
const TEST_JWT_EXPIRES_IN = "1h";

process.env.JWT_SECRET = TEST_JWT_SECRET;
process.env.JWT_EXPIRES_IN = TEST_JWT_EXPIRES_IN;

const ownerCredentials = {
    email: "low-stock-owner@test.invalid",
    password: "Low-stock-owner-password-123",
};

const employeeCredentials = {
    email: "low-stock-employee@test.invalid",
    password: "Low-stock-employee-password-123",
};

let memoryReplicaSet;
let ownerToken;
let employeeToken;

const auth = (token) => ({ Authorization: `Bearer ${token}` });

const createIngredient = ({
    name,
    category = "Baking",
    unit = "g",
    currentStock = 0,
    minimumStock = 0,
    isActive = true,
} = {}) => Ingredient.create({
    name,
    category,
    unit,
    currentStock,
    minimumStock,
    costPerUnit: "0.045",
    isActive,
});

const lowStockRequest = ({ token = ownerToken, query } = {}) => {
    let requestBuilder = request(app).get("/api/inventory/low-stock");
    if (token) requestBuilder = requestBuilder.set(auth(token));
    if (query) requestBuilder = requestBuilder.query(query);
    return requestBuilder;
};

const stockRequest = ({
    ingredientId,
    operation = "stock-in",
    quantity,
    token = ownerToken,
    idempotencyKey = `low-stock-${new mongoose.Types.ObjectId()}`,
} = {}) =>
    request(app)
        .post(`/api/ingredients/${ingredientId}/${operation}`)
        .set(auth(token))
        .set("Idempotency-Key", idempotencyKey)
        .send({ quantity, reason: "Low-stock integration test" });

describe("Low Stock Alerts API", () => {
    before(async () => {
        if (mongoose.connection.readyState !== 0) {
            throw new Error("Tests require a fresh Mongoose connection.");
        }

        memoryReplicaSet = await MongoMemoryReplSet.create({
            replSet: { count: 1 },
        });

        const testUri = memoryReplicaSet.getUri("bakers_at_home_low_stock_test");
        const testHost = new URL(testUri).hostname;
        const allowedHosts = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

        if (!allowedHosts.has(testHost)) {
            throw new Error("MongoDB Memory Replica Set returned a non-local URI.");
        }

        await mongoose.connect(testUri);

        if (
            mongoose.connection.host !== testHost ||
            mongoose.connection.name !== "bakers_at_home_low_stock_test"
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

        await Promise.all([
            User.create({
                name: "Low Stock Owner",
                ...ownerCredentials,
                phone: "5555555555",
                role: "owner",
            }),
            User.create({
                name: "Low Stock Employee",
                ...employeeCredentials,
                phone: "6666666666",
                role: "employee",
            }),
        ]);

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

    test("owners and employees can view low-stock ingredients without sensitive fields", async () => {
        await createIngredient({
            name: "Cocoa Powder",
            currentStock: 4.25,
            minimumStock: 5,
        });

        for (const token of [ownerToken, employeeToken]) {
            const response = await lowStockRequest({ token });
            assert.equal(response.status, 200, response.text);
            assert.equal(response.body.success, true);
            assert.deepEqual(response.body.data, [
                {
                    _id: response.body.data[0]._id,
                    name: "Cocoa Powder",
                    category: "Baking",
                    unit: "g",
                    currentStock: "4.25",
                    minimumStock: "5",
                    shortage: "0.75",
                },
            ]);
            assert.deepEqual(
                Object.keys(response.body.data[0]).sort(),
                [
                    "_id",
                    "category",
                    "currentStock",
                    "minimumStock",
                    "name",
                    "shortage",
                    "unit",
                ].sort()
            );
            assert.deepEqual(response.body.pagination, {
                page: 1,
                limit: 25,
                hasMore: false,
            });
            assert.equal("nextPage" in response.body.pagination, false);
        }
    });

    test("threshold rules include below, equality and zero stock but exclude zero thresholds and inactive ingredients", async () => {
        await createIngredient({
            name: "Below Minimum",
            currentStock: 4,
            minimumStock: 5,
        });
        await createIngredient({
            name: "At Minimum",
            currentStock: 5,
            minimumStock: 5,
        });
        await createIngredient({
            name: "Above Minimum",
            currentStock: 6,
            minimumStock: 5,
        });
        const zeroWithThreshold = await createIngredient({
            name: "Zero With Threshold",
            currentStock: 0,
            minimumStock: 1,
        });
        await createIngredient({
            name: "Zero Threshold And Stock",
            currentStock: 0,
            minimumStock: 0,
        });
        await createIngredient({
            name: "Positive Stock Without Threshold",
            currentStock: 3,
            minimumStock: 0,
        });
        const inactive = await createIngredient({
            name: "Inactive Below Minimum",
            currentStock: 1,
            minimumStock: 5,
            isActive: false,
        });

        const initial = await lowStockRequest();
        assert.equal(initial.status, 200, initial.text);
        assert.deepEqual(
            initial.body.data.map(({ name }) => name),
            ["At Minimum", "Below Minimum", "Zero With Threshold"]
        );
        assert.equal(
            initial.body.data.find(({ name }) => name === "At Minimum").shortage,
            "0"
        );
        assert.equal(
            initial.body.data.find(({ name }) => name === "Zero With Threshold").shortage,
            "1"
        );

        inactive.isActive = true;
        await inactive.save();

        const reactivated = await lowStockRequest();
        assert.equal(reactivated.status, 200, reactivated.text);
        assert.deepEqual(
            reactivated.body.data.map(({ name }) => name),
            [
                "At Minimum",
                "Below Minimum",
                "Inactive Below Minimum",
                "Zero With Threshold",
            ]
        );
    });

    test("unit and category filters combine with default and custom pagination", async () => {
        await createIngredient({
            name: "Alpha Flour",
            category: "Baking",
            unit: "g",
            currentStock: 1,
            minimumStock: 2,
        });
        await createIngredient({
            name: "Beta Cream",
            category: "Dairy",
            unit: "ml",
            currentStock: 1,
            minimumStock: 2,
        });
        await createIngredient({
            name: "Delta Chips",
            category: "Baking",
            unit: "pcs",
            currentStock: 1,
            minimumStock: 2,
        });
        await createIngredient({
            name: "Gamma Sugar",
            category: "Baking",
            unit: "g",
            currentStock: 1,
            minimumStock: 2,
        });

        const defaultPage = await lowStockRequest();
        assert.equal(defaultPage.status, 200, defaultPage.text);
        assert.deepEqual(
            defaultPage.body.data.map(({ name }) => name),
            ["Alpha Flour", "Beta Cream", "Delta Chips", "Gamma Sugar"]
        );
        assert.deepEqual(defaultPage.body.pagination, {
            page: 1,
            limit: 25,
            hasMore: false,
        });

        const firstPage = await lowStockRequest({
            query: { page: "1", limit: "2" },
        });
        const secondPage = await lowStockRequest({
            query: { page: "2", limit: "2" },
        });
        assert.equal(firstPage.status, 200, firstPage.text);
        assert.equal(secondPage.status, 200, secondPage.text);
        assert.deepEqual(
            firstPage.body.data.map(({ name }) => name),
            ["Alpha Flour", "Beta Cream"]
        );
        assert.deepEqual(
            secondPage.body.data.map(({ name }) => name),
            ["Delta Chips", "Gamma Sugar"]
        );
        assert.equal(firstPage.body.pagination.hasMore, true);
        assert.equal(firstPage.body.pagination.nextPage, 2);
        assert.equal(secondPage.body.pagination.hasMore, false);
        assert.equal("nextPage" in secondPage.body.pagination, false);

        const unitFilter = await lowStockRequest({ query: { unit: "g" } });
        const categoryFilter = await lowStockRequest({
            query: { category: "  Baking  " },
        });
        const combinedFilter = await lowStockRequest({
            query: { unit: "g", category: "Baking" },
        });
        const maximumLimit = await lowStockRequest({
            query: { limit: "100" },
        });
        const emptyResult = await lowStockRequest({
            query: { category: "No Matching Category" },
        });

        assert.deepEqual(unitFilter.body.data.map(({ name }) => name), [
            "Alpha Flour",
            "Gamma Sugar",
        ]);
        assert.deepEqual(
            new Set(categoryFilter.body.data.map(({ name }) => name)),
            new Set(["Alpha Flour", "Delta Chips", "Gamma Sugar"])
        );
        assert.deepEqual(combinedFilter.body.data.map(({ name }) => name), [
            "Alpha Flour",
            "Gamma Sugar",
        ]);
        assert.equal(maximumLimit.status, 200, maximumLimit.text);
        assert.equal(maximumLimit.body.pagination.limit, 100);
        assert.equal(emptyResult.status, 200, emptyResult.text);
        assert.deepEqual(emptyResult.body.data, []);
        assert.equal(emptyResult.body.pagination.hasMore, false);
    });

    test("invalid, repeated and unknown query parameters return 400", async () => {
        const invalidRequests = [
            lowStockRequest({ query: { page: "0" } }),
            lowStockRequest({ query: { page: "-1" } }),
            lowStockRequest({ query: { page: "1.5" } }),
            lowStockRequest({ query: { page: "1e2" } }),
            lowStockRequest({ query: { page: "9007199254740991" } }),
            lowStockRequest({ query: { page: "9007199254740992" } }),
            lowStockRequest({
                query: {
                    page: String(
                        Math.floor(Number.MAX_SAFE_INTEGER / 100) + 2
                    ),
                    limit: "100",
                },
            }),
            lowStockRequest({ query: { limit: "0" } }),
            lowStockRequest({ query: { limit: "-1" } }),
            lowStockRequest({ query: { limit: "1.5" } }),
            lowStockRequest({ query: { limit: "1e2" } }),
            lowStockRequest({ query: { limit: "101" } }),
            lowStockRequest({ query: { limit: "9007199254740992" } }),
            lowStockRequest({ query: { unit: "kg" } }),
            lowStockRequest({ query: { category: "" } }),
            lowStockRequest({ query: { category: "   " } }),
            lowStockRequest({ query: { unknown: "value" } }),
            request(app)
                .get("/api/inventory/low-stock?page=1&page=2")
                .set(auth(ownerToken)),
            request(app)
                .get("/api/inventory/low-stock?unit=g&unit=ml")
                .set(auth(ownerToken)),
            request(app)
                .get("/api/inventory/low-stock?unit%5B%24ne%5D=g")
                .set(auth(ownerToken)),
        ];

        for (const invalidRequest of invalidRequests) {
            const response = await invalidRequest;
            assert.equal(response.status, 400, response.text);
            assert.equal(response.body.success, false);
            assert.equal(typeof response.body.message, "string");
        }
    });

    test("decimal and pcs shortage values serialize precisely", async () => {
        await createIngredient({
            name: "Decimal Grams",
            unit: "g",
            currentStock: 0.1,
            minimumStock: 0.3,
        });
        await createIngredient({
            name: "Decimal Millilitres",
            unit: "ml",
            currentStock: 1.125,
            minimumStock: 1.5,
        });
        await createIngredient({
            name: "Whole Pieces",
            unit: "pcs",
            currentStock: 2,
            minimumStock: 5,
        });

        const response = await lowStockRequest();
        assert.equal(response.status, 200, response.text);
        const rows = new Map(
            response.body.data.map((ingredient) => [ingredient.name, ingredient])
        );
        assert.equal(rows.get("Decimal Grams").currentStock, "0.1");
        assert.equal(rows.get("Decimal Grams").minimumStock, "0.3");
        assert.equal(rows.get("Decimal Grams").shortage, "0.2");
        assert.equal(rows.get("Decimal Millilitres").shortage, "0.375");
        assert.equal(rows.get("Whole Pieces").currentStock, "2");
        assert.equal(rows.get("Whole Pieces").minimumStock, "5");
        assert.equal(rows.get("Whole Pieces").shortage, "3");
        for (const row of response.body.data) {
            assert.match(row.currentStock, /^\d+(?:\.\d{1,3})?$/);
            assert.match(row.minimumStock, /^\d+(?:\.\d{1,3})?$/);
            assert.match(row.shortage, /^\d+(?:\.\d{1,3})?$/);
        }
    });

    test("stock-in resolves an alert only after exceeding minimum and stock-out can restore it", async () => {
        const ingredient = await createIngredient({
            name: "Transition Flour",
            currentStock: 4,
            minimumStock: 5,
        });

        const initiallyLow = await lowStockRequest();
        assert.deepEqual(
            initiallyLow.body.data.map(({ name }) => name),
            ["Transition Flour"]
        );

        const reachesMinimum = await stockRequest({
            ingredientId: ingredient._id,
            quantity: "1",
            idempotencyKey: "low-stock-reaches-minimum",
        });
        assert.equal(reachesMinimum.status, 201, reachesMinimum.text);
        const stillLow = await lowStockRequest();
        assert.deepEqual(
            stillLow.body.data.map(({ name }) => name),
            ["Transition Flour"]
        );
        assert.equal(stillLow.body.data[0].shortage, "0");

        const stockInAboveMinimum = await stockRequest({
            ingredientId: ingredient._id,
            quantity: "0.001",
            idempotencyKey: "low-stock-exceeds-minimum",
        });
        assert.equal(stockInAboveMinimum.status, 201, stockInAboveMinimum.text);
        const resolved = await lowStockRequest();
        assert.deepEqual(resolved.body.data, []);

        const stockOutToMinimum = await stockRequest({
            ingredientId: ingredient._id,
            operation: "stock-out",
            quantity: "0.001",
            idempotencyKey: "low-stock-returns-to-minimum",
        });
        assert.equal(stockOutToMinimum.status, 201, stockOutToMinimum.text);
        const lowAgain = await lowStockRequest();
        assert.deepEqual(
            lowAgain.body.data.map(({ name }) => name),
            ["Transition Flour"]
        );
        assert.equal(lowAgain.body.data[0].currentStock, "5");
    });

    test("unauthenticated, invalid-token and disallowed-role requests are rejected", async () => {
        const unauthenticated = await lowStockRequest({ token: null });
        const invalidToken = await request(app)
            .get("/api/inventory/low-stock")
            .set(auth("not-a-valid-token"));
        assert.equal(unauthenticated.status, 401);
        assert.equal(invalidToken.status, 401);

        const restrictedUserId = new mongoose.Types.ObjectId();
        await User.collection.insertOne({
            _id: restrictedUserId,
            name: "Restricted Low Stock User",
            email: "restricted-low-stock@test.invalid",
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
        const forbidden = await lowStockRequest({ token: restrictedToken });
        assert.equal(forbidden.status, 403);
    });
});
