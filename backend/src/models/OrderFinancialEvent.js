import mongoose from "mongoose";

const eventTypes = ["BOOKED", "ADJUSTMENT", "CANCELLATION"];
const historyCompletenessValues = ["COMPLETE", "LEGACY_INCOMPLETE"];
const amountPattern = /^-?(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/;
const MAX_AMOUNT_IN_MINOR_UNITS = 99_999_999_999n;

const inputIsExactDecimal = (value) =>
    typeof value === "string" ||
    value instanceof mongoose.Types.Decimal128;

const toMinorUnits = (value) => {
    if (value == null || typeof value.toString !== "function") {
        return null;
    }

    const amount = value.toString();
    if (!amountPattern.test(amount)) {
        return null;
    }

    const isNegative = amount.startsWith("-");
    const unsignedAmount = isNegative ? amount.slice(1) : amount;
    const [whole, fraction = ""] = unsignedAmount.split(".");
    const minorUnits =
        BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0") || "0");

    if (minorUnits > MAX_AMOUNT_IN_MINOR_UNITS) {
        return null;
    }

    return isNegative ? -minorUnits : minorUnits;
};

const isValidAmount = (value) => toMinorUnits(value) !== null;

const decimalField = (fieldName, { required = false } = {}) => ({
    type: mongoose.Schema.Types.Decimal128,
    required,
    set(value) {
        if (value != null && this?.$locals) {
            this.$locals[`${fieldName}InputIsExactDecimal`] =
                inputIsExactDecimal(value);
        }

        return value;
    },
    validate: {
        validator(value) {
            return (
                this?.$locals?.[`${fieldName}InputIsExactDecimal`] !== false &&
                isValidAmount(value)
            );
        },
        message:
            "Amount must be an exact decimal string with at most 2 decimal places and no more than 999999999.99 in absolute value.",
    },
});

const serializeDecimalFields = (_doc, ret) => {
    for (const field of [
        "amount",
        "previousAmount",
        "newAmount",
    ]) {
        if (ret[field] != null) {
            ret[field] = ret[field].toString();
        }
    }

    return ret;
};

const orderFinancialEventSchema = new mongoose.Schema(
    {
        order: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Order",
            required: true,
            immutable: true,
        },

        eventType: {
            type: String,
            required: true,
            enum: eventTypes,
            immutable: true,
        },

        amount: {
            ...decimalField("amount", { required: true }),
            immutable: true,
        },

        occurredAt: {
            type: Date,
            required: true,
            default: Date.now,
            immutable: true,
        },

        actor: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            immutable: true,
        },

        reason: {
            type: String,
            trim: true,
            immutable: true,
        },

        idempotencyKey: {
            type: String,
            required: true,
            trim: true,
            minlength: 1,
            immutable: true,
        },

        previousAmount: {
            ...decimalField("previousAmount"),
            immutable: true,
        },

        newAmount: {
            ...decimalField("newAmount"),
            immutable: true,
        },

        historyCompleteness: {
            type: String,
            required: true,
            enum: historyCompletenessValues,
            immutable: true,
        },

        legacyMarker: {
            type: Boolean,
            default: false,
            immutable: true,
        },
    },
    {
        toJSON: {
            transform: serializeDecimalFields,
        },
        toObject: {
            transform: serializeDecimalFields,
        },
    }
);

