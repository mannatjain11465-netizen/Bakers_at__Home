import express from "express";

import { getInventoryMovementHistory } from "../controllers/stockMovementHistoryController.js";
import { protect } from "../middleware/authMiddleware.js";
import { authorize } from "../middleware/authorize.js";

const router = express.Router();

router.get(
    "/movements",
    protect,
    authorize("owner", "employee"),
    getInventoryMovementHistory
);

export default router;
