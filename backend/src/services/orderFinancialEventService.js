import { randomUUID } from "node:crypto";
import mongoose from "mongoose";
import Order from "../models/Orders.js";
import OrderFinancialEvent from "../models/OrderFinancialEvent.js";
import { acquireOrderCoordinationWrite } from "./orderCoordinationService.js";

const MAX_TRANSACTION_ATTEMPTS = 3;
const MAX_COMMIT_ATTEMPTS = 3;
const MAX_AMOUNT_IN_MINOR_UNITS = 99_999_999_999n;
const inputAmountPattern = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/;
const signedAmountPattern = /^-?(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/;
const TRANSACTION_UNAVAILABLE_MESSAGE =
    "Order transaction is unavailable; no non-transactional fallback was attempted.";
const UNKNOWN_COMMIT_MESSAGE =
    "Order financial-event transaction outcome is unknown. Re-fetch the order before retrying.";

let eventIndexesPromise;

export class OrderFinancialEventError extends Error {
    constructor(statusCode, message, code, cause) {
        super(message);
        this.name = "OrderFinancialEventError";
        this.statusCode = statusCode;
        this.code = code;
        if (cause !== undefined) this.cause = cause;
    }
}

const fail = (statusCode, message, code, cause) => {
    throw new OrderFinancialEventError(statusCode, message, code, cause);
};

const isPlainObject = (value) =>
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
        Object.getPrototypeOf(value) === null);

const normalizeObjectId = (value, message, code) => {
    const text =
        typeof value === "string"
            ? value
            : value instanceof mongoose.Types.ObjectId
                ? value.toString()
                : "";

    if (!/^[0-9a-f]{24}$/i.test(text)) {
        fail(400, message, code);
    }

    return new mongoose.Types.ObjectId(text);
};

const amountToText = (value) => {
    if (typeof value === "string") return value;
    if (typeof value === "number" && Number.isFinite(value)) {
        return value.toString();
    }
    if (value instanceof mongoose.Types.Decimal128) {
        return value.toString();
    }
    return null;
};

const parsePositiveAmount = (value, source = "request") => {
    const text = amountToText(value);
    if (text === null || !inputAmountPattern.test(text)) {
        const statusCode = source === "request" ? 400 : 409;
        const code = source === "request"
            ? "INVALID_ORDER_TOTAL"
            : "INVALID_STORED_ORDER_TOTAL";
        fail(
            statusCode,
            "Order total must be positive, use at most two decimal places, and not exceed 999999999.99.",
            code
        );
    }

    const [whole, fraction = ""] = text.split(".");
    const minorUnits =
        BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0") || "0");

    if (
        minorUnits <= 0n ||
        minorUnits > MAX_AMOUNT_IN_MINOR_UNITS
    ) {
        const statusCode = source === "request" ? 400 : 409;
        const code = source === "request"
            ? "INVALID_ORDER_TOTAL"
            : "INVALID_STORED_ORDER_TOTAL";
        fail(
            statusCode,
            "Order total must be positive and not exceed 999999999.99.",
            code
        );
    }

    return minorUnits;
};

const parseSignedAmount = (value) => {
    const text = value?.toString?.();
    if (typeof text !== "string" || !signedAmountPattern.test(text)) {
        fail(
            409,
            "Stored financial-event history contains an unsupported amount.",
            "INVALID_FINANCIAL_HISTORY"
        );
    }

    const isNegative = text.startsWith("-");
    const unsignedText = isNegative ? text.slice(1) : text;
    const [whole, fraction = ""] = unsignedText.split(".");
    const absoluteMinorUnits =
        BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0") || "0");

    if (absoluteMinorUnits > MAX_AMOUNT_IN_MINOR_UNITS) {
        fail(
            409,
            "Stored financial-event history contains an out-of-range amount.",
            "INVALID_FINANCIAL_HISTORY"
        );
    }

    return isNegative ? -absoluteMinorUnits : absoluteMinorUnits;
};

const minorUnitsToDecimal = (minorUnits) => {
    const negative = minorUnits < 0n;
    const absolute = negative ? -minorUnits : minorUnits;

    return `${negative ? "-" : ""}${absolute / 100n}.${String(
        absolute % 100n
    ).padStart(2, "0")}`;
};

const decimal128FromMinorUnits = (minorUnits) =>
    mongoose.Types.Decimal128.fromString(minorUnitsToDecimal(minorUnits));

const eventIdempotencyKey = () =>
    `order-financial-event:${randomUUID()}`;