orderFinancialEventSchema.pre("validate", function () {
    const amount = toMinorUnits(this.amount);

    if (this.eventType === "BOOKED") {
        const newAmount = toMinorUnits(this.newAmount);

        if (amount === null || amount <= 0n) {
            this.invalidate("amount", "A BOOKED event amount must be positive.");
        }

        if (newAmount === null || newAmount !== amount) {
            this.invalidate(
                "newAmount",
                "A BOOKED event requires newAmount to match its positive amount."
            );
        }

        if (this.previousAmount != null) {
            this.invalidate(
                "previousAmount",
                "A BOOKED event cannot have a previous amount snapshot."
            );
        }

        if (this.historyCompleteness !== "COMPLETE") {
            this.invalidate(
                "historyCompleteness",
                "A BOOKED event must start a complete financial history."
            );
        }
    }

    if (this.eventType === "ADJUSTMENT") {
        const previousAmount = toMinorUnits(this.previousAmount);
        const newAmount = toMinorUnits(this.newAmount);

        if (previousAmount === null || previousAmount < 0n) {
            this.invalidate(
                "previousAmount",
                "An ADJUSTMENT requires a non-negative previous amount."
            );
        }

        if (newAmount === null || newAmount < 0n) {
            this.invalidate(
                "newAmount",
                "An ADJUSTMENT requires a non-negative new amount."
            );
        }

        if (amount === null || amount === 0n) {
            this.invalidate(
                "amount",
                "An ADJUSTMENT event amount must be non-zero."
            );
        } else if (
            previousAmount !== null &&
            newAmount !== null &&
            amount !== newAmount - previousAmount
        ) {
            this.invalidate(
                "amount",
                "An ADJUSTMENT amount must equal newAmount minus previousAmount."
            );
        }
    }

    if (this.eventType === "CANCELLATION") {
        const previousAmount = toMinorUnits(this.previousAmount);
        const newAmount = toMinorUnits(this.newAmount);
        const isLegacyZeroMarker =
            amount === 0n &&
            this.historyCompleteness === "LEGACY_INCOMPLETE" &&
            this.legacyMarker === true &&
            previousAmount === 0n &&
            newAmount === 0n;

        if (amount === null || (amount >= 0n && !isLegacyZeroMarker)) {
            this.invalidate(
                "amount",
                "A CANCELLATION event amount must be negative unless it is an explicitly marked legacy zero cancellation."
            );
        }

        if (
            previousAmount === null ||
            previousAmount < 0n ||
            newAmount === null ||
            newAmount < 0n
        ) {
            this.invalidate(
                "previousAmount",
                "A CANCELLATION requires non-negative reversal snapshots."
            );
            this.invalidate(
                "newAmount",
                "A CANCELLATION requires non-negative reversal snapshots."
            );
        } else if (
            !isLegacyZeroMarker &&
            (
                newAmount !== 0n ||
                amount === null ||
                amount !== newAmount - previousAmount
            )
        ) {
            this.invalidate(
                "amount",
                "A CANCELLATION must reverse its previous amount to zero."
            );
        }
    }

    if (
        this.legacyMarker &&
        !(
            this.eventType === "CANCELLATION" &&
            amount === 0n &&
            this.historyCompleteness === "LEGACY_INCOMPLETE"
        )
    ) {
        this.invalidate(
            "legacyMarker",
            "The legacy marker is reserved for zero-value legacy cancellations."
        );
    }
});

const appendOnlyError = () =>
    new Error(
        "Order financial events are append-only and cannot be modified or deleted."
    );

orderFinancialEventSchema.pre("save", function () {
    if (!this.isNew) {
        throw appendOnlyError();
    }
});

const queryMutationOperations = [
    "updateOne",
    "updateMany",
    "findOneAndUpdate",
    "replaceOne",
    "findOneAndReplace",
    "deleteOne",
    "deleteMany",
    "findOneAndDelete",
];

for (const operation of queryMutationOperations) {
    orderFinancialEventSchema.pre(
        operation,
        { document: false, query: true },
        function () {
            throw appendOnlyError();
        }
    );
}

orderFinancialEventSchema.pre(
    "deleteOne",
    { document: true, query: false },
    function () {
        throw appendOnlyError();
    }
);

orderFinancialEventSchema.pre("bulkWrite", function (operations) {
    const containsMutation = operations.some(
        (operation) =>
            !operation ||
            Object.keys(operation).length !== 1 ||
            !Object.prototype.hasOwnProperty.call(operation, "insertOne")
    );

    if (containsMutation) {
        throw appendOnlyError();
    }
});

orderFinancialEventSchema.index(
    { idempotencyKey: 1 },
    {
        unique: true,
        name: "order_financial_event_idempotency_key_unique",
    }
);

orderFinancialEventSchema.index(
    { order: 1, occurredAt: 1, _id: 1 },
    { name: "order_financial_event_order_chronology_v1" }
);

const OrderFinancialEvent = mongoose.model(
    "OrderFinancialEvent",
    orderFinancialEventSchema
);

export default OrderFinancialEvent;
