import Order from "../models/Orders.js";
import ProductionConsumption from "../models/ProductionConsumption.js";
import {
    serializeStockMovement,
} from "../services/stockMovementService.js";
import {
    ProductionConsumptionError,
    recordProductionConsumption as recordConsumption,
} from "../services/productionConsumptionService.js";
import { deleteOrderSafely } from "../services/orderDeletionService.js";
import {
    createOrderWithFinancialEvent,
    OrderFinancialEventError,
    updateOrderWithFinancialEvents,
} from "../services/orderFinancialEventService.js";

const orderIdPattern = /^[0-9a-f]{24}$/i;
const productionConsumptionFields = new Set(["reason", "items"]);

const isPlainObject = (value) =>
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
        Object.getPrototypeOf(value) === null);

const containsVersionKeyPath = (value) => {
    if (Array.isArray(value)) {
        return value.some(containsVersionKeyPath);
    }
    if (!isPlainObject(value)) return false;

    return Object.entries(value).some(([key, nestedValue]) => {
        if (key.split(".").includes("__v")) return true;

        if (
            key === "$rename" &&
            isPlainObject(nestedValue) &&
            Object.values(nestedValue).some(
                (target) =>
                    typeof target === "string" &&
                    target.split(".").includes("__v")
            )
        ) {
            return true;
        }

        return containsVersionKeyPath(nestedValue);
    });
};

const containsPaymentLedgerState = (value, path = []) => {
    if (Array.isArray(value)) {
        return value.some((item) => containsPaymentLedgerState(item, path));
    }
    if (!isPlainObject(value)) return false;

    return Object.entries(value).some(([key, nestedValue]) => {
        const nextPath = [...path, ...key.split(".")];
        if (
            nextPath.includes("payment") &&
            nextPath.includes("ledgerState")
        ) return true;
        return containsPaymentLedgerState(nestedValue, nextPath);
    });
};

const protectedPaymentFields = new Set(["advancePaid", "remainingAmount", "paymentStatus", "paymentMethod", "ledgerState", "reconciliation"]);
const findProtectedPaymentField = (value, path = []) => {
    if (Array.isArray(value)) return value.map((item) => findProtectedPaymentField(item, path)).find(Boolean);
    if (!isPlainObject(value)) return null;
    for (const [key, nestedValue] of Object.entries(value)) {
        const nextPath = [...path, ...key.split(".").filter((part) => !part.startsWith("$"))];
        const paymentIndex = nextPath.indexOf("payment");
        if (paymentIndex >= 0 && protectedPaymentFields.has(nextPath[paymentIndex + 1])) return nextPath[paymentIndex + 1];
        const found = findProtectedPaymentField(nestedValue, nextPath);
        if (found) return found;
    }
    return null;
};

