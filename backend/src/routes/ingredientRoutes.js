import express from "express";

import {
    getIngredients,
    getIngredientById,
    createIngredient,
    updateIngredient,
    updateIngredientStatus,
} from "../controllers/ingredientController.js";

import { protect } from "../middleware/authMiddleware.js";
import { authorize } from "../middleware/authorize.js";

const router = express.Router();

router.get("/", protect, authorize("owner", "employee"), getIngredients);
router.get("/:id", protect, authorize("owner", "employee"), getIngredientById);
router.post("/", protect, authorize("owner"), createIngredient);
router.patch("/:id", protect, authorize("owner"), updateIngredient);
router.patch(
    "/:id/status",
    protect,
    authorize("owner"),
    updateIngredientStatus
);

export default router;