const ensureEventIndexes = () => {
    if (!eventIndexesPromise) {
        eventIndexesPromise = OrderFinancialEvent.createIndexes().catch(
            (error) => {
                eventIndexesPromise = undefined;
                throw error;
            }
        );
    }

    return eventIndexesPromise;
};

const isValidationError = (error) =>
    error instanceof mongoose.Error.ValidationError ||
    error instanceof mongoose.Error.CastError;

const isTransactionUnavailable = (error) =>
    error?.code === 20 ||
    (
        error?.codeName === "IllegalOperation" ||
        error?.name === "MongoTransactionError"
    ) &&
        /transaction|replica set|mongos/i.test(error.message || "");

const isRetryableTransactionError = (error) =>
    error?.hasErrorLabel?.("TransientTransactionError") ||
    error?.code === 112;

const isUnknownCommitError = (error) =>
    error instanceof OrderFinancialEventError &&
    error.code === "ORDER_FINANCIAL_OUTCOME_UNKNOWN";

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

                fail(
                    503,
                    UNKNOWN_COMMIT_MESSAGE,
                    "ORDER_FINANCIAL_OUTCOME_UNKNOWN",
                    error
                );
            }

            if (unknownCommitSeen) {
                fail(
                    503,
                    UNKNOWN_COMMIT_MESSAGE,
                    "ORDER_FINANCIAL_OUTCOME_UNKNOWN",
                    error
                );
            }

            throw error;
        }
    }
};

const runTransaction = async (operation) => {
    let session;
    try {
        session = await mongoose.startSession();
    } catch (error) {
        if (isTransactionUnavailable(error)) {
            fail(
                503,
                TRANSACTION_UNAVAILABLE_MESSAGE,
                "TRANSACTION_UNAVAILABLE",
                error
            );
        }
        throw error;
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

                const result = await operation(session);
                await commitTransaction(session);
                transactionCommitted = true;
                return result;
            } catch (error) {
                if (transactionCommitted || isUnknownCommitError(error)) {
                    throw error;
                }

                let abortError;
                try {
                    await abortTransaction(session);
                } catch (caughtAbortError) {
                    abortError = caughtAbortError;
                }

                if (
                    isTransactionUnavailable(error) ||
                    isTransactionUnavailable(abortError)
                ) {
                    fail(
                        503,
                        TRANSACTION_UNAVAILABLE_MESSAGE,
                        "TRANSACTION_UNAVAILABLE",
                        abortError
                            ? new AggregateError([error, abortError])
                            : error
                    );
                }

                if (abortError) {
                    throw new OrderFinancialEventError(
                        500,
                        "Order operation failed and its transaction could not be aborted.",
                        "TRANSACTION_ABORT_FAILED",
                        new AggregateError([error, abortError])
                    );
                }

                if (error instanceof OrderFinancialEventError) {
                    throw error;
                }

                if (isValidationError(error)) {
                    fail(
                        400,
                        "Order data is invalid.",
                        "INVALID_ORDER",
                        error
                    );
                }

                if (isTransactionUnavailable(error)) {
                    fail(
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

                if (isRetryableTransactionError(error)) {
                    fail(
                        503,
                        "Order transaction could not be completed after retries.",
                        "TRANSACTION_RETRIES_EXHAUSTED",
                        error
                    );
                }

                throw error;
            }
        }

        fail(
            503,
            "Order transaction could not be completed after retries.",
            "TRANSACTION_RETRIES_EXHAUSTED"
        );
    } finally {
        await session.endSession();
    }
};

const extractRequestedTotalAmounts = (updates) => {
    const values = [];

    const visit = (value, prefix = [], modifier = null) => {
        if (!isPlainObject(value)) return;

        for (const [key, nestedValue] of Object.entries(value)) {
            if (key.startsWith("$")) {
                if (!isPlainObject(nestedValue)) continue;
                visit(nestedValue, [], key);
                continue;
            }

            const path = key.includes(".")
                ? key.split(".")
                : [...prefix, key];
            const pathText = path.join(".");

            if (pathText === "payment.totalAmount") {
                if (modifier && modifier !== "$set") {
                    fail(
                        400,
                        "Order total may only be changed with a direct value or $set.",
                        "UNSUPPORTED_ORDER_TOTAL_UPDATE"
                    );
                }
                values.push(nestedValue);
                continue;
            }

            if (pathText === "payment" && isPlainObject(nestedValue)) {
                if (Object.prototype.hasOwnProperty.call(
                    nestedValue,
                    "totalAmount"
                )) {
                    if (modifier && modifier !== "$set") {
                        fail(
                            400,
                            "Order total may only be changed with a direct value or $set.",
                            "UNSUPPORTED_ORDER_TOTAL_UPDATE"
                        );
                    }
                    values.push(nestedValue.totalAmount);
                }

                const remainingPaymentFields = Object.fromEntries(
                    Object.entries(nestedValue).filter(
                        ([field]) => field !== "totalAmount"
                    )
                );
                visit(remainingPaymentFields, path, modifier);
                continue;
            }

            if (isPlainObject(nestedValue)) {
                visit(nestedValue, path, modifier);
            }
        }
    };

    visit(updates);
    if (values.length > 1) {
        fail(
            400,
            "Order total may be specified only once per update.",
            "DUPLICATE_ORDER_TOTAL_UPDATE"
        );
    }

    for (const value of values) {
        parsePositiveAmount(value);
    }
};

