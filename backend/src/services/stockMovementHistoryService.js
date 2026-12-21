import mongoose from "mongoose";
import StockMovement from "../models/StockMovement.js";
import {
    serializeStockMovement,
} from "./stockMovementService.js";

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const objectIdPattern = /^[0-9a-fA-F]{24}$/;
const positiveIntegerPattern = /^[1-9]\d*$/;
const isoDateTimePattern =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;
const allowedQueryParameters = new Set([
    "page",
    "limit",
    "type",
    "ingredientId",
    "performerId",
    "from",
    "to",
]);
const movementTypes = new Set(["IN", "OUT", "ADJUSTMENT"]);

export class StockMovementHistoryError extends Error {
    constructor(statusCode, message, code) {
        super(message);
        this.name = "StockMovementHistoryError";
        this.statusCode = statusCode;
        this.code = code;
    }
}

const fail = (statusCode, message, code) => {
    throw new StockMovementHistoryError(statusCode, message, code);
};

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

const parseDate = (value, name) => {
    if (value === undefined) return undefined;

    if (typeof value !== "string") {
        fail(400, `${name} must be an ISO-8601 timestamp.`, "INVALID_DATE");
    }

    const match = isoDateTimePattern.exec(value);
    if (!match) {
        fail(400, `${name} must be an ISO-8601 timestamp with a timezone.`, "INVALID_DATE");
    }

    const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
    const year = Number(yearText);
    const month = Number(monthText);
    const day = Number(dayText);
    const hour = Number(hourText);
    const minute = Number(minuteText);
    const second = Number(secondText);
    const isLeapYear =
        year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const daysInMonth = [
        31,
        isLeapYear ? 29 : 28,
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
        day > daysInMonth ||
        hour > 23 ||
        minute > 59 ||
        second > 59 ||
        !Number.isFinite(Date.parse(value))
    ) {
        fail(400, `${name} must be a valid ISO-8601 timestamp.`, "INVALID_DATE");
    }

    return new Date(value);
};

const parseQuery = (query, nestedIngredientId) => {
    if (nestedIngredientId !== undefined && !objectIdPattern.test(nestedIngredientId)) {
        fail(400, "Invalid ingredient ID.", "INVALID_INGREDIENT_ID");
    }

    const allowedParameters = new Set(allowedQueryParameters);
    if (nestedIngredientId !== undefined) {
        allowedParameters.delete("ingredientId");
    }

    for (const [key, value] of Object.entries(query)) {
        if (!allowedParameters.has(key)) {
            fail(400, `Query parameter '${key}' is not allowed.`, "INVALID_QUERY");
        }
        if (typeof value !== "string") {
            fail(400, `Query parameter '${key}' must appear only once.`, "INVALID_QUERY");
        }
    }

    const page = parsePositiveInteger(query.page, "page", DEFAULT_PAGE);
    const limit = parsePositiveInteger(query.limit, "limit", DEFAULT_LIMIT);

    if (limit > MAX_LIMIT) {
        fail(400, `limit cannot exceed ${MAX_LIMIT}.`, "INVALID_PAGINATION");
    }
    if (
        page === MAX_SAFE_INTEGER ||
        (page - 1) > Math.floor(MAX_SAFE_INTEGER / limit)
    ) {
        fail(400, "page is outside the supported range.", "INVALID_PAGINATION");
    }

    if (query.type !== undefined && !movementTypes.has(query.type)) {
        fail(400, "type must be IN, OUT, or ADJUSTMENT.", "INVALID_TYPE");
    }

    const ingredientId = nestedIngredientId ?? query.ingredientId;
    if (ingredientId !== undefined && !objectIdPattern.test(ingredientId)) {
        fail(400, "ingredientId must be a valid ObjectId.", "INVALID_INGREDIENT_ID");
    }

    if (query.performerId !== undefined && !objectIdPattern.test(query.performerId)) {
        fail(400, "performerId must be a valid ObjectId.", "INVALID_PERFORMER_ID");
    }

    const from = parseDate(query.from, "from");
    const to = parseDate(query.to, "to");
    if (from && to && from >= to) {
        fail(400, "from must be earlier than to.", "INVALID_DATE_RANGE");
    }

    return {
        page,
        limit,
        ingredientId,
        performerId: query.performerId,
        type: query.type,
        from,
        to,
    };
};

const populateReference = (path) => ({
    path,
    select: "name",
    transform: (document, id) => ({
        _id: id,
        name: document?.name ?? null,
    }),
});

const serializeHistoryMovement = (movement) => {
    const ingredient = movement.ingredient;
    const performedBy = movement.performedBy;
    const serialized = serializeStockMovement({
        ...movement.toObject(),
        ingredient: ingredient?._id ?? ingredient,
        performedBy: performedBy?._id ?? performedBy,
    });

    return {
        ...serialized,
        ingredient: {
            _id: serialized.ingredient,
            name: ingredient?.name ?? null,
        },
        performedBy: {
            _id: serialized.performedBy,
            name: performedBy?.name ?? null,
        },
    };
};

export const getStockMovementHistory = async ({
    query = {},
    nestedIngredientId,
}) => {
    const filters = parseQuery(query, nestedIngredientId);
    const mongoFilter = {};

    if (filters.ingredientId) {
        mongoFilter.ingredient = new mongoose.Types.ObjectId(filters.ingredientId);
    }
    if (filters.performerId) {
        mongoFilter.performedBy = new mongoose.Types.ObjectId(filters.performerId);
    }
    if (filters.type) {
        mongoFilter.type = filters.type;
    }
    if (filters.from || filters.to) {
        mongoFilter.createdAt = {};
        if (filters.from) mongoFilter.createdAt.$gte = filters.from;
        if (filters.to) mongoFilter.createdAt.$lt = filters.to;
    }

    const movements = await StockMovement.find(mongoFilter)
        .select("ingredient type quantity unit previousStock newStock reason performedBy createdAt")
        .sort({ createdAt: -1, _id: -1 })
        .skip((filters.page - 1) * filters.limit)
        .limit(filters.limit + 1)
        .populate(populateReference("ingredient"))
        .populate(populateReference("performedBy"));

    const hasMore = movements.length > filters.limit;
    if (hasMore) movements.pop();

    return {
        data: movements.map(serializeHistoryMovement),
        pagination: {
            page: filters.page,
            limit: filters.limit,
            hasMore,
            nextPage: hasMore ? filters.page + 1 : null,
        },
    };
};
