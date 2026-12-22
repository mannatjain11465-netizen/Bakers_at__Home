import mongoose from "mongoose";
import Expense from "../models/Expense.js";

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const positiveIntegerPattern = /^[1-9]\d*$/;
const objectIdPattern = /^[0-9a-fA-F]{24}$/;
const dateOnlyPattern = /^(\d{4})-(\d{2})-(\d{2})$/;
const isoDateTimePattern =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;
const amountPattern = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/;
const MAX_AMOUNT_IN_MINOR_UNITS = 99_999_999_999n;
const createAndUpdateFields = new Set([
    "expenseDate",
    "amount",
    "category",
    "description",
    "vendor",
    "paymentMethod",
]);
const listQueryFields = new Set(["from", "to", "category", "page", "limit"]);
const summaryQueryFields = new Set(["from", "to", "category"]);
const voidBodyFields = new Set(["reason"]);
const categories = new Set(Expense.schema.path("category").enumValues);
const paymentMethods = new Set(Expense.schema.path("paymentMethod").enumValues);

export class ExpenseServiceError extends Error {
    constructor(statusCode, message, code) {
        super(message);
        this.name = "ExpenseServiceError";
        this.statusCode = statusCode;
        this.code = code;
    }
}

const fail = (statusCode, message, code) => {
    throw new ExpenseServiceError(statusCode, message, code);
};

const isPlainObject = (value) =>
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
        Object.getPrototypeOf(value) === null);

const parseActorId = (actorId) => {
    const normalizedId = actorId?.toString();
    if (!normalizedId || !objectIdPattern.test(normalizedId)) {
        fail(401, "Authenticated owner is required.", "OWNER_REQUIRED");
    }

    return new mongoose.Types.ObjectId(normalizedId);
};

const validateRequestBody = (body, allowedFields, { allowEmpty = false } = {}) => {
    if (!isPlainObject(body)) {
        fail(400, "Request body must be a JSON object.", "INVALID_BODY");
    }

    const unexpectedField = Object.keys(body).find(
        (field) => !allowedFields.has(field)
    );
    if (unexpectedField) {
        fail(
            400,
            `Field '${unexpectedField}' is not allowed.`,
            "UNEXPECTED_FIELD"
        );
    }

    if (!allowEmpty && Object.keys(body).length === 0) {
        fail(400, "At least one editable field is required.", "EMPTY_BODY");
    }
};

const parseCalendarDate = (yearText, monthText, dayText, name) => {
    const year = Number(yearText);
    const month = Number(monthText);
    const day = Number(dayText);
    const leapYear =
        year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const daysInMonth = [
        31,
        leapYear ? 29 : 28,
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ][month - 1];

    if (
        month < 1 ||
        month > 12 ||
        day < 1 ||
        day > daysInMonth
    ) {
        fail(400, `${name} must be a valid date.`, "INVALID_DATE");
    }

    return { year, month, day };
};

const parseExpenseDate = (value, name) => {
    if (typeof value !== "string") {
        fail(400, `${name} must be an ISO-8601 date or timestamp.`, "INVALID_DATE");
    }

    const dateMatch = dateOnlyPattern.exec(value);
    if (dateMatch) {
        parseCalendarDate(dateMatch[1], dateMatch[2], dateMatch[3], name);
        return new Date(`${value}T00:00:00.000Z`);
    }

    const timestampMatch = isoDateTimePattern.exec(value);
    if (!timestampMatch) {
        fail(
            400,
            `${name} must be an ISO-8601 date or timezone-qualified timestamp.`,
            "INVALID_DATE"
        );
    }

    const [, year, month, day, hour, minute, second] = timestampMatch;
    parseCalendarDate(year, month, day, name);
    if (
        Number(hour) > 23 ||
        Number(minute) > 59 ||
        Number(second) > 59 ||
        !Number.isFinite(Date.parse(value))
    ) {
        fail(400, `${name} must be a valid ISO-8601 timestamp.`, "INVALID_DATE");
    }

    return new Date(value);
};

const parseDateFilter = (value, name, isUpperBound) => {
    const date = parseExpenseDate(value, name);

    // Date-only bounds include the full UTC day; timestamps are exact and inclusive.
    if (isUpperBound && dateOnlyPattern.test(value)) {
        date.setUTCHours(23, 59, 59, 999);
    }

    return date;
};

const parseAmount = (value) => {
    if (typeof value !== "string" || !amountPattern.test(value)) {
        fail(
            400,
            "amount must be a positive decimal string with at most 2 decimal places and no more than 999999999.99.",
            "INVALID_AMOUNT"
        );
    }

    const [whole, fraction = ""] = value.split(".");
    const minorUnits =
        BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0") || "0");
    if (minorUnits <= 0n || minorUnits > MAX_AMOUNT_IN_MINOR_UNITS) {
        fail(
            400,
            "amount must be greater than zero and no more than 999999999.99.",
            "INVALID_AMOUNT"
        );
    }

    return value;
};