const protectedPaymentFields = new Set(["advancePaid", "remainingAmount", "paymentStatus", "paymentMethod", "ledgerState", "reconciliation"]);
const assertProtectedPaymentFields = (value, path = []) => {
    if (Array.isArray(value)) return value.forEach((item) => assertProtectedPaymentFields(item, path));
    if (!isPlainObject(value)) return;
    for (const [key, nestedValue] of Object.entries(value)) {
        const nextPath = [...path, ...key.split(".").filter((part) => !part.startsWith("$"))];
        const paymentIndex = nextPath.indexOf("payment");
        if (paymentIndex >= 0 && protectedPaymentFields.has(nextPath[paymentIndex + 1])) {
            fail(400, `The payment.${nextPath[paymentIndex + 1]} field is server-managed.`, "IMMUTABLE_PAYMENT_FIELD");
        }
        assertProtectedPaymentFields(nestedValue, nextPath);
    }
};

const readFinancialHistory = async (orderId, session) => {
    const events = await OrderFinancialEvent.find({ order: orderId })
        .select("_id eventType amount historyCompleteness")
        .sort({ occurredAt: 1, _id: 1 })
        .session(session)
        .lean();

    let netMinorUnits = 0n;
    let hasBookedEvent = false;
    let hasLegacyIncompleteEvent = false;
    let cancellationCount = 0;

    for (const event of events) {
        netMinorUnits += parseSignedAmount(event.amount);

        if (event.eventType === "BOOKED") hasBookedEvent = true;
        if (event.eventType === "CANCELLATION") cancellationCount += 1;
        if (event.historyCompleteness === "LEGACY_INCOMPLETE") {
            hasLegacyIncompleteEvent = true;
        }
    }

    if (events.length > 0 && !hasBookedEvent && !hasLegacyIncompleteEvent) {
        fail(
            409,
            "Financial history has no established booking baseline.",
            "INVALID_FINANCIAL_HISTORY"
        );
    }

    return {
        events,
        netMinorUnits,
        hasBookedEvent,
        hasLegacyIncompleteEvent,
        cancellationCount,
    };
};

const assertCompleteLedgerMatchesOrder = (history, orderAmount) => {
    if (
        history.hasBookedEvent &&
        history.netMinorUnits !== orderAmount
    ) {
        fail(
            409,
            "Financial history does not reconcile with the current order total.",
            "FINANCIAL_HISTORY_MISMATCH"
        );
    }
};

const saveEvents = async ({
    orderId,
    actorId,
    session,
    events,
}) => {
    const firstOccurredAt = Date.now();

    for (let index = 0; index < events.length; index += 1) {
        const event = events[index];
        const document = new OrderFinancialEvent({
            order: orderId,
            eventType: event.eventType,
            amount: decimal128FromMinorUnits(event.amountMinorUnits),
            occurredAt: new Date(firstOccurredAt + index),
            actor: actorId,
            idempotencyKey: event.idempotencyKey,
            historyCompleteness: event.historyCompleteness,
            legacyMarker: event.legacyMarker ?? false,
            ...(event.previousAmountMinorUnits !== undefined
                ? {
                    previousAmount: decimal128FromMinorUnits(
                        event.previousAmountMinorUnits
                    ),
                }
                : {}),
            ...(event.newAmountMinorUnits !== undefined
                ? {
                    newAmount: decimal128FromMinorUnits(
                        event.newAmountMinorUnits
                    ),
                }
                : {}),
        });

        try {
            await document.save({ session });
        } catch (error) {
            if (error instanceof mongoose.Error.ValidationError) {
                throw new OrderFinancialEventError(
                    500,
                    "Financial event could not be validated.",
                    "FINANCIAL_EVENT_VALIDATION_FAILED",
                    error
                );
            }
            throw error;
        }
    }
};

