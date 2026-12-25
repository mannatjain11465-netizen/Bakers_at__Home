import { protect } from "../middleware/authMiddleware.js";
import { authorize } from "../middleware/authorize.js";
import express from "express";
import {
    createOrder,
    getAllOrders,
    getOrderById,
    updateOrder,
    updateOrderStatus,
    deleteOrder,
    createProductionConsumption,
    getProductionConsumptions,
} from "../controllers/orderController.js";
import {
    createPaymentReceipt,
    createPaymentRefund,
    getPayments,
    reconcilePayment,
} from "../controllers/paymentLedgerController.js";

const router = express.Router();

router.post("/",protect, authorize("owner", "employee"), createOrder);
router.get("/", protect, authorize("owner", "employee"), getAllOrders);
router.post(
    "/:orderId/production/consumptions",
    protect,
    authorize("owner", "employee"),
    createProductionConsumption
);
router.get(
    "/:orderId/production/consumptions",
    protect,
    authorize("owner", "employee"),
    getProductionConsumptions
);
router.post(
    "/:orderId/payments/receipts",
    protect,
    authorize("owner"),
    createPaymentReceipt
);
router.post(
    "/:orderId/payments/refunds",
    protect,
    authorize("owner"),
    createPaymentRefund
);
router.post(
    "/:orderId/payments/reconciliation",
    protect,
    authorize("owner"),
    reconcilePayment
);
router.get(
    "/:orderId/payments",
    protect,
    authorize("owner", "employee"),
    getPayments
);
router.get("/:id", protect, authorize("owner", "employee"), getOrderById);
router.put("/:id", protect, authorize("owner"), updateOrder);
router.put("/:id/status", protect, authorize("owner", "employee"), updateOrderStatus);
router.delete("/:id", protect, authorize("owner"), deleteOrder);

export default router;
