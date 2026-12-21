import {
    getStockMovementHistory,
    StockMovementHistoryError,
} from "../services/stockMovementHistoryService.js";

const handleHistoryRequest = async (req, res, nestedIngredientId) => {
    try {
        const result = await getStockMovementHistory({
            query: req.query,
            nestedIngredientId,
        });

        return res.status(200).json({
            success: true,
            ...result,
        });
    } catch (error) {
        if (error instanceof StockMovementHistoryError) {
            return res.status(error.statusCode).json({
                success: false,
                message: error.message,
                code: error.code,
            });
        }

        console.error("Stock movement history query failed:", error);
        return res.status(500).json({
            success: false,
            message: "Internal server error.",
            code: "INTERNAL_SERVER_ERROR",
        });
    }
};

export const getIngredientMovementHistory = (req, res) =>
    handleHistoryRequest(req, res, req.params.ingredientId);

export const getInventoryMovementHistory = (req, res) =>
    handleHistoryRequest(req, res);