const makeEventKeys = () => ({
    booked: eventIdempotencyKey(),
    adjustment: eventIdempotencyKey(),
    cancellation: eventIdempotencyKey(),
});

const mapOrderValidationError = (error) => {
    if (error instanceof OrderFinancialEventError) return error;
    if (isValidationError(error)) {
        return new OrderFinancialEventError(
            400,
            "Order data is invalid.",
            "INVALID_ORDER",
            error
        );
    }
    return new OrderFinancialEventError(
        500,
        "Order operation could not be completed.",
        "ORDER_OPERATION_FAILED",
        error
    );
};

/**
 * Creates an order and, when initially Confirmed, its COMPLETE BOOKED event atomically.
 * `actorId` is the authenticated user's ID; `orderData` is the existing order request body.
 */
export const createOrderWithFinancialEvent = async ({
    orderData,
    actorId,
}) => {
    if (!isPlainObject(orderData)) {
        fail(400, "Request body must be a JSON object.", "INVALID_ORDER_INPUT");
    }
    assertProtectedPaymentFields(orderData);

    const normalizedActorId = normalizeObjectId(
        actorId,
        "Authenticated user is required.",
        "INVALID_ACTOR"
    );
    const orderDataForCreation = {
        ...orderData,
        payment: {
            totalAmount: orderData.payment?.totalAmount,
            paymentMethod: "Cash",
            paymentStatus: "Pending",
            advancePaid: 0,
            remainingAmount: orderData.payment?.totalAmount,
            ledgerState: "UNVERIFIED",
        },
    };
    const initialAmount = parsePositiveAmount(
        orderDataForCreation.payment?.totalAmount
    );
    const initialStatus = orderDataForCreation.status ?? "Inquiry";

    let orderTemplate;
    try {
        orderTemplate = new Order(orderDataForCreation);
        await orderTemplate.validate();
    } catch (error) {
        throw mapOrderValidationError(error);
    }

    if (initialStatus !== "Confirmed") {
        try {
            return await orderTemplate.save();
        } catch (error) {
            throw mapOrderValidationError(error);
        }
    }

    await ensureEventIndexes();
    const orderId = new mongoose.Types.ObjectId();
    const bookedKey = eventIdempotencyKey();

    return runTransaction(async (session) => {
        const order = new Order({
            ...orderDataForCreation,
            _id: orderId,
        });
        let persistedOrder;

        try {
            persistedOrder = await order.save({ session });
        } catch (error) {
            throw mapOrderValidationError(error);
        }

        const storedAmount = parsePositiveAmount(
            persistedOrder.payment.totalAmount,
            "stored"
        );
        if (storedAmount !== initialAmount) {
            fail(
                409,
                "Order total could not be stored without changing its exact value.",
                "INEXACT_STORED_ORDER_TOTAL"
            );
        }

        await saveEvents({
            orderId: persistedOrder._id,
            actorId: normalizedActorId,
            session,
            events: [{
                eventType: "BOOKED",
                amountMinorUnits: storedAmount,
                newAmountMinorUnits: storedAmount,
                historyCompleteness: "COMPLETE",
                idempotencyKey: bookedKey,
            }],
        });

        return persistedOrder;
    });
};