const handleFinancialOrderError = (res, error, operation) => {
    if (error instanceof OrderFinancialEventError) {
        if (error.statusCode >= 500) {
            console.error(`${operation} ERROR:`, error.cause ?? error);
        }

        return res.status(error.statusCode).json({
            success: false,
            message:
                error.statusCode >= 500
                    ? "Order operation could not be completed."
                    : error.message,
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

const makeReferenceTransform = (fields) => (document, id) => ({
    _id: id,
    ...Object.fromEntries(
        fields.map((field) => [field, document?.[field] ?? null])
    ),
});

const serializeReference = (reference, fields) => {
    if (reference == null) return null;

    const id = reference._id ?? reference;
    return {
        _id: id.toString(),
        ...Object.fromEntries(
            fields.map((field) => [field, reference[field] ?? null])
        ),
    };
};

const serializeConsumptionMovement = (movement) => {
    const ingredient = movement.ingredient;
    const performedBy = movement.performedBy;
    const serialized = serializeStockMovement({
        ...movement,
        ingredient: ingredient?._id ?? ingredient,
        performedBy: performedBy?._id ?? performedBy,
    });

    return {
        ...serialized,
        ingredient: serializeReference(ingredient, [
            "name",
            "category",
            "unit",
        ]),
        performedBy: serializeReference(performedBy, ["name", "role"]),
        productionConsumption:
            movement.productionConsumption?.toString() ?? null,
    };
};

const serializeConsumptionHistory = (consumption) => ({
    _id: consumption._id.toString(),
    order: serializeReference(consumption.order, ["occasion", "status"]),
    performedBy: serializeReference(consumption.performedBy, ["name", "role"]),
    reason: consumption.reason,
    movements: consumption.movements
        .filter(Boolean)
        .map(serializeConsumptionMovement),
    createdAt: consumption.createdAt,
    updatedAt: consumption.updatedAt,
});

const createOrder = async (req, res) => {
    try {
        if (containsPaymentLedgerState(req.body)) {
            return res.status(400).json({
                success: false,
                message: "The payment ledger state is server-controlled.",
                code: "IMMUTABLE_PAYMENT_LEDGER_STATE",
            });
        }
        const protectedField = findProtectedPaymentField(req.body);
        if (protectedField) return res.status(400).json({ success: false, message: `The payment.${protectedField} field is server-managed.`, code: "IMMUTABLE_PAYMENT_FIELD" });
        const order = await createOrderWithFinancialEvent({
            orderData: req.body,
            actorId: req.user?._id,
        });
        return res.status(201).json({
            success: true,
            data: order,
        });
    } catch (error) {
        return handleFinancialOrderError(res, error, "CREATE ORDER");
    }
};

const getAllOrders = async (req, res) => {

    try {

        const orders = await Order.find()

            .populate("customer", "name phone building flatNumber")

            .sort({ createdAt: -1 });

        return res.status(200).json({

            success: true,
            data: orders,

        });

    }

    catch (error) {

        console.error("GET ALL ORDERS ERROR:", error);

        return res.status(500).json({

            success: false,
            message: error.message,

        });

    }

};

const getOrderById = async (req, res) => {

    try {

        const order = await Order.findById(req.params.id)

            .populate("customer", "name phone building flatNumber");

        if (!order) {

            return res.status(404).json({

                success: false,
                message: "Order not found",

            });

        }

        return res.status(200).json({

            success: true,
            data: order,

        });

    }

    catch (error) {

        console.error("GET ORDER BY ID ERROR:", error);

        return res.status(500).json({

            success: false,
            message: error.message,

        });

    }

};

const updateOrder = async (req, res) => {
    try {
        if (!isPlainObject(req.body)) {
            return res.status(400).json({
                success: false,
                message: "Request body must be a JSON object.",
            });
        }

        const orderUpdates = { ...req.body };
        if (Object.prototype.hasOwnProperty.call(orderUpdates, "_id")) {
            return res.status(400).json({
                success: false,
                message: "The order ID cannot be modified.",
                code: "IMMUTABLE_ORDER_ID",
            });
        }
        if (containsPaymentLedgerState(orderUpdates)) {
            return res.status(400).json({
                success: false,
                message: "The payment ledger state is server-controlled.",
                code: "IMMUTABLE_PAYMENT_LEDGER_STATE",
            });
        }
        const protectedField = findProtectedPaymentField(orderUpdates);
        if (protectedField) return res.status(400).json({ success: false, message: `The payment.${protectedField} field is server-managed.`, code: "IMMUTABLE_PAYMENT_FIELD" });
        delete orderUpdates.__v;
        if (containsVersionKeyPath(orderUpdates)) {
            return res.status(400).json({
                success: false,
                message: "The order version key cannot be modified.",
                code: "IMMUTABLE_VERSION_KEY",
            });
        }

        const order = await updateOrderWithFinancialEvents({
            orderId: req.params.id,
            updates: orderUpdates,
            actorId: req.user?._id,
        });
        return res.status(200).json({
            success: true,
            data: order,
        });
    } catch (error) {
        return handleFinancialOrderError(res, error, "UPDATE ORDER");
    }
};

const updateOrderStatus = async (req, res) => {
    try {
        if (!isPlainObject(req.body)) {
            return res.status(400).json({
                success: false,
                message: "Request body must be a JSON object.",
            });
        }

        const order = await updateOrderWithFinancialEvents({
            orderId: req.params.id,
            updates: { status: req.body.status },
            actorId: req.user?._id,
        });
        return res.status(200).json({
            success: true,
            data: order,
        });
    } catch (error) {
        return handleFinancialOrderError(res, error, "UPDATE ORDER STATUS");
    }
};

const deleteOrder = async (req, res) => {

    try {

        const order = await deleteOrderSafely(req.params.id);

        return res.status(200).json({

            success: true,
            data: order,

        });

    }

    catch (error) {

        if (
            Number.isInteger(error.statusCode) &&
            typeof error.code === "string"
        ) {
            return res.status(error.statusCode).json({
                success: false,
                message: error.message,
                code: error.code,
            });
        }

        console.error("DELETE ORDER ERROR:", error);

        return res.status(500).json({

            success: false,
            message: "Internal server error.",
            code: "INTERNAL_SERVER_ERROR",

        });

    }

};

const createProductionConsumption = async (req, res) => {
    if (!orderIdPattern.test(req.params.orderId)) {
        return res.status(400).json({
            success: false,
            message: "Invalid order ID.",
            code: "INVALID_ORDER_ID",
        });
    }

    if (!isPlainObject(req.body)) {
        return res.status(400).json({
            success: false,
            message: "Request body must be a JSON object.",
        });
    }

    const unexpectedField = Object.keys(req.body).find(
        (field) => !productionConsumptionFields.has(field)
    );
    if (unexpectedField) {
        return res.status(400).json({
            success: false,
            message: `Field '${unexpectedField}' is not allowed.`,
        });
    }

    try {
        const result = await recordConsumption({
            orderId: req.params.orderId,
            performedBy: req.user?._id,
            reason: req.body.reason,
            items: req.body.items,
            idempotencyKey: req.get("Idempotency-Key"),
        });

        return res.status(201).json({
            success: true,
            data: result,
        });
    } catch (error) {
        if (error instanceof ProductionConsumptionError) {
            return res.status(error.statusCode).json({
                success: false,
                message: error.message,
                code: error.code,
            });
        }

        console.error("PRODUCTION CONSUMPTION ERROR:", error);
        return res.status(500).json({
            success: false,
            message: "Internal server error.",
            code: "INTERNAL_SERVER_ERROR",
        });
    }
};

const getProductionConsumptions = async (req, res) => {
    const { orderId } = req.params;
    if (!orderIdPattern.test(orderId)) {
        return res.status(400).json({
            success: false,
            message: "Invalid order ID.",
            code: "INVALID_ORDER_ID",
        });
    }

    try {
        const order = await Order.findById(orderId).select("_id").lean();
        if (!order) {
            return res.status(404).json({
                success: false,
                message: "Order not found.",
                code: "ORDER_NOT_FOUND",
            });
        }

        const consumptions = await ProductionConsumption.find({
            order: order._id,
        })
            .select("_id order performedBy reason movements createdAt updatedAt")
            .sort({ createdAt: -1, _id: -1 })
            .populate({
                path: "order",
                select: "occasion status",
                transform: makeReferenceTransform(["occasion", "status"]),
            })
            .populate({
                path: "performedBy",
                select: "name role",
                transform: makeReferenceTransform(["name", "role"]),
            })
            .populate({
                path: "movements",
                select:
                    "_id ingredient type quantity unit previousStock newStock reason performedBy productionConsumption createdAt",
                populate: [
                    {
                        path: "ingredient",
                        select: "name category unit",
                        transform: makeReferenceTransform([
                            "name",
                            "category",
                            "unit",
                        ]),
                    },
                    {
                        path: "performedBy",
                        select: "name role",
                        transform: makeReferenceTransform(["name", "role"]),
                    },
                ],
            })
            .lean();

        return res.status(200).json({
            success: true,
            data: consumptions.map(serializeConsumptionHistory),
        });
    } catch (error) {
        console.error("GET PRODUCTION CONSUMPTIONS ERROR:", error);
        return res.status(500).json({
            success: false,
            message: "Internal server error.",
            code: "INTERNAL_SERVER_ERROR",
        });
    }
};

export {

    createOrder,
    getAllOrders,
    getOrderById,
    updateOrder,
    updateOrderStatus,
    deleteOrder,
    createProductionConsumption,
    getProductionConsumptions,

};
