import {
    applyStockMovement,
    serializeStockMovement,
    StockMovementError,
} from "../services/stockMovementService.js";

const isPlainObject = (value) =>
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value);

const rejectUnexpectedFields = (body, res) => {
    const allowedFields = ["quantity", "reason"];
    const unexpectedField = Object.keys(body).find(
        (field) => !allowedFields.includes(field)
    );

    if (!unexpectedField) return false;

    res.status(400).json({
        success: false,
        message: `Field '${unexpectedField}' is not allowed.`,
    });
    return true;
};

const handleStockOperation = async (req, res, type) => {
    if (!isPlainObject(req.body)) {
        return res.status(400).json({
            success: false,
            message: "Request body must be a JSON object.",
        });
    }

    if (rejectUnexpectedFields(req.body, res)) return;

    try {
        const { movement } = await applyStockMovement({
            ingredientId: req.params.ingredientId,
            type,
            quantity: req.body.quantity,
            reason: req.body.reason,
            idempotencyKey: req.get("Idempotency-Key"),
            performedBy: req.user?._id,
        });

        return res.status(201).json({
            success: true,
            data: serializeStockMovement(movement),
        });
    } catch (error) {
        if (error instanceof StockMovementError) {
            return res.status(error.statusCode).json({
                success: false,
                message: error.message,
                code: error.code,
            });
        }

        if (error.code === 11000) {
            return res.status(409).json({
                success: false,
                message: "Idempotency key conflict.",
                code: "IDEMPOTENCY_KEY_CONFLICT",
            });
        }

        if (error.name === "MongoServerError" ||
            error.name === "MongoTransactionError" ||
            error.name === "MongoNetworkError" ||
            error.name === "MongoServerSelectionError") {
            console.error("Stock transaction failed:", error);
            return res.status(503).json({
                success: false,
                message: "Stock transaction is unavailable; no non-transactional fallback was attempted.",
                code: "TRANSACTION_UNAVAILABLE",
            });
        }

        console.error("Stock operation failed:", error);
        return res.status(500).json({
            success: false,
            message: "Internal server error.",
            code: "INTERNAL_SERVER_ERROR",
        });
    }
};

export const stockIn = (req, res) =>
    handleStockOperation(req, res, "IN");

export const stockOut = (req, res) =>
    handleStockOperation(req, res, "OUT");
