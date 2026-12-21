import { createHash } from "node:crypto";
import mongoose from "mongoose";
import Ingredient from "../models/Ingredient.js";
import ProductionConsumption from "../models/ProductionConsumption.js";
import StockMovement from "../models/StockMovement.js";
import { acquireOrderCoordinationWrite } from "./orderCoordinationService.js";

const MAX_SAFE_MILLIUNITS = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_STOCK_MAGNITUDE = Number.MAX_SAFE_INTEGER / 1000;
const MAX_TRANSACTION_ATTEMPTS = 3;
const MAX_COMMIT_ATTEMPTS = 3;
const MAX_QUANTITY_LENGTH = 32;
const TRANSACTION_UNAVAILABLE_MESSAGE =
    "Stock transaction is unavailable; no non-transactional fallback was attempted.";
const UNKNOWN_TRANSACTION_OUTCOME_MESSAGE =
    "Transaction outcome is unknown. Retry using the SAME Idempotency-Key; do not generate a new key.";
const COMMITTED_RESULT_UNAVAILABLE_MESSAGE =
    "Production consumption was committed, but its result could not be retrieved. Retry using the SAME Idempotency-Key; do not generate a new key.";

const decimalQuantityPattern = /^(?:0|[1-9]\d*)(?:\.\d{1,3})?$/;
const wholeQuantityPattern = /^[1-9]\d*$/;
const objectIdPattern = /^[0-9a-f]{24}$/i;
const allowedInputFields = new Set([
    "orderId",
    "performedBy",
    "reason",
    "items",
    "idempotencyKey",
]);
const allowedItemFields = new Set(["ingredientId", "quantity"]);

export class ProductionConsumptionError extends Error {
    constructor(statusCode, message, code, cause) {
        super(message);
        this.name = "ProductionConsumptionError";
        this.statusCode = statusCode;
        this.code = code;
        if (cause !== undefined) this.cause = cause;
    }
}

class ConcurrentStockError extends Error {
    constructor() {
        super("Ingredient stock changed during production consumption.");
        this.name = "ConcurrentStockError";
    }
}

const fail = (statusCode, message, code) => {
    throw new ProductionConsumptionError(statusCode, message, code);
};

const isPlainObject = (value) =>
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
        Object.getPrototypeOf(value) === null);

const normalizeObjectId = (value, message, code) => {
    const text =
        typeof value === "string"
            ? value
            : value instanceof mongoose.Types.ObjectId
                ? value.toString()
                : "";

    if (!objectIdPattern.test(text)) {
        fail(400, message, code);
    }

    return new mongoose.Types.ObjectId(text).toString();
};

const parseQuantity = (quantity, unit) => {
    if (typeof quantity !== "string") {
        fail(400, "quantity must be a decimal string.", "INVALID_QUANTITY");
    }
    if (quantity.length > MAX_QUANTITY_LENGTH) {
        fail(
            400,
            "quantity exceeds the supported stock range.",
            "UNSAFE_QUANTITY"
        );
    }

    if (unit === "pcs") {
        if (!wholeQuantityPattern.test(quantity)) {
            fail(
                400,
                "quantity must be a positive whole-number string for pcs.",
                "INVALID_QUANTITY"
            );
        }

        const milliunits = BigInt(quantity) * 1000n;
        if (milliunits > MAX_SAFE_MILLIUNITS) {
            fail(
                400,
                "quantity exceeds the supported stock range.",
                "UNSAFE_QUANTITY"
            );
        }

        return milliunits;
    }

    if (unit !== "g" && unit !== "ml") {
        fail(
            409,
            "Ingredient has an unsupported stock unit.",
            "INVALID_INGREDIENT_UNIT"
        );
    }
    if (!decimalQuantityPattern.test(quantity)) {
        fail(
            400,
            "quantity must be a positive decimal string with at most 3 decimal places.",
            "INVALID_QUANTITY"
        );
    }

    const [whole, fraction = ""] = quantity.split(".");
    const milliunits =
        BigInt(whole) * 1000n +
        BigInt(fraction.padEnd(3, "0") || "0");

    if (milliunits <= 0n) {
        fail(400, "quantity must be greater than zero.", "INVALID_QUANTITY");
    }
    if (milliunits > MAX_SAFE_MILLIUNITS) {
        fail(
            400,
            "quantity exceeds the supported stock range.",
            "UNSAFE_QUANTITY"
        );
    }

    return milliunits;
};

