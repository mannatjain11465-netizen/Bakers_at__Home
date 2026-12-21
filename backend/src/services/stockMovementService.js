import { createHash } from "node:crypto";
import mongoose from "mongoose";
import Ingredient from "../models/Ingredient.js";
import StockMovement from "../models/StockMovement.js";

const MAX_SAFE_MILLIUNITS = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_STOCK_MAGNITUDE = Number.MAX_SAFE_INTEGER / 1000;
const MAX_TRANSACTION_ATTEMPTS = 3;
const MAX_COMMIT_ATTEMPTS = 3;
const MAX_QUANTITY_LENGTH = 32;
const UNKNOWN_TRANSACTION_OUTCOME_MESSAGE =
    "Transaction outcome is unknown. Retry using the SAME Idempotency-Key; do not generate a new key.";

const decimalQuantityPattern = /^(?:0|[1-9]\d*)(?:\.\d{1,3})?$/;
const wholeQuantityPattern = /^[1-9]\d*$/;
const objectIdPattern = /^[0-9a-f]{24}$/i;

export class StockMovementError extends Error {
    constructor(statusCode, message, code, cause) {
        super(message);
        this.name = "StockMovementError";
        this.statusCode = statusCode;
        this.code = code;
        if (cause !== undefined) this.cause = cause;
    }
}

class ConcurrentStockError extends Error {
    constructor() {
        super("Ingredient stock changed during the operation.");
        this.name = "ConcurrentStockError";
    }
}

const fail = (statusCode, message, code) => {
    throw new StockMovementError(statusCode, message, code);
};

const parseQuantity = (quantity, unit) => {
    if (typeof quantity !== "string") {
        fail(400, "quantity must be a decimal string.", "INVALID_QUANTITY");
    }
    if (quantity.length > MAX_QUANTITY_LENGTH) {
        fail(400, "quantity exceeds the supported stock range.", "UNSAFE_QUANTITY");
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
            fail(400, "quantity exceeds the supported stock range.", "UNSAFE_QUANTITY");
        }

        return milliunits;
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
        fail(400, "quantity exceeds the supported stock range.", "UNSAFE_QUANTITY");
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
    const roundTripped = numberToMilliunits(value);

    return roundTripped === milliunits ? value : null;
};

const formatMilliunits = (milliunits) => {
    const whole = milliunits / 1000n;
    const fractional = (milliunits % 1000n)
        .toString()
        .padStart(3, "0")
        .replace(/0+$/, "");

    return fractional ? `${whole}.${fractional}` : whole.toString();
};

const hashRequest = ({ ingredientId, type, quantity, reason, actorId }) =>
    createHash("sha256")
        .update(JSON.stringify({
            ingredientId,
            type,
            quantity: quantity.toString(),
            reason,
            actorId,
        }))
        .digest("hex");

const isRetryableTransactionError = (error) =>
    error instanceof ConcurrentStockError ||
    error?.hasErrorLabel?.("TransientTransactionError") ||
    error?.code === 112;

const hasUnknownCommitOutcome = (error) => {
    if (error?.hasErrorLabel?.("UnknownTransactionCommitResult")) return true;
    if (error instanceof StockMovementError &&
        error.code === "UNKNOWN_TRANSACTION_OUTCOME") {
        return true;
    }
    if (error instanceof AggregateError) {
        return error.errors.some(hasUnknownCommitOutcome);
    }

    return error?.cause ? hasUnknownCommitOutcome(error.cause) : false;
};

const isIdempotencyDuplicate = (error) =>
    error?.code === 11000 &&
    (error.keyPattern?.idempotencyKey === 1 ||
        error.message?.includes("stock_movement_idempotency_key_unique"));

const getExistingResult = async (idempotencyKey, requestHash) => {
    const existing = await StockMovement.findOne({ idempotencyKey }).lean();
    if (!existing) return null;

    if (existing.requestHash !== requestHash) {
        fail(
            409,
            "Idempotency key was already used for a different request.",
            "IDEMPOTENCY_KEY_REUSED"
        );
    }

    return existing;
};