const deriveUpdateEvents = ({
    orderBefore,
    orderAfter,
    history,
    previousAmountMinorUnits,
    newAmountMinorUnits,
    eventKeys,
}) => {
    const wasCancelled = orderBefore.status === "Cancelled";
    const isCancelled = orderAfter.status === "Cancelled";
    const statusChangedToConfirmed =
        orderBefore.status !== "Confirmed" &&
        orderAfter.status === "Confirmed";
    const amountChanged =
        previousAmountMinorUnits !== newAmountMinorUnits;

    if (wasCancelled && !isCancelled) {
        fail(
            409,
            "Cancelled orders cannot be reopened.",
            "ORDER_CANCELLED_TERMINAL"
        );
    }

    if (wasCancelled && amountChanged) {
        fail(
            409,
            "Cancelled order totals cannot be changed.",
            "ORDER_CANCELLED_TERMINAL"
        );
    }

    const events = [];
    const hasExistingBooking = history.hasBookedEvent;
    if (statusChangedToConfirmed) {
        if (history.hasLegacyIncompleteEvent) {
            fail(
                409,
                "Order with incomplete legacy financial history cannot be confirmed.",
                "LEGACY_FINANCIAL_HISTORY_INCOMPLETE"
            );
        }
    }
    if (statusChangedToConfirmed && !hasExistingBooking) {
        if (history.events.length > 0) {
            fail(
                409,
                "Order cannot be confirmed without an established booking baseline.",
                "FINANCIAL_HISTORY_MISSING_BOOKING"
            );
        }

        events.push({
            eventType: "BOOKED",
            amountMinorUnits: newAmountMinorUnits,
            newAmountMinorUnits,
            historyCompleteness: "COMPLETE",
            idempotencyKey: eventKeys.booked,
        });
    }

    const isInitialBooking =
        statusChangedToConfirmed &&
        !hasExistingBooking &&
        history.events.length === 0;
    const shouldAdjust =
        amountChanged &&
        !isInitialBooking &&
        (
            hasExistingBooking ||
            history.hasLegacyIncompleteEvent ||
            orderBefore.status === "Confirmed"
        );

    if (shouldAdjust) {
        if (hasExistingBooking) {
            assertCompleteLedgerMatchesOrder(
                history,
                previousAmountMinorUnits
            );
        }

        const adjustmentMinorUnits =
            newAmountMinorUnits - previousAmountMinorUnits;
        events.push({
            eventType: "ADJUSTMENT",
            amountMinorUnits: adjustmentMinorUnits,
            previousAmountMinorUnits,
            newAmountMinorUnits,
            historyCompleteness:
                history.hasLegacyIncompleteEvent || !hasExistingBooking
                    ? "LEGACY_INCOMPLETE"
                    : "COMPLETE",
            idempotencyKey: eventKeys.adjustment,
        });
    }

    if (isCancelled && !wasCancelled) {
        if (hasExistingBooking) {
            assertCompleteLedgerMatchesOrder(
                history,
                previousAmountMinorUnits
            );
        }

        let ledgerAfterUpdates = history.netMinorUnits;
        if (shouldAdjust) {
            ledgerAfterUpdates +=
                newAmountMinorUnits - previousAmountMinorUnits;
        }

        const hasProvableLegacyHistory =
            history.events.length > 0 || orderBefore.status === "Confirmed";

        if (hasExistingBooking) {
            if (ledgerAfterUpdates <= 0n) {
                fail(
                    409,
                    "Financial history has no positive outstanding balance to reverse.",
                    "FINANCIAL_HISTORY_NOT_REVERSIBLE"
                );
            }

            events.push({
                eventType: "CANCELLATION",
                amountMinorUnits: -ledgerAfterUpdates,
                previousAmountMinorUnits: ledgerAfterUpdates,
                newAmountMinorUnits: 0n,
                historyCompleteness:
                    history.hasLegacyIncompleteEvent
                        ? "LEGACY_INCOMPLETE"
                        : "COMPLETE",
                idempotencyKey: eventKeys.cancellation,
            });
        } else if (hasProvableLegacyHistory) {
            if (ledgerAfterUpdates < 0n) {
                fail(
                    409,
                    "Negative legacy financial history cannot be reversed safely.",
                    "LEGACY_LEDGER_NOT_REVERSIBLE"
                );
            }

            if (ledgerAfterUpdates === 0n) {
                events.push({
                    eventType: "CANCELLATION",
                    amountMinorUnits: 0n,
                    previousAmountMinorUnits: 0n,
                    newAmountMinorUnits: 0n,
                    historyCompleteness: "LEGACY_INCOMPLETE",
                    legacyMarker: true,
                    idempotencyKey: eventKeys.cancellation,
                });
            } else {
                events.push({
                    eventType: "CANCELLATION",
                    amountMinorUnits: -ledgerAfterUpdates,
                    previousAmountMinorUnits: ledgerAfterUpdates,
                    newAmountMinorUnits: 0n,
                    historyCompleteness: "LEGACY_INCOMPLETE",
                    idempotencyKey: eventKeys.cancellation,
                });
            }
        }
    }

    return events;
};

/**
 * Applies full-order or status-only updates and derives their financial events atomically.
 * `actorId` must be the authenticated user ID; `updates` follows the existing Order update API.
 */
