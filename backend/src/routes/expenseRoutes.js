import express from "express";

import {
    createExpense,
    getExpenseById,
    getExpenseSummary,
    listExpenses,
    updateExpense,
    voidExpense,
} from "../controllers/expenseController.js";
import { protect } from "../middleware/authMiddleware.js";
import { authorize } from "../middleware/authorize.js";

const router = express.Router();

router.use(protect);
router.use(authorize("owner"));

router.post("/", createExpense);
router.get("/", listExpenses);
router.get("/summary", getExpenseSummary);
router.get("/:id", getExpenseById);
router.patch("/:id", updateExpense);
router.patch("/:id/void", voidExpense);

export default router;
