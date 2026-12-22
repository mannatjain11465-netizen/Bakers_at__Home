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
import request from "supertest";

import app from "../src/app.js";
import Expense from "../src/models/Expense.js";
import User from "../src/models/User.js";

const TEST_JWT_SECRET = "expense-api-test-secret-only";
const TEST_JWT_EXPIRES_IN = "1h";

process.env.JWT_SECRET = TEST_JWT_SECRET;
process.env.JWT_EXPIRES_IN = TEST_JWT_EXPIRES_IN;

const ownerCredentials = {
    email: "expense-owner@test.invalid",
    password: "Expense-owner-password-123",
};

const employeeCredentials = {
    email: "expense-employee@test.invalid",
    password: "Expense-employee-password-123",
};

let memoryReplicaSet;
let ownerToken;
let employeeToken;
let ownerId;

const auth = (token) => ({ Authorization: `Bearer ${token}` });

const expensePayload = (overrides = {}) => ({
    expenseDate: "2026-01-15",
    amount: "12.50",
    category: "Ingredients",
    description: "Flour purchase",
    paymentMethod: "UPI",
    ...overrides,
});

const postExpense = (body = expensePayload(), token = ownerToken) => {
    let builder = request(app).post("/api/expenses");
    if (token) builder = builder.set(auth(token));
    return builder.send(body);
};

const seedExpense = async (overrides = {}) => Expense.create({
    ...expensePayload(),
    expenseDate: new Date("2026-01-15T12:00:00.000Z"),
    amount: "12.50",
    createdBy: ownerId,
    ...overrides,
});

const seedExpensesWithIds = async (count) => {
    const expenses = Array.from({ length: count }, (_, index) => ({
        _id: new mongoose.Types.ObjectId(
            (index + 1).toString(16).padStart(24, "0")
        ),
        expenseDate: new Date("2026-01-15T12:00:00.000Z"),
        amount: "1.00",
        category: "Ingredients",
        description: `Expense ${index + 1}`,
        paymentMethod: "Cash",
        createdBy: ownerId,
    }));

    return Expense.create(expenses);
};

const clearCollections = async () => Promise.all([
    Expense.deleteMany({}),
    User.deleteMany({}),
]);

const endpointRequests = (token, expenseId) => {
    const withAuth = (builder) => token ? builder.set(auth(token)) : builder;

    return [
        () => withAuth(request(app).post("/api/expenses"))
            .send(expensePayload()),
        () => withAuth(request(app).get("/api/expenses")),
        () => withAuth(request(app).get("/api/expenses/summary")),
        () => withAuth(request(app).get(`/api/expenses/${expenseId}`)),
        () => withAuth(request(app).patch(`/api/expenses/${expenseId}`))
            .send({ description: "Updated" }),
        () => withAuth(request(app).patch(`/api/expenses/${expenseId}/void`))
            .send({ reason: "Test void" }),
    ];
};

