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
import { MongoMemoryServer } from "mongodb-memory-server";
import request from "supertest";

import app from "../src/app.js";
import Ingredient from "../src/models/Ingredient.js";
import User from "../src/models/User.js";

const TEST_JWT_SECRET = "ingredient-api-test-secret-only";
const TEST_JWT_EXPIRES_IN = "1h";

process.env.JWT_SECRET = TEST_JWT_SECRET;
process.env.JWT_EXPIRES_IN = TEST_JWT_EXPIRES_IN;

const ownerCredentials = {
    email: "owner@test.invalid",
    password: "Owner-test-password-123",
};

const employeeCredentials = {
    email: "employee@test.invalid",
    password: "Employee-test-password-123",
};

let memoryServer;
let ownerToken;
let employeeToken;

const auth = (token) => ({ Authorization: `Bearer ${token}` });

const postIngredient = (overrides = {}, token = ownerToken) =>
    request(app)
        .post("/api/ingredients")
        .set(auth(token))
        .send({
            name: "Cocoa Powder",
            category: "Baking",
            unit: "g",
            minimumStock: 10,
            costPerUnit: "0.045",
            ...overrides,
        });

const seedIngredient = async (overrides = {}) => {
    const response = await postIngredient(overrides);
    assert.equal(response.status, 201, response.text);
    return response.body.data;
};