const parseCategory = (value) => {
    if (typeof value !== "string" || !categories.has(value.trim())) {
        fail(400, "category is invalid.", "INVALID_CATEGORY");
    }

    return value.trim();
};

const parseDescription = (value) => {
    if (typeof value !== "string" || value.trim().length === 0) {
        fail(400, "description is required and cannot be empty.", "INVALID_DESCRIPTION");
    }

    return value.trim();
};

const parseVendor = (value) => {
    if (typeof value !== "string") {
        fail(400, "vendor must be a string.", "INVALID_VENDOR");
    }

    return value.trim();
};

const parsePaymentMethod = (value) => {
    if (typeof value !== "string" || !paymentMethods.has(value)) {
        fail(400, "paymentMethod is invalid.", "INVALID_PAYMENT_METHOD");
    }

    return value;
};

const normalizeFields = (body, { partial = false } = {}) => {
    const fields = {};

    if (!partial || Object.hasOwn(body, "expenseDate")) {
        fields.expenseDate = parseExpenseDate(body.expenseDate, "expenseDate");
    }
    if (!partial || Object.hasOwn(body, "amount")) {
        fields.amount = parseAmount(body.amount);
    }
    if (!partial || Object.hasOwn(body, "category")) {
        fields.category = parseCategory(body.category);
    }
    if (!partial || Object.hasOwn(body, "description")) {
        fields.description = parseDescription(body.description);
    }
    if (Object.hasOwn(body, "vendor")) {
        fields.vendor = parseVendor(body.vendor);
    }
    if (!partial || Object.hasOwn(body, "paymentMethod")) {
        fields.paymentMethod = parsePaymentMethod(body.paymentMethod);
    }

    return fields;
};

const parsePagination = (query) => {
    const parsePositiveInteger = (value, name, defaultValue) => {
        if (value === undefined) return defaultValue;
        if (typeof value !== "string" || !positiveIntegerPattern.test(value)) {
            fail(400, `${name} must be a positive integer string.`, "INVALID_PAGINATION");
        }

        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed)) {
            fail(400, `${name} is outside the supported range.`, "INVALID_PAGINATION");
        }

        return parsed;
    };

    const page = parsePositiveInteger(query.page, "page", DEFAULT_PAGE);
    const limit = parsePositiveInteger(query.limit, "limit", DEFAULT_LIMIT);
    if (limit > MAX_LIMIT) {
        fail(400, `limit cannot exceed ${MAX_LIMIT}.`, "INVALID_PAGINATION");
    }
    if ((page - 1) > Math.floor(Number.MAX_SAFE_INTEGER / limit)) {
        fail(400, "page is outside the supported range.", "INVALID_PAGINATION");
    }

    return { page, limit };
};

const parseFilters = (query, allowedFields) => {
    for (const [key, value] of Object.entries(query)) {
        if (!allowedFields.has(key)) {
            fail(400, `Query parameter '${key}' is not allowed.`, "INVALID_QUERY");
        }
        if (typeof value !== "string") {
            fail(
                400,
                `Query parameter '${key}' must appear only once.`,
                "INVALID_QUERY"
            );
        }
    }

    const from = query.from === undefined
        ? undefined
        : parseDateFilter(query.from, "from", false);
    const to = query.to === undefined
        ? undefined
        : parseDateFilter(query.to, "to", true);

    if (from && to && from > to) {
        fail(400, "from must be earlier than or equal to to.", "INVALID_DATE_RANGE");
    }

    return { from, to };
};

const createMongoFilter = ({ from, to, category, includeVoided = true }) => {
    const filter = {};

    if (!includeVoided) {
        filter.isVoided = { $ne: true };
    }
    if (category) filter.category = category;
    if (from || to) {
        filter.expenseDate = {};
        if (from) filter.expenseDate.$gte = from;
        if (to) filter.expenseDate.$lte = to;
    }

    return filter;
};

const getExpenseState = async (expenseId) =>
    Expense.findById(expenseId).select("_id isVoided").lean();

export const createExpense = async ({ body, ownerId }) => {
    validateRequestBody(body, createAndUpdateFields, { allowEmpty: true });
    const fields = normalizeFields(body);
    const createdBy = parseActorId(ownerId);

    const expense = new Expense({
        ...fields,
        createdBy,
    });
    await expense.save();
    return expense;
};

export const listExpenses = async ({ query = {} } = {}) => {
    const filters = parseFilters(query, listQueryFields);
    const pagination = parsePagination(query);
    const category = query.category === undefined
        ? undefined
        : parseCategory(query.category);
    const expenses = await Expense.find(
        createMongoFilter({ ...filters, category })
    )
        .sort({ expenseDate: -1, _id: -1 })
        .skip((pagination.page - 1) * pagination.limit)
        .limit(pagination.limit + 1);

    const hasMore = expenses.length > pagination.limit;
    if (hasMore) expenses.pop();

    return {
        data: expenses,
        pagination: {
            ...pagination,
            hasMore,
            nextPage: hasMore ? pagination.page + 1 : null,
        },
    };
};

