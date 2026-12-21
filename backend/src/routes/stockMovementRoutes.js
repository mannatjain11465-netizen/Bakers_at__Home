import express from "express";

import {
    stockIn,
    stockOut,
} from "../controllers/stockMovementController.js";
import { getIngredientMovementHistory } from "../controllers/stockMovementHistoryController.js";
import { protect } from "../middleware/authMiddleware.js";
import { authorize } from "../middleware/authorize.js";

const router = express.Router();

router.get(
    "/:ingredientId/movements",
    protect,
    authorize("owner", "employee"),
    getIngredientMovementHistory
);
router.post(
    "/:ingredientId/stock-in",
    protect,
    authorize("owner", "employee"),
    stockIn
);
router.post(
    "/:ingredientId/stock-out",
    protect,
    authorize("owner", "employee"),
    stockOut
);

export default router;