const numberToMilliunits = (value) => {
    if (
        !Number.isFinite(value) ||
        value < 0 ||
        value > MAX_STOCK_MAGNITUDE
    ) {
        return null;
    }

    const milliunits = Math.round(value * 1000);
    if (
        !Number.isSafeInteger(milliunits) ||
        milliunits / 1000 !== value
    ) {
        return null;
    }

    return BigInt(milliunits);
};

const milliunitsToNumber = (milliunits) => {
    if (milliunits < 0n || milliunits > MAX_SAFE_MILLIUNITS) {
        return null;
    }

    const value = Number(milliunits) / 1000;
    return numberToMilliunits(value) === milliunits ? value : null;
};

const formatMilliunits = (milliunits) => {
    const whole = milliunits / 1000n;
    const fractional = (milliunits % 1000n)
        .toString()
        .padStart(3, "0")
        .replace(/0+$/, "");

    return fractional ? `${whole}.${fractional}` : whole.toString();
};

const validateTopLevelInput = (input) => {
    if (!isPlainObject(input)) {
        fail(400, "Production consumption input must be an object.", "INVALID_INPUT");
    }

    const unexpectedField = Object.keys(input).find(
        (field) => !allowedInputFields.has(field)
    );
    if (unexpectedField) {
        fail(
            400,
            `Field '${unexpectedField}' is not allowed.`,
            "UNEXPECTED_FIELD"
        );
    }
};

const normalizeItemsInput = (items) => {
    if (!Array.isArray(items) || items.length === 0) {
        fail(
            400,
            "At least one ingredient item is required.",
            "INVALID_ITEMS"
        );
    }

    const seenIngredientIds = new Set();
    const normalizedItems = Array.from(items, (item) => {
        if (!isPlainObject(item)) {
            fail(400, "Each item must be an object.", "INVALID_ITEMS");
        }

        const unexpectedField = Object.keys(item).find(
            (field) => !allowedItemFields.has(field)
        );
        if (unexpectedField) {
            fail(
                400,
                `Item field '${unexpectedField}' is not allowed.`,
                "UNEXPECTED_ITEM_FIELD"
            );
        }

        const ingredientId = normalizeObjectId(
            item.ingredientId,
            "Invalid ingredient ID.",
            "INVALID_INGREDIENT_ID"
        );
        if (seenIngredientIds.has(ingredientId)) {
            fail(
                400,
                "An ingredient may appear only once in a production consumption.",
                "DUPLICATE_INGREDIENT"
            );
        }
        seenIngredientIds.add(ingredientId);

        if (typeof item.quantity !== "string") {
            fail(
                400,
                "quantity must be a positive decimal string with at most 3 decimal places.",
                "INVALID_QUANTITY"
            );
        }
        if (item.quantity.length > MAX_QUANTITY_LENGTH) {
            fail(
                400,
                "quantity exceeds the supported stock range.",
                "UNSAFE_QUANTITY"
            );
        }

        return {
            ingredientId,
            inputQuantity: item.quantity,
        };
    });

    return normalizedItems.sort((left, right) =>
        left.ingredientId < right.ingredientId
            ? -1
            : left.ingredientId > right.ingredientId
                ? 1
                : 0
    );
};