export const getExpenseById = async ({ id }) => {
    if (typeof id !== "string" || !objectIdPattern.test(id)) {
        fail(400, "Invalid expense ID.", "INVALID_EXPENSE_ID");
    }

    const expense = await Expense.findById(id);
    if (!expense) {
        fail(404, "Expense not found.", "EXPENSE_NOT_FOUND");
    }

    return expense;
};

export const updateExpense = async ({ id, body, ownerId }) => {
    if (typeof id !== "string" || !objectIdPattern.test(id)) {
        fail(400, "Invalid expense ID.", "INVALID_EXPENSE_ID");
    }

    validateRequestBody(body, createAndUpdateFields);
    const fields = normalizeFields(body, { partial: true });
    const updatedBy = parseActorId(ownerId);

    const expense = await Expense.findOneAndUpdate(
        { _id: id, isVoided: false },
        { $set: { ...fields, updatedBy } },
        { returnDocument: "after", runValidators: true }
    );

    if (expense) return expense;

    const existingExpense = await getExpenseState(id);
    if (!existingExpense) {
        fail(404, "Expense not found.", "EXPENSE_NOT_FOUND");
    }
    if (existingExpense.isVoided) {
        fail(409, "Voided expenses cannot be edited.", "EXPENSE_ALREADY_VOIDED");
    }

    fail(409, "Expense could not be updated; retry the request.", "EXPENSE_UPDATE_CONFLICT");
};

export const voidExpense = async ({ id, body, ownerId }) => {
    if (typeof id !== "string" || !objectIdPattern.test(id)) {
        fail(400, "Invalid expense ID.", "INVALID_EXPENSE_ID");
    }

    validateRequestBody(body, voidBodyFields);
    const { reason } = body;
    if (typeof reason !== "string" || reason.trim().length === 0) {
        fail(400, "A non-empty void reason is required.", "INVALID_VOID_REASON");
    }

    const updatedBy = parseActorId(ownerId);
    const expense = await Expense.findOneAndUpdate(
        { _id: id, isVoided: false },
        {
            $set: {
                isVoided: true,
                voidReason: reason.trim(),
                updatedBy,
            },
        },
        { returnDocument: "after", runValidators: true }
    );

    if (expense) return expense;

    const existingExpense = await getExpenseState(id);
    if (!existingExpense) {
        fail(404, "Expense not found.", "EXPENSE_NOT_FOUND");
    }
    if (existingExpense.isVoided) {
        fail(409, "Expense has already been voided.", "EXPENSE_ALREADY_VOIDED");
    }

    fail(409, "Expense could not be voided; retry the request.", "EXPENSE_VOID_CONFLICT");
};

const decimalString = (value) =>
    value == null ? "0.00" : value.toString();

export const getExpenseSummary = async ({ query = {} } = {}) => {
    const filters = parseFilters(query, summaryQueryFields);
    const category = query.category === undefined
        ? undefined
        : parseCategory(query.category);
    const [summary = {
        totals: [],
        categories: [],
        months: [],
    }] = await Expense.aggregate([
        {
            $match: createMongoFilter({
                ...filters,
                ...(category === undefined ? {} : { category }),
                includeVoided: false,
            }),
        },
        {
            $facet: {
                totals: [
                    {
                        $group: {
                            _id: null,
                            expenseCount: { $sum: 1 },
                            totalAmount: { $sum: "$amount" },
                        },
                    },
                ],
                categories: [
                    {
                        $group: {
                            _id: "$category",
                            expenseCount: { $sum: 1 },
                            totalAmount: { $sum: "$amount" },
                        },
                    },
                    { $sort: { _id: 1 } },
                ],
                months: [
                    {
                        $group: {
                            _id: {
                                $dateToString: {
                                    format: "%Y-%m",
                                    date: "$expenseDate",
                                    timezone: "UTC",
                                },
                            },
                            expenseCount: { $sum: 1 },
                            totalAmount: { $sum: "$amount" },
                        },
                    },
                    { $sort: { _id: -1 } },
                ],
            },
        },
    ]);

    const totals = summary.totals[0];
    return {
        totalAmount: decimalString(totals?.totalAmount),
        expenseCount: totals?.expenseCount ?? 0,
        categoryBreakdown: summary.categories.map((item) => ({
            category: item._id,
            expenseCount: item.expenseCount,
            totalAmount: decimalString(item.totalAmount),
        })),
        monthlyBreakdown: summary.months.map((item) => ({
            month: item._id,
            expenseCount: item.expenseCount,
            totalAmount: decimalString(item.totalAmount),
        })),
    };
};