export const updateOrderWithFinancialEvents = async ({
    orderId,
    updates,
    actorId,
}) => {
    if (!isPlainObject(updates)) {
        fail(400, "Request body must be a JSON object.", "INVALID_ORDER_INPUT");
    }
    assertProtectedPaymentFields(updates);

    const normalizedOrderId = normalizeObjectId(
        orderId,
        "Invalid order ID.",
        "INVALID_ORDER_ID"
    );
    const normalizedActorId = normalizeObjectId(
        actorId,
        "Authenticated user is required.",
        "INVALID_ACTOR"
    );
    extractRequestedTotalAmounts(updates);

    await ensureEventIndexes();
    const eventKeys = makeEventKeys();

    return runTransaction(async (session) => {
        const coordinatedOrder = await acquireOrderCoordinationWrite(
            normalizedOrderId,
            session
        );
        if (!coordinatedOrder) {
            fail(404, "Order not found.", "ORDER_NOT_FOUND");
        }

        const orderBefore = await Order.findById(normalizedOrderId)
            .session(session);
        if (!orderBefore) {
            fail(404, "Order not found.", "ORDER_NOT_FOUND");
        }

        const history = await readFinancialHistory(
            normalizedOrderId,
            session
        );
        if (
            history.cancellationCount > 0 &&
            orderBefore.status !== "Cancelled"
        ) {
            fail(
                409,
                "Cancelled financial history cannot be reopened.",
                "INVALID_FINANCIAL_HISTORY"
            );
        }
        const previousAmountMinorUnits = parsePositiveAmount(
            orderBefore.payment?.totalAmount,
            "stored"
        );
        const updatesForPersistence = { ...updates };
        if (isPlainObject(updates.payment)) {
            const existingPayment = orderBefore.toObject().payment;
            delete updatesForPersistence.payment;
            updatesForPersistence.payment = {
                paymentMethod: existingPayment?.paymentMethod ?? "Cash",
                paymentStatus: existingPayment?.paymentStatus ?? "Pending",
                advancePaid: existingPayment?.advancePaid ?? 0,
                remainingAmount: existingPayment?.remainingAmount ?? orderBefore.payment?.remainingAmount ?? orderBefore.payment?.totalAmount,
                ledgerState: existingPayment?.ledgerState ?? "UNVERIFIED",
                ...existingPayment,
                ...updates.payment,
                paymentMethod: updates.payment.paymentMethod ?? existingPayment?.paymentMethod ?? "Cash",
                paymentStatus: updates.payment.paymentStatus ?? existingPayment?.paymentStatus ?? "Pending",
                advancePaid: updates.payment.advancePaid ?? existingPayment?.advancePaid ?? 0,
                remainingAmount: updates.payment.remainingAmount ?? existingPayment?.remainingAmount ?? orderBefore.payment?.remainingAmount ?? existingPayment?.totalAmount ?? orderBefore.payment?.totalAmount ?? updates.payment.totalAmount,
                ledgerState: updates.payment.ledgerState ?? existingPayment?.ledgerState ?? "UNVERIFIED",
            };
        }

        let orderAfter;
        try {
            orderAfter = await Order.findOneAndUpdate(
                {
                    _id: normalizedOrderId,
                    __v: coordinatedOrder.__v,
                },
                updatesForPersistence,
                {
                    returnDocument: "after",
                    runValidators: true,
                    upsert: false,
                    session,
                }
            )
                .session(session)
                .populate("customer", "name phone building flatNumber");
        } catch (error) {
            throw mapOrderValidationError(error);
        }

        if (!orderAfter) {
            const conflict = new Error("Order changed during financial update.");
            conflict.code = 112;
            throw conflict;
        }

        const newAmountMinorUnits = parsePositiveAmount(
            orderAfter.payment?.totalAmount,
            "stored"
        );
        const events = deriveUpdateEvents({
            orderBefore,
            orderAfter,
            history,
            previousAmountMinorUnits,
            newAmountMinorUnits,
            eventKeys,
        });

        if (events.length > 0) {
            await saveEvents({
                orderId: normalizedOrderId,
                actorId: normalizedActorId,
                session,
                events,
            });
        }

        const originalVersion = coordinatedOrder.__v - 1;
        const versionRestore = await Order.updateOne(
            {
                _id: normalizedOrderId,
                __v: coordinatedOrder.__v,
            },
            { $set: { __v: originalVersion } },
            { session, timestamps: false }
        );
        if (versionRestore.matchedCount !== 1) {
            const conflict = new Error("Order changed during financial update.");
            conflict.code = 112;
            throw conflict;
        }

        // Coordination is transactional, but legacy update responses keep their prior __v behavior.
        orderAfter.__v = originalVersion;
        return orderAfter;
    });
};