const hashRequest = ({ orderId, actorId, reason, items }) =>
    createHash("sha256")
        .update(JSON.stringify({
            orderId,
            actorId,
            reason,
            items: items.map(({ ingredientId, quantity, unit }) => ({
                ingredientId,
                quantity,
                unit,
            })),
        }))
        .digest("hex");

const isRetryableTransactionError = (error) =>
    error instanceof ConcurrentStockError ||
    error?.hasErrorLabel?.("TransientTransactionError") ||
    error?.code === 112;

const hasUnknownCommitOutcome = (error) => {
    if (error?.hasErrorLabel?.("UnknownTransactionCommitResult")) return true;
    if (
        error instanceof ProductionConsumptionError &&
        error.code === "UNKNOWN_TRANSACTION_OUTCOME"
    ) {
        return true;
    }
    if (error instanceof AggregateError) {
        return error.errors.some(hasUnknownCommitOutcome);
    }

    return error?.cause ? hasUnknownCommitOutcome(error.cause) : false;
};

const isTransactionUnavailable = (error) =>
    error?.code === 20 ||
    (
        error?.codeName === "IllegalOperation" ||
        error?.name === "MongoTransactionError"
    ) &&
        /transaction|replica set|mongos/i.test(error.message || "");

const isParentIdempotencyDuplicate = (error) =>
    error?.code === 11000 &&
    (
        error.message?.includes(
            "production_consumption_idempotency_key_unique"
        ) ||
        error.message?.includes("productionconsumptions.idempotencyKey")
    );

const serializeIdentifier = (value) => {
    if (value == null) return null;
    return value._id ? value._id.toString() : value.toString();
};

const serializePerson = (person) => {
    if (person == null) return null;
    if (!person._id) return serializeIdentifier(person);

    return {
        _id: person._id.toString(),
        name: person.name,
        role: person.role,
    };
};

const serializeMovement = (movement) => {
    const quantity = numberToMilliunits(movement.quantity);
    const previousStock = numberToMilliunits(movement.previousStock);
    const newStock = numberToMilliunits(movement.newStock);

    if (
        quantity === null ||
        previousStock === null ||
        newStock === null
    ) {
        throw new ProductionConsumptionError(
            500,
            "Stored production movement contains unsafe quantities.",
            "UNSAFE_STORED_MOVEMENT"
        );
    }

    const ingredient = movement.ingredient;

    return {
        _id: movement._id.toString(),
        ingredient: ingredient?._id
            ? {
                _id: ingredient._id.toString(),
                name: ingredient.name,
                category: ingredient.category,
                unit: ingredient.unit,
            }
            : serializeIdentifier(ingredient),
        type: movement.type,
        quantity: formatMilliunits(quantity),
        unit: movement.unit,
        previousStock: formatMilliunits(previousStock),
        newStock: formatMilliunits(newStock),
        reason: movement.reason,
        performedBy: serializePerson(movement.performedBy),
        productionConsumption: serializeIdentifier(
            movement.productionConsumption
        ),
        createdAt: movement.createdAt,
    };
};

const getConsumptionResult = async (consumptionId) => {
    const consumption = await ProductionConsumption.findById(consumptionId)
        .select("_id order performedBy reason movements createdAt updatedAt")
        .populate({
            path: "order",
            select: "_id occasion status",
        })
        .populate({
            path: "performedBy",
            select: "_id name role",
        })
        .populate({
            path: "movements",
            select:
                "_id ingredient type quantity unit previousStock newStock reason performedBy productionConsumption createdAt",
            populate: [
                {
                    path: "ingredient",
                    select: "_id name category unit",
                },
                {
                    path: "performedBy",
                    select: "_id name role",
                },
            ],
        })
        .lean();

    if (!consumption) {
        throw new Error("Committed production consumption could not be loaded.");
    }

    const movements = consumption.movements.map(serializeMovement);
    const order = consumption.order;
    const serializedConsumption = {
        _id: consumption._id.toString(),
        order: order?._id
            ? {
                _id: order._id.toString(),
                occasion: order.occasion,
                status: order.status,
            }
            : serializeIdentifier(order),
        performedBy: serializePerson(consumption.performedBy),
        reason: consumption.reason,
        movements,
        createdAt: consumption.createdAt,
        updatedAt: consumption.updatedAt,
    };

    return {
        consumption: serializedConsumption,
        movements,
    };
};

