import {
    PaymentLedgerError,
    getPaymentHistory,
    recordReceipt,
    recordRefund,
    requestHashFor,
} from "../services/paymentLedgerService.js";
import { PaymentReconciliationError, reconcileOpeningBalance } from "../services/paymentReconciliationService.js";

const orderIdPattern = /^[0-9a-f]{24}$/i;

const handleError = (res, error, operation) => {
    if (error instanceof PaymentLedgerError || error instanceof PaymentReconciliationError) {
        return res.status(error.statusCode).json({
            success: false,
            message: error.message,
            code: error.code,
        });
    }
    console.error(`${operation} ERROR:`, error);
    return res.status(500).json({
        success: false,
        message: "Internal server error.",
        code: "INTERNAL_SERVER_ERROR",
    });
};

const validBody = (body) => body !== null && typeof body === "object" && !Array.isArray(body);

export const createPaymentReceipt = async (req, res) => {
    if (!orderIdPattern.test(req.params.orderId)) {
        return res.status(400).json({ success: false, message: "Invalid order ID.", code: "INVALID_ORDER_ID" });
    }
    if (!validBody(req.body)) {
        return res.status(400).json({ success: false, message: "Request body must be a JSON object.", code: "INVALID_REQUEST_BODY" });
    }
    try {
        const { amount, paymentMethod } = req.body;
        const result = await recordReceipt({
            orderId: req.params.orderId,
            actorId: req.user._id,
            amount,
            paymentMethod,
            idempotencyKey: req.get("Idempotency-Key"),
            requestHash: requestHashFor({ amount, paymentMethod }),
        });
        return res.status(201).json({ success: true, data: result });
    } catch (error) {
        return handleError(res, error, "CREATE PAYMENT RECEIPT");
    }
};

export const createPaymentRefund = async (req, res) => {
    if (!orderIdPattern.test(req.params.orderId)) {
        return res.status(400).json({ success: false, message: "Invalid order ID.", code: "INVALID_ORDER_ID" });
    }
    if (!validBody(req.body)) {
        return res.status(400).json({ success: false, message: "Request body must be a JSON object.", code: "INVALID_REQUEST_BODY" });
    }
    try {
        const { amount, reason } = req.body;
        const result = await recordRefund({
            orderId: req.params.orderId,
            actorId: req.user._id,
            amount,
            reason,
            idempotencyKey: req.get("Idempotency-Key"),
            requestHash: requestHashFor({ amount, reason }),
        });
        return res.status(201).json({ success: true, data: result });
    } catch (error) {
        return handleError(res, error, "CREATE PAYMENT REFUND");
    }
};

export const getPayments = async (req, res) => {
    if (!orderIdPattern.test(req.params.orderId)) {
        return res.status(400).json({ success: false, message: "Invalid order ID.", code: "INVALID_ORDER_ID" });
    }
    try {
        const result = await getPaymentHistory({ orderId: req.params.orderId });
        return res.status(200).json({ success: true, data: result });
    } catch (error) {
        return handleError(res, error, "GET PAYMENT HISTORY");
    }
};

export const reconcilePayment = async (req, res) => {
    if (!orderIdPattern.test(req.params.orderId)) return res.status(400).json({ success: false, message: "Invalid order ID.", code: "INVALID_ORDER_ID" });
    if (!validBody(req.body)) return res.status(400).json({ success: false, message: "Request body must be a JSON object.", code: "INVALID_REQUEST_BODY" });
    const { openingBalance, reason, idempotencyKey } = req.body;
    if (typeof openingBalance !== "string" || !openingBalance.trim()) return res.status(400).json({ success: false, message: "Opening balance is required.", code: "INVALID_OPENING_BALANCE" });
    if (typeof reason !== "string" || !reason.trim()) return res.status(400).json({ success: false, message: "Reconciliation reason is required.", code: "INVALID_RECONCILIATION_REASON" });
    if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) return res.status(400).json({ success: false, message: "Idempotency key is required.", code: "INVALID_IDEMPOTENCY_KEY" });
    try {
        const result = await reconcileOpeningBalance({ orderId: req.params.orderId, actorId: req.user._id, openingBalance, reason, idempotencyKey });
        return res.status(201).json({ success: true, data: result });
    } catch (error) { return handleError(res, error, "RECONCILE PAYMENT"); }
};
