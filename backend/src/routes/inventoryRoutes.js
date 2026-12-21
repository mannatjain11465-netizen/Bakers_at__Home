import express from "express";

import { getLowStock } from "../controllers/lowStockController.js";
import { getInventoryMovementHistory } from "../controllers/stockMovementHistoryController.js";
import { protect } from "../middleware/authMiddleware.js";
import { authorize } from "../middleware/authorize.js";

const router = express.Router();

router.get(
    "/low-stock",
    protect,
    authorize("owner", "employee"),
    getLowStock
);
router.get(
    "/movements",
    protect,
    authorize("owner", "employee"),
    getInventoryMovementHistory
);

export default router;