const resolveExistingResult = async (idempotencyKey, request) => {
    const existing = await ProductionConsumption.findOne({
        idempotencyKey,
    })
        .select("_id order performedBy reason requestHash movements")
        .populate({
            path: "movements",
            select: "_id ingredient quantity unit",
        })
        .lean();

    if (!existing) return null;

    const rejectReusedKey = () =>
        fail(
            409,
            "Idempotency key was already used for a different request.",
            "IDEMPOTENCY_KEY_REUSED"
        );

    if (
        existing.order.toString() !== request.orderId ||
        existing.performedBy.toString() !== request.actorId ||
        existing.reason !== request.reason
    ) {
        rejectReusedKey();
    }

    const movements = existing.movements.filter(Boolean);
    const movementByIngredient = new Map(
        movements.map((movement) => [
            movement.ingredient.toString(),
            movement,
        ])
    );

    if (
        movements.length !== existing.movements.length ||
        movementByIngredient.size !== movements.length
    ) {
        throw new ProductionConsumptionError(
            500,
            "Stored production consumption has incomplete movement references.",
            "INVALID_STORED_CONSUMPTION"
        );
    }
    if (movementByIngredient.size !== request.inputItems.length) {
        rejectReusedKey();
    }

    const normalizedItems = request.inputItems.map((item) => {
        const movement = movementByIngredient.get(item.ingredientId);
        if (!movement) rejectReusedKey();

        const requestedMilliunits = parseQuantity(item.inputQuantity, "g");
        const storedMilliunits = numberToMilliunits(movement.quantity);
        if (storedMilliunits === null) {
            throw new ProductionConsumptionError(
                500,
                "Stored production movement contains unsafe quantities.",
                "UNSAFE_STORED_MOVEMENT"
            );
        }
        if (requestedMilliunits !== storedMilliunits) {
            rejectReusedKey();
        }

        const unitSpecificMilliunits = parseQuantity(
            item.inputQuantity,
            movement.unit
        );
        if (unitSpecificMilliunits !== storedMilliunits) {
            rejectReusedKey();
        }

        return {
            ingredientId: item.ingredientId,
            quantityMilliunits: unitSpecificMilliunits,
            quantity: formatMilliunits(unitSpecificMilliunits),
            unit: movement.unit,
        };
    });

    if (
        hashRequest({
            ...request,
            items: normalizedItems,
        }) !== existing.requestHash
    ) {
        rejectReusedKey();
    }

    return getConsumptionResult(existing._id);
};

const abortTransaction = async (session) => {
    if (session.inTransaction()) {
        await session.abortTransaction();
    }
};

const commitTransaction = async (session) => {
    for (let attempt = 1; attempt <= MAX_COMMIT_ATTEMPTS; attempt += 1) {
        try {
            await session.commitTransaction();
            return;
        } catch (error) {
            const unknownCommitResult =
                error?.hasErrorLabel?.("UnknownTransactionCommitResult");

            if (!unknownCommitResult || attempt === MAX_COMMIT_ATTEMPTS) {
                if (unknownCommitResult) {
                    throw new ProductionConsumptionError(
                        503,
                        UNKNOWN_TRANSACTION_OUTCOME_MESSAGE,
                        "UNKNOWN_TRANSACTION_OUTCOME"
                    );
                }

                throw error;
            }
        }
    }
};