describe("Ingredient API integration", () => {
    before(async () => {
        if (mongoose.connection.readyState !== 0) {
            throw new Error("Tests require a fresh Mongoose connection.");
        }

        memoryServer = await MongoMemoryServer.create();

        const testUri = memoryServer.getUri("bakers_at_home_test");
        const testHost = new URL(testUri).hostname;
        const allowedHosts = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

        if (!allowedHosts.has(testHost)) {
            throw new Error("MongoDB Memory Server returned a non-local URI.");
        }

        await mongoose.connect(testUri);

        if (
            mongoose.connection.host !== testHost ||
            mongoose.connection.name !== "bakers_at_home_test"
        ) {
            throw new Error("Mongoose did not connect to the isolated test database.");
        }

        await Promise.all([Ingredient.init(), User.init()]);
    });

    beforeEach(async () => {
        await Promise.all([
            Ingredient.deleteMany({}),
            User.deleteMany({}),
        ]);

        await User.create({
            name: "Test Owner",
            ...ownerCredentials,
            phone: "1111111111",
            role: "owner",
        });

        await User.create({
            name: "Test Employee",
            ...employeeCredentials,
            phone: "2222222222",
            role: "employee",
        });

        const ownerLogin = await request(app)
            .post("/api/auth/login")
            .send(ownerCredentials);
        assert.equal(ownerLogin.status, 200, ownerLogin.text);
        ownerToken = ownerLogin.body.token;

        const employeeLogin = await request(app)
            .post("/api/auth/login")
            .send(employeeCredentials);
        assert.equal(employeeLogin.status, 200, employeeLogin.text);
        employeeToken = employeeLogin.body.token;
    });

    afterEach(async () => {
        if (mongoose.connection.readyState === 1) {
            await Promise.all([
                Ingredient.deleteMany({}),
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
            if (memoryServer) {
                await memoryServer.stop();
            }
        }
    });

    test("owner can list and create ingredients", async () => {
        const created = await postIngredient({ name: "Owner Cocoa" });
        assert.equal(created.status, 201, created.text);
        assert.equal(created.body.data.currentStock, 0);
        assert.equal(created.body.data.costPerUnit, "0.045");

        const listed = await request(app)
            .get("/api/ingredients")
            .set(auth(ownerToken));
        assert.equal(listed.status, 200, listed.text);
        assert.equal(listed.body.count, 1);
        assert.equal(listed.body.data[0].name, "Owner Cocoa");
    });

    test("employee can list and view ingredients", async () => {
        const ingredient = await seedIngredient({ name: "Employee Cocoa" });

        const listed = await request(app)
            .get("/api/ingredients")
            .set(auth(employeeToken));
        const detail = await request(app)
            .get(`/api/ingredients/${ingredient._id}`)
            .set(auth(employeeToken));

        assert.equal(listed.status, 200, listed.text);
        assert.equal(detail.status, 200, detail.text);
        assert.equal(detail.body.data._id, ingredient._id);
    });

    test("employee cannot create, update, or deactivate ingredients", async () => {
        const ingredient = await seedIngredient();

        const create = await postIngredient({ name: "Employee Attempt" }, employeeToken);
        const update = await request(app)
            .patch(`/api/ingredients/${ingredient._id}`)
            .set(auth(employeeToken))
            .send({ name: "Changed by Employee" });
        const deactivate = await request(app)
            .patch(`/api/ingredients/${ingredient._id}/status`)
            .set(auth(employeeToken))
            .send({ isActive: false });

        assert.equal(create.status, 403);
        assert.equal(update.status, 403);
        assert.equal(deactivate.status, 403);
    });

    test("unauthenticated requests are rejected", async () => {
        const list = await request(app).get("/api/ingredients");
        const create = await request(app)
            .post("/api/ingredients")
            .send({ name: "No Auth", category: "Baking", unit: "g", costPerUnit: "1" });

        assert.equal(list.status, 401);
        assert.equal(create.status, 401);
    });

    test("invalid bearer tokens are rejected", async () => {
        const response = await request(app)
            .get("/api/ingredients")
            .set("Authorization", "Bearer invalid-token");

        assert.equal(response.status, 401);
    });

    test("employees never receive costPerUnit in list or detail responses", async () => {
        const ingredient = await seedIngredient();

        const listed = await request(app)
            .get("/api/ingredients")
            .set(auth(employeeToken));
        const detail = await request(app)
            .get(`/api/ingredients/${ingredient._id}`)
            .set(auth(employeeToken));

        assert.equal(listed.status, 200, listed.text);
        assert.equal(detail.status, 200, detail.text);
        assert.equal(Object.hasOwn(listed.body.data[0], "costPerUnit"), false);
        assert.equal(Object.hasOwn(detail.body.data, "costPerUnit"), false);
    });

    test("owners receive costPerUnit as a decimal string", async () => {
        const ingredient = await seedIngredient({ costPerUnit: "123.45" });

        const listed = await request(app)
            .get("/api/ingredients")
            .set(auth(ownerToken));
        const detail = await request(app)
            .get(`/api/ingredients/${ingredient._id}`)
            .set(auth(ownerToken));

        assert.equal(typeof listed.body.data[0].costPerUnit, "string");
        assert.equal(listed.body.data[0].costPerUnit, "123.45");
        assert.equal(typeof detail.body.data.costPerUnit, "string");
        assert.equal(detail.body.data.costPerUnit, "123.45");
    });

    test("isActive filters behave identically for owners and employees", async () => {
        const active = await seedIngredient({ name: "Active Cocoa" });
        const inactive = await seedIngredient({ name: "Inactive Cocoa" });
        await request(app)
            .patch(`/api/ingredients/${inactive._id}/status`)
            .set(auth(ownerToken))
            .send({ isActive: false });

        for (const token of [ownerToken, employeeToken]) {
            const defaultList = await request(app)
                .get("/api/ingredients")
                .set(auth(token));
            const trueList = await request(app)
                .get("/api/ingredients?isActive=true")
                .set(auth(token));
            const falseList = await request(app)
                .get("/api/ingredients?isActive=false")
                .set(auth(token));
            const allList = await request(app)
                .get("/api/ingredients?isActive=all")
                .set(auth(token));
            const invalidList = await request(app)
                .get("/api/ingredients?isActive=invalid")
                .set(auth(token));

            assert.deepEqual(defaultList.body.data.map((item) => item._id), [active._id]);
            assert.deepEqual(trueList.body.data.map((item) => item._id), [active._id]);
            assert.deepEqual(falseList.body.data.map((item) => item._id), [inactive._id]);
            assert.equal(allList.body.count, 2);
            assert.equal(invalidList.status, 400);
        }
    });

    test("generic create and update cannot set currentStock", async () => {
        const create = await postIngredient({ currentStock: 25 });
        assert.equal(create.status, 400);

        const ingredient = await seedIngredient();
        const update = await request(app)
            .patch(`/api/ingredients/${ingredient._id}`)
            .set(auth(ownerToken))
            .send({ currentStock: 25 });

        assert.equal(update.status, 400);
        const stored = await Ingredient.findById(ingredient._id);
        assert.equal(stored.currentStock, 0);
    });

    test("unit cannot be changed after ingredient creation", async () => {
        const ingredient = await seedIngredient({ unit: "g" });
        const update = await request(app)
            .patch(`/api/ingredients/${ingredient._id}`)
            .set(auth(ownerToken))
            .send({ unit: "ml" });

        assert.equal(update.status, 400);
        const stored = await Ingredient.findById(ingredient._id);
        assert.equal(stored.unit, "g");
    });

    test("owner can partially update ingredient details without changing stock or unit", async () => {
        const ingredient = await Ingredient.create({
            name: "Original Cocoa",
            category: "Baking",
            unit: "g",
            currentStock: 23.75,
            minimumStock: 10,
            costPerUnit: "0.045",
        });

        const response = await request(app)
            .patch(`/api/ingredients/${ingredient._id}`)
            .set(auth(ownerToken))
            .send({
                name: "Updated Cocoa",
                category: "Chocolate",
                minimumStock: 5.5,
                costPerUnit: "123.456",
            });

        assert.equal(response.status, 200, response.text);
        const stored = await Ingredient.findById(ingredient._id);
        assert.equal(stored.name, "Updated Cocoa");
        assert.equal(stored.category, "Chocolate");
        assert.equal(stored.minimumStock, 5.5);
        assert.equal(stored.costPerUnit.toString(), "123.456");
        assert.equal(stored.currentStock, 23.75);
        assert.equal(stored.unit, "g");
    });

    test("ingredient PATCH and status routes reject invalid and missing IDs", async () => {
        const invalidId = "123456789012";
        const missingId = "507f1f77bcf86cd799439011";

        const invalidUpdate = await request(app)
            .patch(`/api/ingredients/${invalidId}`)
            .set(auth(ownerToken))
            .send({ name: "Updated Cocoa" });
        const missingUpdate = await request(app)
            .patch(`/api/ingredients/${missingId}`)
            .set(auth(ownerToken))
            .send({ name: "Updated Cocoa" });
        const invalidStatus = await request(app)
            .patch(`/api/ingredients/${invalidId}/status`)
            .set(auth(ownerToken))
            .send({ isActive: false });
        const missingStatus = await request(app)
            .patch(`/api/ingredients/${missingId}/status`)
            .set(auth(ownerToken))
            .send({ isActive: false });

        assert.equal(invalidUpdate.status, 400);
        assert.equal(missingUpdate.status, 404);
        assert.equal(invalidStatus.status, 400);
        assert.equal(missingStatus.status, 404);
    });

    test("status updates reject invalid values and unexpected fields without changing stored status", async () => {
        const ingredient = await Ingredient.create({
            name: "Status Cocoa",
            category: "Baking",
            unit: "g",
            costPerUnit: "0.045",
        });

        const nonBooleanStatus = await request(app)
            .patch(`/api/ingredients/${ingredient._id}/status`)
            .set(auth(ownerToken))
            .send({ isActive: "false" });
        const unexpectedField = await request(app)
            .patch(`/api/ingredients/${ingredient._id}/status`)
            .set(auth(ownerToken))
            .send({ isActive: false, currentStock: 20 });

        assert.equal(nonBooleanStatus.status, 400);
        assert.equal(unexpectedField.status, 400);

        const stored = await Ingredient.findById(ingredient._id);
        assert.equal(stored.isActive, true);
    });

    test("invalid costs and minimumStock values are rejected", async () => {
        const invalidCosts = [
            1,
            "-1",
            "1e2",
            " 1.0 ",
            "",
            "NaN",
            "Infinity",
            "9".repeat(7000),
        ];

        for (const costPerUnit of invalidCosts) {
            const response = await postIngredient({ costPerUnit });
            assert.equal(response.status, 400, `costPerUnit=${String(costPerUnit).slice(0, 30)}`);
        }

        const negativeMinimum = await postIngredient({ minimumStock: -1 });
        const stringMinimum = await postIngredient({ minimumStock: "1" });
        const fractionalPieces = await postIngredient({
            unit: "pcs",
            minimumStock: 1.5,
        });

        assert.equal(negativeMinimum.status, 400);
        assert.equal(stringMinimum.status, 400);
        assert.equal(fractionalPieces.status, 400);
    });

    test("duplicate ingredient names return 409 case-insensitively", async () => {
        const first = await seedIngredient({ name: "Cocoa Butter" });
        assert.ok(first._id);

        const duplicate = await postIngredient({ name: "cOcOa BuTtEr" });
        assert.equal(duplicate.status, 409, duplicate.text);
    });

    test("invalid IDs return 400 and missing ingredients return 404", async () => {
        const invalid = await request(app)
            .get("/api/ingredients/123456789012")
            .set(auth(ownerToken));
        const missing = await request(app)
            .get("/api/ingredients/507f1f77bcf86cd799439011")
            .set(auth(ownerToken));

        assert.equal(invalid.status, 400);
        assert.equal(missing.status, 404);
    });

    test("ingredients can be deactivated and reactivated", async () => {
        const ingredient = await seedIngredient();

        const deactivated = await request(app)
            .patch(`/api/ingredients/${ingredient._id}/status`)
            .set(auth(ownerToken))
            .send({ isActive: false });
        assert.equal(deactivated.status, 200, deactivated.text);
        assert.equal(deactivated.body.data.isActive, false);

        const defaultList = await request(app)
            .get("/api/ingredients")
            .set(auth(ownerToken));
        assert.equal(defaultList.body.count, 0);

        const reactivated = await request(app)
            .patch(`/api/ingredients/${ingredient._id}/status`)
            .set(auth(ownerToken))
            .send({ isActive: true });
        assert.equal(reactivated.status, 200, reactivated.text);
        assert.equal(reactivated.body.data.isActive, true);
    });

    test("Decimal128 values retain precision through storage and API responses", async () => {
        const preciseCost = "12345678901234567890.12345678901234";
        const created = await postIngredient({ costPerUnit: preciseCost });
        assert.equal(created.status, 201, created.text);
        assert.equal(created.body.data.costPerUnit, preciseCost);

        const stored = await Ingredient.findById(created.body.data._id);
        assert.equal(stored.costPerUnit.toString(), preciseCost);

        const detail = await request(app)
            .get(`/api/ingredients/${created.body.data._id}`)
            .set(auth(ownerToken));
        assert.equal(detail.body.data.costPerUnit, preciseCost);
    });
});
