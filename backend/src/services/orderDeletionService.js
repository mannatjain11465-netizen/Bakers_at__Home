import mongoose from "mongoose";
import Order from "../models/Orders.js";
import OrderFinancialEvent from "../models/OrderFinancialEvent.js";
import ProductionConsumption from "../models/ProductionConsumption.js";
import { acquireOrderCoordinationWrite } from "./orderCoordinationService.js";

const MAX_TRANSACTION_ATTEMPTS = 3;
const MAX_COMMIT_ATTEMPTS = 3;
const TRANSACTION_UNAVAILABLE_MESSAGE =
    "Order transaction is unavailable; no non-transactional fallback was attempted.";
const UNKNOWN_DELETE_OUTCOME_MESSAGE =
    "Order deletion outcome is unknown. Re-fetch the order before attempting another delete.";

class OrderDeletionError extends Error {
    constructor(statusCode, message, code, cause) {
        super(message);
        this.name = "OrderDeletionError";
        this.statusCode = statusCode;
        this.code = code;
        if (cause !== undefined) this.cause = cause;
    }
}

class ConcurrentOrderDeletionError extends Error {
    constructor() {
        super("Order changed during deletion.");
        this.name = "ConcurrentOrderDeletionError";
    }
}

const isTransactionUnavailable = (error) =>
    error?.code === 20 ||
    (
        error?.codeName === "IllegalOperation" ||
        error?.name === "MongoTransactionError"
    ) &&
        /transaction|replica set|mongos/i.test(error.message || "");

const isUnknownDeleteOutcome = (error) =>
    error instanceof OrderDeletionError &&
    error.code === "DELETE_OUTCOME_UNKNOWN";

const isRetryableTransactionError = (error) =>
    error instanceof ConcurrentOrderDeletionError ||
    error?.hasErrorLabel?.("TransientTransactionError") ||
    error?.code === 112;

const abortTransaction = async (session) => {
    if (session.inTransaction()) {
        await session.abortTransaction();
    }
};

const commitTransaction = async (session) => {
    let unknownCommitSeen = false;

    for (let attempt = 1; attempt <= MAX_COMMIT_ATTEMPTS; attempt += 1) {
        try {
            await session.commitTransaction();
            return;
        } catch (error) {
            if (error?.hasErrorLabel?.("UnknownTransactionCommitResult")) {
                unknownCommitSeen = true;
                if (attempt < MAX_COMMIT_ATTEMPTS) continue;

                throw new OrderDeletionError(
                    503,
                    UNKNOWN_DELETE_OUTCOME_MESSAGE,
                    "DELETE_OUTCOME_UNKNOWN",
                    error
                );
            }

            if (unknownCommitSeen) {
                throw new OrderDeletionError(
                    503,
                    UNKNOWN_DELETE_OUTCOME_MESSAGE,
                    "DELETE_OUTCOME_UNKNOWN",
                    error
                );
            }

            throw error;
        }
    }
};

export const deleteOrderSafely = async (orderId) => {
    let session;
    try {
        session = await mongoose.startSession();
    } catch (error) {
        if (!isTransactionUnavailable(error)) throw error;

        throw new OrderDeletionError(
            503,
            TRANSACTION_UNAVAILABLE_MESSAGE,
            "TRANSACTION_UNAVAILABLE",
            error
        );
    }

    try {
        for (
            let attempt = 1;
            attempt <= MAX_TRANSACTION_ATTEMPTS;
            attempt += 1
        ) {
            let transactionCommitted = false;

            try {
                session.startTransaction({
                    readConcern: { level: "snapshot" },
                    writeConcern: { w: "majority" },
                    readPreference: "primary",
                });

                const coordinatedOrder =
                    await acquireOrderCoordinationWrite(orderId, session);
                if (!coordinatedOrder) {
                    await abortTransaction(session);
                    throw new OrderDeletionError(
                        404,
                        "Order not found.",
                        "ORDER_NOT_FOUND"
                    );
                }

                const consumption = await ProductionConsumption.findOne({
                    order: coordinatedOrder._id,
                })
                    .session(session)
                    .select("_id")
                    .lean();

                if (consumption) {
                    await abortTransaction(session);
                    throw new OrderDeletionError(
                        409,
                        "Order cannot be deleted because it has production consumption history.",
                        "ORDER_HAS_PRODUCTION_CONSUMPTIONS"
                    );
                }

                const financialEvent = await OrderFinancialEvent.findOne({
                    order: coordinatedOrder._id,
                })
                    .session(session)
                    .select("_id")
                    .lean();

                if (financialEvent) {
                    await abortTransaction(session);
                    throw new OrderDeletionError(
                        409,
                        "Order cannot be deleted because it has financial history.",
                        "ORDER_HAS_FINANCIAL_EVENTS"
                    );
                }

                const deletedOrder = await Order.findOneAndDelete(
                    {
                        _id: coordinatedOrder._id,
                        __v: coordinatedOrder.__v,
                    },
                    { session }
                ).lean();

                if (!deletedOrder) {
                    throw new ConcurrentOrderDeletionError();
                }

                await commitTransaction(session);
                transactionCommitted = true;
                return deletedOrder;
            } catch (error) {
                if (transactionCommitted || isUnknownDeleteOutcome(error)) {
                    throw error;
                }

                try {
                    await abortTransaction(session);
                } catch (abortError) {
                    throw new AggregateError(
                        [error, abortError],
                        "Order deletion failed and its transaction could not be aborted."
                    );
                }

                if (isTransactionUnavailable(error)) {
                    throw new OrderDeletionError(
                        503,
                        TRANSACTION_UNAVAILABLE_MESSAGE,
                        "TRANSACTION_UNAVAILABLE",
                        error
                    );
                }

                if (
                    isRetryableTransactionError(error) &&
                    attempt < MAX_TRANSACTION_ATTEMPTS
                ) {
                    continue;
                }

                if (error instanceof ConcurrentOrderDeletionError) {
                    throw new OrderDeletionError(
                        409,
                        "Order changed concurrently during deletion. Retry the request.",
                        "ORDER_CHANGED_CONCURRENTLY",
                        error
                    );
                }

                if (isRetryableTransactionError(error)) {
                    throw new OrderDeletionError(
                        503,
                        "Order deletion could not be completed after transaction retries.",
                        "TRANSACTION_RETRIES_EXHAUSTED",
                        error
                    );
                }

                throw error;
            }
        }

        throw new OrderDeletionError(
            503,
            "Order deletion could not be completed after transaction retries.",
            "TRANSACTION_RETRIES_EXHAUSTED"
        );
    } finally {
        await session.endSession();
    }
};