const abortTransaction = async (session) => {
    if (!session.inTransaction()) return;
    await session.abortTransaction();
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
                    throw new StockMovementError(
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

const getIdempotentResult = async (key, requestHash) => {
    const existing = await getExistingResult(key, requestHash);
    return existing ? { movement: existing } : null;
};

export const applyStockMovement = async ({
    ingredientId,
    type,
    quantity,
    reason,
    idempotencyKey,
    performedBy,
}) => {
    if (
        typeof ingredientId !== "string" ||
        !objectIdPattern.test(ingredientId)
    ) {
        fail(400, "Invalid ingredient ID.", "INVALID_INGREDIENT_ID");
    }
    if (type !== "IN" && type !== "OUT") {
        fail(400, "Unsupported stock operation.", "INVALID_MOVEMENT_TYPE");
    }
    if (typeof reason !== "string" || reason.trim().length === 0) {
        fail(400, "reason is required and cannot be empty.", "INVALID_REASON");
    }
    if (typeof idempotencyKey !== "string" || idempotencyKey.trim().length === 0) {
        fail(400, "Idempotency-Key header is required.", "IDEMPOTENCY_KEY_REQUIRED");
    }
    if (!performedBy || !mongoose.isValidObjectId(performedBy)) {
        fail(401, "Authenticated user is required.", "AUTHENTICATED_USER_REQUIRED");
    }

    const normalizedReason = reason.trim();
    const normalizedKey = idempotencyKey.trim();
    const normalizedIngredientId = new mongoose.Types.ObjectId(ingredientId).toString();
    const actorId = new mongoose.Types.ObjectId(performedBy).toString();

    await StockMovement.init();

    const preliminaryIngredient = await Ingredient.findById(normalizedIngredientId)
        .select("unit isActive");
    if (!preliminaryIngredient) {
        fail(404, "Ingredient not found.", "INGREDIENT_NOT_FOUND");
    }

    const quantityMilliunits = parseQuantity(quantity, preliminaryIngredient.unit);
    if (
        preliminaryIngredient.unit === "pcs" &&
        quantityMilliunits % 1000n !== 0n
    ) {
        fail(400, "quantity must be a whole number for pcs.", "INVALID_QUANTITY");
    }

    const requestHash = hashRequest({
        ingredientId: normalizedIngredientId,
        type,
        quantity: quantityMilliunits,
        reason: normalizedReason,
        actorId,
    });

    const priorResult = await getIdempotentResult(normalizedKey, requestHash);
    if (priorResult) return priorResult;
    if (!preliminaryIngredient.isActive) {
        fail(409, "Inactive ingredients cannot receive stock operations.", "INGREDIENT_INACTIVE");
    }

    const session = await mongoose.startSession();

    try {
        for (let attempt = 1; attempt <= MAX_TRANSACTION_ATTEMPTS; attempt += 1) {
            session.startTransaction({
                readConcern: { level: "snapshot" },
                writeConcern: { w: "majority" },
                readPreference: "primary",
            });

            try {
                const inTransactionExisting = await StockMovement.findOne({
                    idempotencyKey: normalizedKey,
                })
                    .session(session)
                    .lean();

                if (inTransactionExisting) {
                    await session.abortTransaction();
                    if (inTransactionExisting.requestHash !== requestHash) {
                        fail(
                            409,
                            "Idempotency key was already used for a different request.",
                            "IDEMPOTENCY_KEY_REUSED"
                        );
                    }
                    return { movement: inTransactionExisting };
                }

                const ingredient = await Ingredient.findById(normalizedIngredientId)
                    .session(session);

                if (!ingredient) {
                    fail(404, "Ingredient not found.", "INGREDIENT_NOT_FOUND");
                }
                if (!ingredient.isActive) {
                    fail(
                        409,
                        "Inactive ingredients cannot receive stock operations.",
                        "INGREDIENT_INACTIVE"
                    );
                }
                if (ingredient.unit !== preliminaryIngredient.unit) {
                    fail(
                        409,
                        "Ingredient unit changed during the operation.",
                        "INGREDIENT_UNIT_CHANGED"
                    );
                }

                const previousMilliunits =
                    numberToMilliunits(ingredient.currentStock);
                if (previousMilliunits === null) {
                    fail(
                        409,
                        "Ingredient stock cannot be represented safely in thousandths.",
                        "UNSAFE_CURRENT_STOCK"
                    );
                }

                if (ingredient.unit === "pcs" && previousMilliunits % 1000n !== 0n) {
                    fail(
                        409,
                        "Ingredient stock is fractional for pcs.",
                        "INVALID_CURRENT_STOCK"
                    );
                }

                const newMilliunits = type === "IN"
                    ? previousMilliunits + quantityMilliunits
                    : previousMilliunits - quantityMilliunits;

                if (newMilliunits < 0n) {
                    fail(409, "Insufficient stock.", "INSUFFICIENT_STOCK");
                }
                if (newMilliunits > MAX_SAFE_MILLIUNITS) {
                    fail(400, "Resulting stock exceeds the supported range.", "UNSAFE_STOCK");
                }

                const previousStock = milliunitsToNumber(previousMilliunits);
                const quantityNumber = milliunitsToNumber(quantityMilliunits);
                const newStock = milliunitsToNumber(newMilliunits);
                if (
                    previousStock === null ||
                    quantityNumber === null ||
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
                        currentStock: ingredient.currentStock,
                        isActive: true,
                    },
                    { $set: { currentStock: newStock } },
                    { session, runValidators: true }
                );

                if (updateResult.matchedCount !== 1) {
                    throw new ConcurrentStockError();
                }

                const movement = new StockMovement({
                    ingredient: ingredient._id,
                    type,
                    quantity: quantityNumber,
                    unit: ingredient.unit,
                    previousStock,
                    newStock,
                    reason: normalizedReason,
                    performedBy: actorId,
                    idempotencyKey: normalizedKey,
                    requestHash,
                });

                await movement.save({ session });
                await commitTransaction(session);

                return { movement };
            } catch (error) {
                try {
                    await abortTransaction(session);
                } catch (abortError) {
                    const aggregateError = new AggregateError(
                        [error, abortError],
                        "Stock operation failed and its transaction could not be aborted."
                    );

                    if (hasUnknownCommitOutcome(aggregateError)) {
                        throw new StockMovementError(
                            503,
                            UNKNOWN_TRANSACTION_OUTCOME_MESSAGE,
                            "UNKNOWN_TRANSACTION_OUTCOME",
                            aggregateError
                        );
                    }

                    throw aggregateError;
                }

                if (isIdempotencyDuplicate(error)) {
                    const existing = await getIdempotentResult(
                        normalizedKey,
                        requestHash
                    );
                    if (existing) return existing;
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
                    throw new StockMovementError(
                        503,
                        "Stock transaction could not be completed. Retry with the same idempotency key.",
                        "TRANSACTION_RETRIES_EXHAUSTED"
                    );
                }

                throw error;
            }
        }

        throw new StockMovementError(
            503,
            "Stock transaction could not be completed. Retry with the same idempotency key.",
            "TRANSACTION_RETRIES_EXHAUSTED"
        );
    } finally {
        await session.endSession();
    }
};

export const serializeStockMovement = (movement) => {
    const quantity = numberToMilliunits(movement.quantity);
    const previousStock = numberToMilliunits(movement.previousStock);
    const newStock = numberToMilliunits(movement.newStock);

    if (
        quantity === null ||
        previousStock === null ||
        newStock === null
    ) {
        throw new Error("Stored stock movement contains unsafe quantities.");
    }

    return {
        _id: movement._id.toString(),
        ingredient: movement.ingredient.toString(),
        type: movement.type,
        quantity: formatMilliunits(quantity),
        unit: movement.unit,
        previousStock: formatMilliunits(previousStock),
        newStock: formatMilliunits(newStock),
        reason: movement.reason,
        performedBy: movement.performedBy.toString(),
        createdAt: movement.createdAt,
    };
};
