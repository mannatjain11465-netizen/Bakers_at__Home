import { protect } from "../middleware/authMiddleware.js";
import { authorize } from "../middleware/authorize.js";
import express from "express";
import { getCalendarOrders } from "../controllers/calendarController.js";

const router = express.Router();

router.get("/", protect, authorize("owner", "employee"), getCalendarOrders);

export default router;