describe("Expense API", () => {
    before(async () => {
        if (mongoose.connection.readyState !== 0) {
            throw new Error("Tests require a fresh Mongoose connection.");
        }

        memoryReplicaSet = await MongoMemoryReplSet.create({
            replSet: { count: 1 },
        });

        const testUri = memoryReplicaSet.getUri("bakers_at_home_expense_api_test");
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
            mongoose.connection.name !== "bakers_at_home_expense_api_test"
        ) {
            throw new Error(
                "Mongoose did not connect to the isolated test database."
            );
        }

        await Promise.all([Expense.init(), User.init()]);
    });

    beforeEach(async () => {
        await clearCollections();

        const [owner, employee] = await Promise.all([
            User.create({
                name: "Expense Test Owner",
                ...ownerCredentials,
                phone: "5555555555",
                role: "owner",
            }),
            User.create({
                name: "Expense Test Employee",
                ...employeeCredentials,
                phone: "6666666666",
                role: "employee",
            }),
        ]);
        ownerId = owner._id;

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

    test("all expense endpoints require authentication and owner authorization", async () => {
        const expense = await seedExpense();

        for (const makeRequest of endpointRequests(null, expense._id)) {
            const response = await makeRequest();
            assert.equal(response.status, 401, response.text);
        }

        for (const makeRequest of endpointRequests(employeeToken, expense._id)) {
            const response = await makeRequest();
            assert.equal(response.status, 403, response.text);
        }
    });

    test("owner can create, list, summarize, retrieve, update and void expenses", async () => {
        const created = await postExpense();
        assert.equal(created.status, 201, created.text);
        assert.equal(created.body.success, true);
        assert.equal(created.body.data.createdBy.toString(), ownerId.toString());

        const listed = await request(app)
            .get("/api/expenses")
            .set(auth(ownerToken));
        const summary = await request(app)
            .get("/api/expenses/summary")
            .set(auth(ownerToken));
        const detail = await request(app)
            .get(`/api/expenses/${created.body.data._id}`)
            .set(auth(ownerToken));
        const updated = await request(app)
            .patch(`/api/expenses/${created.body.data._id}`)
            .set(auth(ownerToken))
            .send({ description: "Updated flour purchase" });
        const voided = await request(app)
            .patch(`/api/expenses/${created.body.data._id}/void`)
            .set(auth(ownerToken))
            .send({ reason: "Duplicate entry" });

        assert.equal(listed.status, 200, listed.text);
        assert.equal(summary.status, 200, summary.text);
        assert.equal(detail.status, 200, detail.text);
        assert.equal(updated.status, 200, updated.text);
        assert.equal(voided.status, 200, voided.text);
    });

    test("creates expenses with decimal-string amounts and the authenticated creator", async () => {
        const response = await postExpense({
            ...expensePayload({ amount: "999999999.99" }),
            vendor: "Local supplier",
        });

        assert.equal(response.status, 201, response.text);
        assert.equal(response.body.data.amount, "999999999.99");
        assert.equal(response.body.data.createdBy.toString(), ownerId.toString());
        assert.equal(response.body.data.vendor, "Local supplier");
        assert.equal(response.body.data.isVoided, false);
    });

    test("rejects missing required fields, invalid enums, and invalid amount representations", async () => {
        const invalidBodies = [
            { ...expensePayload(), expenseDate: undefined },
            { ...expensePayload(), amount: undefined },
            { ...expensePayload(), category: undefined },
            { ...expensePayload(), description: undefined },
            { ...expensePayload(), paymentMethod: undefined },
            expensePayload({ category: "Custom" }),
            expensePayload({ paymentMethod: "Cheque" }),
            expensePayload({ amount: 12.5 }),
            expensePayload({ amount: "0" }),
            expensePayload({ amount: "-0.01" }),
            expensePayload({ amount: "1e2" }),
            expensePayload({ amount: "1.001" }),
        ];

        for (const body of invalidBodies) {
            const response = await postExpense(body);
            assert.equal(response.status, 400, response.text);
            assert.equal(response.body.success, false);
        }
    });

    test("rejects protected fields during expense creation", async () => {
        const protectedFields = {
            createdBy: ownerId.toString(),
            updatedBy: ownerId.toString(),
            isVoided: true,
            voidReason: "Client-supplied",
        };

        for (const [field, value] of Object.entries(protectedFields)) {
            const response = await postExpense({
                ...expensePayload(),
                [field]: value,
            });
            assert.equal(response.status, 400, `${field}: ${response.text}`);
        }
    });

    test("uses default and custom pagination with deterministic date and ID sorting", async () => {
        await seedExpensesWithIds(26);

        const defaultPage = await request(app)
            .get("/api/expenses")
            .set(auth(ownerToken));
        assert.equal(defaultPage.status, 200, defaultPage.text);
        assert.equal(defaultPage.body.data.length, 25);
        assert.deepEqual(defaultPage.body.pagination, {
            page: 1,
            limit: 25,
            hasMore: true,
            nextPage: 2,
        });
        assert.equal(
            defaultPage.body.data[0]._id,
            "00000000000000000000001a"
        );
        assert.equal(
            defaultPage.body.data[1]._id,
            "000000000000000000000019"
        );

        const secondPage = await request(app)
            .get("/api/expenses?page=2&limit=2")
            .set(auth(ownerToken));
        assert.equal(secondPage.status, 200, secondPage.text);
        assert.deepEqual(
            secondPage.body.data.map((expense) => expense._id),
            [
                "000000000000000000000018",
                "000000000000000000000017",
            ]
        );
        assert.deepEqual(secondPage.body.pagination, {
            page: 2,
            limit: 2,
            hasMore: true,
            nextPage: 3,
        });
    });

    test("accepts the maximum page size and rejects larger limits", async () => {
        const maximum = await request(app)
            .get("/api/expenses?limit=100")
            .set(auth(ownerToken));
        const tooLarge = await request(app)
            .get("/api/expenses?limit=101")
            .set(auth(ownerToken));

        assert.equal(maximum.status, 200, maximum.text);
        assert.equal(maximum.body.pagination.limit, 100);
        assert.equal(tooLarge.status, 400, tooLarge.text);
    });

    test("filters list results by inclusive date-only bounds", async () => {
        await seedExpense({
            amount: "1.00",
            expenseDate: new Date("2026-01-14T23:59:59.999Z"),
        });
        await seedExpense({
            amount: "2.00",
            expenseDate: new Date("2026-01-15T00:00:00.000Z"),
        });
        await seedExpense({
            amount: "3.00",
            expenseDate: new Date("2026-01-15T23:59:59.999Z"),
        });
        await seedExpense({
            amount: "4.00",
            expenseDate: new Date("2026-01-16T00:00:00.000Z"),
        });

        const response = await request(app)
            .get("/api/expenses?from=2026-01-15&to=2026-01-15")
            .set(auth(ownerToken));

        assert.equal(response.status, 200, response.text);
        assert.deepEqual(
            response.body.data.map(({ amount }) => amount),
            ["3.00", "2.00"]
        );
    });

    test("filters list results by inclusive timestamp bounds", async () => {
        await seedExpense({
            amount: "1.00",
            expenseDate: new Date("2026-01-15T11:59:59.999Z"),
        });
        await seedExpense({
            amount: "2.00",
            expenseDate: new Date("2026-01-15T12:00:00.000Z"),
        });
        await seedExpense({
            amount: "3.00",
            expenseDate: new Date("2026-01-15T12:00:00.001Z"),
        });

        const response = await request(app)
            .get(
                "/api/expenses?from=2026-01-15T12:00:00.000Z" +
                "&to=2026-01-15T12:00:00.000Z"
            )
            .set(auth(ownerToken));

        assert.equal(response.status, 200, response.text);
        assert.deepEqual(
            response.body.data.map(({ amount }) => amount),
            ["2.00"]
        );
    });

    test("filters exact inclusive timestamp bounds with a non-UTC offset", async () => {
        await seedExpense({
            amount: "1.00",
            expenseDate: new Date("2026-01-15T11:59:59.999Z"),
        });
        await seedExpense({
            amount: "2.00",
            expenseDate: new Date("2026-01-15T12:00:00.000Z"),
        });
        await seedExpense({
            amount: "3.00",
            expenseDate: new Date("2026-01-15T12:00:00.001Z"),
        });
        await seedExpense({
            amount: "4.00",
            expenseDate: new Date("2026-01-15T12:00:00.002Z"),
        });

        const response = await request(app)
            .get("/api/expenses")
            .query({
                from: "2026-01-15T17:30:00.000+05:30",
                to: "2026-01-15T17:30:00.001+05:30",
            })
            .set(auth(ownerToken));

        assert.equal(response.status, 200, response.text);
        assert.deepEqual(
            response.body.data.map(({ amount }) => amount).sort(),
            ["2.00", "3.00"]
        );
    });

    test("filters expenses by category", async () => {
        await seedExpense({ category: "Ingredients", amount: "1.00" });
        await seedExpense({ category: "Packaging", amount: "2.00" });

        const response = await request(app)
            .get("/api/expenses?category=Packaging")
            .set(auth(ownerToken));

        assert.equal(response.status, 200, response.text);
        assert.equal(response.body.data.length, 1);
        assert.equal(response.body.data[0].category, "Packaging");
    });

    test("rejects invalid dates, ranges, categories, pagination, unknown and duplicate query parameters", async () => {
        const invalidUrls = [
            "/api/expenses?from=2026-02-30",
            "/api/expenses?from=not-a-date",
            "/api/expenses?from=2026-02-02&to=2026-02-01",
            "/api/expenses?category=Unknown",
            "/api/expenses?page=0",
            "/api/expenses?page=1.5",
            "/api/expenses?limit=0",
            "/api/expenses?unknown=value",
            "/api/expenses?page=1&page=2",
            "/api/expenses?category=Ingredients&category=Packaging",
        ];

        for (const url of invalidUrls) {
            const response = await request(app)
                .get(url)
                .set(auth(ownerToken));
            assert.equal(response.status, 400, `${url}: ${response.text}`);
            assert.equal(response.body.success, false);
        }
    });

    test("gets expenses and distinguishes invalid IDs from missing records", async () => {
        const expense = await seedExpense();
        const found = await request(app)
            .get(`/api/expenses/${expense._id}`)
            .set(auth(ownerToken));
        const invalid = await request(app)
            .get("/api/expenses/not-an-object-id")
            .set(auth(ownerToken));
        const missing = await request(app)
            .get(`/api/expenses/${new mongoose.Types.ObjectId()}`)
            .set(auth(ownerToken));

        assert.equal(found.status, 200, found.text);
        assert.equal(found.body.data._id, expense._id.toString());
        assert.equal(invalid.status, 400, invalid.text);
        assert.equal(missing.status, 404, missing.text);
    });

    test("supports partial updates and attributes updatedBy to the owner", async () => {
        const expense = await seedExpense();
        const response = await request(app)
            .patch(`/api/expenses/${expense._id}`)
            .set(auth(ownerToken))
            .send({ amount: "13.40", description: "  Updated purchase  " });

        assert.equal(response.status, 200, response.text);
        assert.equal(response.body.data.amount, "13.40");
        assert.equal(response.body.data.description, "Updated purchase");
        assert.equal(response.body.data.updatedBy.toString(), ownerId.toString());
        assert.equal(response.body.data.category, "Ingredients");
    });

    test("rejects empty, protected and invalid update bodies", async () => {
        const expense = await seedExpense();
        const invalidBodies = [
            {},
            { createdBy: ownerId.toString() },
            { updatedBy: ownerId.toString() },
            { isVoided: true },
            { voidReason: "Client-supplied" },
            { amount: 2.5 },
            { amount: "0" },
            { amount: "2.001" },
            { category: "Custom" },
            { expenseDate: "not-a-date" },
            { paymentMethod: "Cheque" },
        ];

        for (const body of invalidBodies) {
            const response = await request(app)
                .patch(`/api/expenses/${expense._id}`)
                .set(auth(ownerToken))
                .send(body);
            assert.equal(response.status, 400, response.text);
        }
    });

    test("voids expenses with a trimmed reason and preserves financial history", async () => {
        const expense = await seedExpense({ amount: "123456789.12" });
        const response = await request(app)
            .patch(`/api/expenses/${expense._id}/void`)
            .set(auth(ownerToken))
            .send({ reason: "  Duplicate receipt  " });

        assert.equal(response.status, 200, response.text);
        assert.equal(response.body.data.isVoided, true);
        assert.equal(response.body.data.voidReason, "Duplicate receipt");
        assert.equal(response.body.data.amount, "123456789.12");

        const persisted = await Expense.findById(expense._id);
        assert.ok(persisted);
        assert.equal(persisted.amount.toString(), "123456789.12");
        assert.equal(persisted.isVoided, true);
    });

    test("requires a non-empty void reason and rejects unexpected void fields", async () => {
        const expense = await seedExpense();
        const invalidBodies = [
            {},
            { reason: "" },
            { reason: "   " },
            { reason: "Valid reason", voidReason: "Other" },
            { reason: "Valid reason", isVoided: false },
        ];

        for (const body of invalidBodies) {
            const response = await request(app)
                .patch(`/api/expenses/${expense._id}/void`)
                .set(auth(ownerToken))
                .send(body);
            assert.equal(response.status, 400, response.text);
        }
    });

    test("rejects repeated voids and edits to voided expenses without removing history", async () => {
        const expense = await seedExpense({ amount: "99.99" });
        const voided = await request(app)
            .patch(`/api/expenses/${expense._id}/void`)
            .set(auth(ownerToken))
            .send({ reason: "Duplicate" });
        const repeatedVoid = await request(app)
            .patch(`/api/expenses/${expense._id}/void`)
            .set(auth(ownerToken))
            .send({ reason: "Another reason" });
        const update = await request(app)
            .patch(`/api/expenses/${expense._id}`)
            .set(auth(ownerToken))
            .send({ description: "Updated after void" });
        const attemptedUnvoid = await request(app)
            .patch(`/api/expenses/${expense._id}`)
            .set(auth(ownerToken))
            .send({ isVoided: false });

        assert.equal(voided.status, 200, voided.text);
        assert.equal(repeatedVoid.status, 409, repeatedVoid.text);
        assert.equal(update.status, 409, update.text);
        assert.equal(attemptedUnvoid.status, 400, attemptedUnvoid.text);

        const persisted = await Expense.findById(expense._id);
        assert.ok(persisted);
        assert.equal(persisted.isVoided, true);
        assert.equal(persisted.amount.toString(), "99.99");
        assert.equal(persisted.voidReason, "Duplicate");
    });

    test("summarizes precise Decimal128 totals by category and UTC month, excluding voided expenses", async () => {
        await seedExpense({
            amount: "0.10",
            category: "Ingredients",
            expenseDate: new Date("2026-01-15T12:00:00.000Z"),
        });
        await seedExpense({
            amount: "0.20",
            category: "Ingredients",
            expenseDate: new Date("2026-01-20T12:00:00.000Z"),
        });
        await seedExpense({
            amount: "1.25",
            category: "Packaging",
            expenseDate: new Date("2026-02-01T00:00:00.000Z"),
        });
        const voided = await seedExpense({
            amount: "100.00",
            category: "Other",
            expenseDate: new Date("2026-02-15T00:00:00.000Z"),
            isVoided: true,
            voidReason: "Excluded from summaries",
        });

        const response = await request(app)
            .get("/api/expenses/summary")
            .set(auth(ownerToken));

        assert.equal(response.status, 200, response.text);
        assert.deepEqual(response.body.data, {
            totalAmount: "1.55",
            expenseCount: 3,
            categoryBreakdown: [
                {
                    category: "Ingredients",
                    expenseCount: 2,
                    totalAmount: "0.30",
                },
                {
                    category: "Packaging",
                    expenseCount: 1,
                    totalAmount: "1.25",
                },
            ],
            monthlyBreakdown: [
                {
                    month: "2026-02",
                    expenseCount: 1,
                    totalAmount: "1.25",
                },
                {
                    month: "2026-01",
                    expenseCount: 2,
                    totalAmount: "0.30",
                },
            ],
        });
        assert.ok(await Expense.findById(voided._id));
    });

    test("applies inclusive date filters to expense summaries", async () => {
        await seedExpense({
            amount: "1.10",
            expenseDate: new Date("2026-01-31T23:59:59.999Z"),
        });
        await seedExpense({
            amount: "2.20",
            expenseDate: new Date("2026-02-01T00:00:00.000Z"),
        });

        const response = await request(app)
            .get("/api/expenses/summary?from=2026-01-31&to=2026-01-31")
            .set(auth(ownerToken));

        assert.equal(response.status, 200, response.text);
        assert.equal(response.body.data.totalAmount, "1.10");
        assert.equal(response.body.data.expenseCount, 1);
        assert.deepEqual(response.body.data.monthlyBreakdown, [
            {
                month: "2026-01",
                expenseCount: 1,
                totalAmount: "1.10",
            },
        ]);
    });

    test("filters expense summaries by category and excludes voided expenses", async () => {
        await seedExpense({
            amount: "0.10",
            category: "Ingredients",
            expenseDate: new Date("2026-01-15T12:00:00.000Z"),
        });
        await seedExpense({
            amount: "0.20",
            category: "Ingredients",
            expenseDate: new Date("2026-01-20T12:00:00.000Z"),
        });
        await seedExpense({
            amount: "1.25",
            category: "Packaging",
            expenseDate: new Date("2026-02-01T00:00:00.000Z"),
        });
        await seedExpense({
            amount: "100.00",
            category: "Ingredients",
            expenseDate: new Date("2026-02-15T00:00:00.000Z"),
            isVoided: true,
            voidReason: "Excluded from summaries",
        });

        const response = await request(app)
            .get("/api/expenses/summary?category=Ingredients")
            .set(auth(ownerToken));

        assert.equal(response.status, 200, response.text);
        assert.deepEqual(response.body.data, {
            totalAmount: "0.30",
            expenseCount: 2,
            categoryBreakdown: [
                {
                    category: "Ingredients",
                    expenseCount: 2,
                    totalAmount: "0.30",
                },
            ],
            monthlyBreakdown: [
                {
                    month: "2026-01",
                    expenseCount: 2,
                    totalAmount: "0.30",
                },
            ],
        });
    });

    test("combines date and category filters for all summary breakdowns", async () => {
        await seedExpense({
            amount: "0.10",
            category: "Packaging",
            expenseDate: new Date("2026-02-01T00:00:00.000Z"),
        });
        await seedExpense({
            amount: "1.20",
            category: "Packaging",
            expenseDate: new Date("2026-02-28T23:59:59.999Z"),
        });
        await seedExpense({
            amount: "5.00",
            category: "Ingredients",
            expenseDate: new Date("2026-02-15T12:00:00.000Z"),
        });
        await seedExpense({
            amount: "2.00",
            category: "Packaging",
            expenseDate: new Date("2026-01-31T23:59:59.999Z"),
        });
        await seedExpense({
            amount: "100.00",
            category: "Packaging",
            expenseDate: new Date("2026-02-15T12:00:00.000Z"),
            isVoided: true,
            voidReason: "Excluded from summaries",
        });

        const response = await request(app)
            .get(
                "/api/expenses/summary?from=2026-02-01&to=2026-02-28" +
                "&category=Packaging"
            )
            .set(auth(ownerToken));

        assert.equal(response.status, 200, response.text);
        assert.deepEqual(response.body.data, {
            totalAmount: "1.30",
            expenseCount: 2,
            categoryBreakdown: [
                {
                    category: "Packaging",
                    expenseCount: 2,
                    totalAmount: "1.30",
                },
            ],
            monthlyBreakdown: [
                {
                    month: "2026-02",
                    expenseCount: 2,
                    totalAmount: "1.30",
                },
            ],
        });
    });

    test("rejects invalid and duplicate summary category filters", async () => {
        const invalidCategory = await request(app)
            .get("/api/expenses/summary?category=Unknown")
            .set(auth(ownerToken));
        const duplicateCategory = await request(app)
            .get(
                "/api/expenses/summary?category=Ingredients" +
                "&category=Packaging"
            )
            .set(auth(ownerToken));

        assert.equal(invalidCategory.status, 400, invalidCategory.text);
        assert.equal(invalidCategory.body.code, "INVALID_CATEGORY");
        assert.equal(duplicateCategory.status, 400, duplicateCategory.text);
        assert.equal(duplicateCategory.body.code, "INVALID_QUERY");
    });

    test("returns the existing empty-summary structure when filters match no expenses", async () => {
        const response = await request(app)
            .get(
                "/api/expenses/summary?from=2026-01-01&to=2026-01-31" +
                "&category=Other"
            )
            .set(auth(ownerToken));

        assert.equal(response.status, 200, response.text);
        assert.deepEqual(response.body.data, {
            totalAmount: "0.00",
            expenseCount: 0,
            categoryBreakdown: [],
            monthlyBreakdown: [],
        });
    });

    test("returns zero totals and empty breakdowns for an empty summary", async () => {
        const response = await request(app)
            .get("/api/expenses/summary")
            .set(auth(ownerToken));

        assert.equal(response.status, 200, response.text);
        assert.deepEqual(response.body.data, {
            totalAmount: "0.00",
            expenseCount: 0,
            categoryBreakdown: [],
            monthlyBreakdown: [],
        });
    });

    test("allows exactly one concurrent void request to succeed", async () => {
        const expense = await seedExpense({ amount: "45.67" });
        const results = await Promise.all([
            request(app)
                .patch(`/api/expenses/${expense._id}/void`)
                .set(auth(ownerToken))
                .send({ reason: "Concurrent attempt A" }),
            request(app)
                .patch(`/api/expenses/${expense._id}/void`)
                .set(auth(ownerToken))
                .send({ reason: "Concurrent attempt B" }),
        ]);

        assert.deepEqual(
            results.map((response) => response.status).sort(),
            [200, 409]
        );

        const persisted = await Expense.findById(expense._id);
        assert.ok(persisted);
        assert.equal(persisted.isVoided, true);
        assert.ok([
            "Concurrent attempt A",
            "Concurrent attempt B",
        ].includes(persisted.voidReason));
        assert.equal(persisted.amount.toString(), "45.67");
    });
});