const loadIngredients = async (ingredientIds, session) => {
    let query = Ingredient.find({
        _id: { $in: ingredientIds },
    }).select("_id name category unit currentStock isActive");

    if (session) {
        query = query.session(session);
    }

    const ingredients = await query.sort({ _id: 1 }).lean();
    const ingredientById = new Map(
        ingredients.map((ingredient) => [
            ingredient._id.toString(),
            ingredient,
        ])
    );

    for (const ingredientId of ingredientIds) {
        if (!ingredientById.has(ingredientId)) {
            fail(404, "Ingredient not found.", "INGREDIENT_NOT_FOUND");
        }
    }

    return ingredientById;
};

const makeNormalizedItems = (items, ingredientById) =>
    items.map(({ ingredientId, inputQuantity }) => {
        const ingredient = ingredientById.get(ingredientId);
        const milliunits = parseQuantity(inputQuantity, ingredient.unit);

        if (
            ingredient.unit === "pcs" &&
            milliunits % 1000n !== 0n
        ) {
            fail(
                400,
                "quantity must be a whole number for pcs.",
                "INVALID_QUANTITY"
            );
        }

        return {
            ingredientId,
            quantityMilliunits: milliunits,
            quantity: formatMilliunits(milliunits),
            unit: ingredient.unit,
        };
    });

const childIdempotencyKey = (consumptionId, itemIndex) =>
    `production-consumption:${consumptionId}:${itemIndex}`;

const childRequestHash = (requestHash, item, itemIndex) =>
    createHash("sha256")
        .update(JSON.stringify({
            requestHash,
            itemIndex,
            ingredientId: item.ingredientId,
            quantity: item.quantity,
            unit: item.unit,
            type: "OUT",
        }))
        .digest("hex");

