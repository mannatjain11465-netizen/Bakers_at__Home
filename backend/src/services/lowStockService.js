import Ingredient from "../models/Ingredient.js";

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
const MAX_STOCK_MAGNITUDE = MAX_SAFE_INTEGER / 1000;
const positiveIntegerPattern = /^[1-9]\d*$/;
const allowedQueryParameters = new Set(["page", "limit", "unit", "category"]);
const allowedUnits = new Set(["g", "ml", "pcs"]);

export class LowStockError extends Error {
    constructor(statusCode, message, code) {
        super(message);
        this.name = "LowStockError";
        this.statusCode = statusCode;
        this.code = code;
    }
}

const fail = (statusCode, message, code) => {
    throw new LowStockError(statusCode, message, code);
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

const parseQuery = (query) => {
    for (const [key, value] of Object.entries(query)) {
        if (!allowedQueryParameters.has(key)) {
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

    if (query.unit !== undefined && !allowedUnits.has(query.unit)) {
        fail(400, "unit must be 'g', 'ml', or 'pcs'.", "INVALID_UNIT");
    }

    let category;
    if (query.category !== undefined) {
        category = query.category.trim();
        if (category.length === 0) {
            fail(400, "category must be a non-empty string.", "INVALID_CATEGORY");
        }
    }

    return {
        page,
        limit,
        unit: query.unit,
        category,
    };
};

const toMilliunits = (value) => {
    if (
        !Number.isFinite(value) ||
        value < 0 ||
        value > MAX_STOCK_MAGNITUDE
    ) {
        throw new Error("Stored Ingredient stock is outside the supported range.");
    }

    const milliunits = Math.round(value * 1000);
    if (
        !Number.isSafeInteger(milliunits) ||
        milliunits / 1000 !== value
    ) {
        throw new Error("Stored Ingredient stock is not exactly representable in milli-units.");
    }

    return BigInt(milliunits);
};

const formatMilliunits = (milliunits) => {
    const whole = milliunits / 1000n;
    const fractional = (milliunits % 1000n)
        .toString()
        .padStart(3, "0")
        .replace(/0+$/, "");

    return fractional ? `${whole}.${fractional}` : whole.toString();
};

const serializeIngredient = (ingredient) => {
    const currentMilliunits = toMilliunits(ingredient.currentStock);
    const minimumMilliunits = toMilliunits(ingredient.minimumStock);
    const shortageMilliunits = minimumMilliunits > currentMilliunits
        ? minimumMilliunits - currentMilliunits
        : 0n;

    return {
        _id: ingredient._id.toString(),
        name: ingredient.name,
        category: ingredient.category,
        unit: ingredient.unit,
        currentStock: formatMilliunits(currentMilliunits),
        minimumStock: formatMilliunits(minimumMilliunits),
        shortage: formatMilliunits(shortageMilliunits),
    };
};

export const getLowStockIngredients = async ({ query = {} } = {}) => {
    const filters = parseQuery(query);
    const mongoFilter = {
        isActive: true,
        minimumStock: { $gt: 0 },
        $expr: {
            $lte: ["$currentStock", "$minimumStock"],
        },
    };

    if (filters.unit) mongoFilter.unit = filters.unit;
    if (filters.category) mongoFilter.category = filters.category;

    const ingredients = await Ingredient.find(mongoFilter)
        .select("_id name category unit currentStock minimumStock")
        .sort({ name: 1, _id: 1 })
        .collation({ locale: "en", strength: 2 })
        .skip((filters.page - 1) * filters.limit)
        .limit(filters.limit + 1);

    const hasMore = ingredients.length > filters.limit;
    if (hasMore) ingredients.pop();

    const pagination = {
        page: filters.page,
        limit: filters.limit,
        hasMore,
    };
    if (hasMore) pagination.nextPage = filters.page + 1;

    return {
        data: ingredients.map(serializeIngredient),
        pagination,
    };
};
