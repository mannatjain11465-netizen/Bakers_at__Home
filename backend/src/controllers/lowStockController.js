import {
    getLowStockIngredients,
    LowStockError,
} from "../services/lowStockService.js";

export const getLowStock = async (req, res) => {
    try {
        const result = await getLowStockIngredients({ query: req.query });

        return res.status(200).json({
            success: true,
            ...result,
        });
    } catch (error) {
        if (error instanceof LowStockError) {
            return res.status(error.statusCode).json({
                success: false,
                message: error.message,
                code: error.code,
            });
        }

        console.error("Low-stock query failed:", error);
        return res.status(500).json({
            success: false,
            message: "Internal server error.",
            code: "INTERNAL_SERVER_ERROR",
        });
    }
};