export const recordProductionConsumption = async (input) => {
    validateTopLevelInput(input);

    const orderId = normalizeObjectId(
        input.orderId,
        "Invalid order ID.",
        "INVALID_ORDER_ID"
    );
    const actorId = normalizeObjectId(
        input.performedBy,
        "Authenticated user is required.",
        "AUTHENTICATED_USER_REQUIRED"
    );

    if (typeof input.reason !== "string" || input.reason.trim().length === 0) {
        fail(400, "reason is required and cannot be empty.", "INVALID_REASON");
    }
    if (
        typeof input.idempotencyKey !== "string" ||
        input.idempotencyKey.trim().length === 0
    ) {
        fail(
            400,
            "Idempotency-Key header is required.",
            "IDEMPOTENCY_KEY_REQUIRED"
        );
    }

    const reason = input.reason.trim();
    const idempotencyKey = input.idempotencyKey.trim();
    const inputItems = normalizeItemsInput(input.items);

    await Promise.all([
        ProductionConsumption.init(),
        StockMovement.init(),
    ]);

    const request = {
        orderId,
        actorId,
        reason,
        inputItems,
    };
    const priorResult = await resolveExistingResult(
        idempotencyKey,
        request
    );
    if (priorResult) return priorResult;

    const preliminaryIngredients = await loadIngredients(
        inputItems.map(({ ingredientId }) => ingredientId)
    );
    const normalizedItems = makeNormalizedItems(
        inputItems,
        preliminaryIngredients
    );
    const requestHash = hashRequest({
        orderId,
        actorId,
        reason,
        items: normalizedItems,
    });

    let session;
    try {
        session = await mongoose.startSession();
    } catch (error) {
        if (!isTransactionUnavailable(error)) throw error;

        throw new ProductionConsumptionError(
            503,
            TRANSACTION_UNAVAILABLE_MESSAGE,
            "TRANSACTION_UNAVAILABLE",
            error
        );
    }
    const consumptionId = new mongoose.Types.ObjectId();

    try {
        for (
            let attempt = 1;
            attempt <= MAX_TRANSACTION_ATTEMPTS;
            attempt += 1
        ) {
            let transactionCommitted = false;

            try {
                session.startTransaction({
                    readConcern: { level: "snapshot" },
                    writeConcern: { w: "majority" },
                    readPreference: "primary",
                });

                const inTransactionExisting =
                    await ProductionConsumption.findOne({ idempotencyKey })
                        .session(session)
                        .select("_id requestHash")
                        .lean();

                if (inTransactionExisting) {
                    await abortTransaction(session);
                    const existingResult = await resolveExistingResult(
                        idempotencyKey,
                        request
                    );
                    if (existingResult) return existingResult;
                    if (attempt < MAX_TRANSACTION_ATTEMPTS) continue;
                    throw new ProductionConsumptionError(
                        503,
                        "Production consumption could not resolve an idempotency-key race. Retry with the same key.",
                        "TRANSACTION_RETRIES_EXHAUSTED"
                    );
                }

                const coordinatedOrder = await acquireOrderCoordinationWrite(
                    orderId,
                    session
                );
                if (!coordinatedOrder) {
                    fail(404, "Order not found.", "ORDER_NOT_FOUND");
                }

                const ingredientById = await loadIngredients(
                    normalizedItems.map(({ ingredientId }) => ingredientId),
                    session
                );

                for (const item of normalizedItems) {
                    const ingredient = ingredientById.get(item.ingredientId);

                    if (!ingredient.isActive) {
                        fail(
                            409,
                            "Inactive ingredients cannot be consumed.",
                            "INGREDIENT_INACTIVE"
                        );
                    }
                    if (ingredient.unit !== item.unit) {
                        fail(
                            409,
                            "Ingredient unit changed during the operation.",
                            "INGREDIENT_UNIT_CHANGED"
                        );
                    }
                }

                const consumption = new ProductionConsumption({
                    _id: consumptionId,
                    order: coordinatedOrder._id,
                    performedBy: actorId,
                    reason,
                    idempotencyKey,
                    requestHash,
                    movements: [],
                });
                await consumption.save({ session });

                const movementDocuments = [];

                for (let index = 0; index < normalizedItems.length; index += 1) {
                    const item = normalizedItems[index];
                    const ingredient = ingredientById.get(item.ingredientId);
                    const previousMilliunits =
                        numberToMilliunits(ingredient.currentStock);

                    if (previousMilliunits === null) {
                        fail(
                            409,
                            "Ingredient stock cannot be represented safely in thousandths.",
                            "UNSAFE_CURRENT_STOCK"
                        );
                    }
                    if (
                        ingredient.unit === "pcs" &&
                        previousMilliunits % 1000n !== 0n
                    ) {
                        fail(
                            409,
                            "Ingredient stock is fractional for pcs.",
                            "INVALID_CURRENT_STOCK"
                        );
                    }

                    const newMilliunits =
                        previousMilliunits - item.quantityMilliunits;
                    const isSufficient = newMilliunits >= 0n;
                    const previousStock =
                        milliunitsToNumber(previousMilliunits);
                    const quantity = milliunitsToNumber(
                        item.quantityMilliunits
                    );
                    const newStock = isSufficient
                        ? milliunitsToNumber(newMilliunits)
                        : ingredient.currentStock;

                    if (
                        previousStock === null ||
                        quantity === null ||
                        newStock === null
                    ) {
                        fail(
                            400,
                            "Stock values cannot be represented safely.",
                            "UNSAFE_STOCK"
                        );
                    }

                    const updateResult = await Ingredient.updateOne(
                        {
                            _id: ingredient._id,
                            isActive: true,
                            $and: [
                                { currentStock: ingredient.currentStock },
                                { currentStock: { $gte: quantity } },
                            ],
                        },
                        { $set: { currentStock: newStock } },
                        { session, runValidators: true }
                    );

                    if (updateResult.matchedCount !== 1) {
                        if (!isSufficient) {
                            fail(
                                409,
                                "Insufficient stock.",
                                "INSUFFICIENT_STOCK"
                            );
                        }
                        throw new ConcurrentStockError();
                    }

                    const movement = new StockMovement({
                        ingredient: ingredient._id,
                        type: "OUT",
                        quantity,
                        unit: ingredient.unit,
                        previousStock,
                        newStock,
                        reason,
                        performedBy: actorId,
                        productionConsumption: consumption._id,
                        idempotencyKey: childIdempotencyKey(
                            consumption._id.toString(),
                            index
                        ),
                        requestHash: childRequestHash(
                            requestHash,
                            item,
                            index
                        ),
                    });

                    await movement.save({ session });
                    movementDocuments.push(movement);
                }

                consumption.movements = movementDocuments.map(
                    (movement) => movement._id
                );
                await consumption.save({ session });
                await commitTransaction(session);
                transactionCommitted = true;

                try {
                    return await getConsumptionResult(consumption._id);
                } catch (error) {
                    throw new ProductionConsumptionError(
                        503,
                        COMMITTED_RESULT_UNAVAILABLE_MESSAGE,
                        "COMMITTED_RESULT_UNAVAILABLE",
                        error
                    );
                }
            } catch (error) {
                if (transactionCommitted) {
                    throw error;
                }

                if (hasUnknownCommitOutcome(error)) {
                    throw error;
                }

                try {
                    await abortTransaction(session);
                } catch (abortError) {
                    const aggregateError = new AggregateError(
                        [error, abortError],
                        "Production consumption failed and its transaction could not be aborted."
                    );

                    if (hasUnknownCommitOutcome(aggregateError)) {
                        throw new ProductionConsumptionError(
                            503,
                            UNKNOWN_TRANSACTION_OUTCOME_MESSAGE,
                            "UNKNOWN_TRANSACTION_OUTCOME",
                            aggregateError
                        );
                    }
                    if (
                        isTransactionUnavailable(error) ||
                        isTransactionUnavailable(abortError)
                    ) {
                        throw new ProductionConsumptionError(
                            503,
                            TRANSACTION_UNAVAILABLE_MESSAGE,
                            "TRANSACTION_UNAVAILABLE",
                            aggregateError
                        );
                    }

                    throw aggregateError;
                }

                if (isParentIdempotencyDuplicate(error)) {
                    const existingResult = await resolveExistingResult(
                        idempotencyKey,
                        request
                    );
                    if (existingResult) return existingResult;

                    if (attempt < MAX_TRANSACTION_ATTEMPTS) {
                        continue;
                    }
                    throw new ProductionConsumptionError(
                        503,
                        "Production consumption could not resolve an idempotency-key race. Retry with the same key.",
                        "TRANSACTION_RETRIES_EXHAUSTED",
                        error
                    );
                }

                if (isTransactionUnavailable(error)) {
                    throw new ProductionConsumptionError(
                        503,
                        TRANSACTION_UNAVAILABLE_MESSAGE,
                        "TRANSACTION_UNAVAILABLE",
                        error
                    );
                }

                if (
                    isRetryableTransactionError(error) &&
                    attempt < MAX_TRANSACTION_ATTEMPTS
                ) {
                    continue;
                }

                if (error instanceof ConcurrentStockError) {
                    fail(
                        409,
                        "Stock changed concurrently. Retry the request with the same idempotency key.",
                        "CONCURRENT_STOCK_CHANGE"
                    );
                }

                if (isRetryableTransactionError(error)) {
                    throw new ProductionConsumptionError(
                        503,
                        "Stock transaction could not be completed. Retry with the same idempotency key.",
                        "TRANSACTION_RETRIES_EXHAUSTED",
                        error
                    );
                }

                throw error;
            }
        }

        throw new ProductionConsumptionError(
            503,
            "Stock transaction could not be completed. Retry with the same idempotency key.",
            "TRANSACTION_RETRIES_EXHAUSTED"
        );
    } finally {
        await session.endSession();
    }
};
