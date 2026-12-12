import { protect } from "../middleware/authMiddleware.js";
import { authorize } from "../middleware/authorize.js";
import express from "express";
import { getHeatmapData } from "../controllers/heatmapController.js";

const router = express.Router();

router.get("/", protect, authorize("owner"), getHeatmapData);

export default router;