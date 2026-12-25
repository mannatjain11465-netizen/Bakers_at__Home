import mongoose from "mongoose";

const transactionTypes = ["RECEIPT", "REFUND", "OPENING_BALANCE"];
const paymentMethods = ["Cash", "Google Pay"];
const amountPattern = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/;
const MAX_AMOUNT_IN_MINOR_UNITS = 99_999_999_999n;

const inputIsExactDecimal = (value) =>
    typeof value === "string" ||
    value instanceof mongoose.Types.Decimal128;
    
const toMinorUnits = (value) => {
    if (value == null || typeof value.toString !== "function") return null;

    const amount = value.toString();
    if (!amountPattern.test(amount)) return null;

    const [whole, fraction = ""] = amount.split(".");
    const minorUnits =
        BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0") || "0");

    if (minorUnits <= 0n || minorUnits > MAX_AMOUNT_IN_MINOR_UNITS) {
        return null;
    }

    return minorUnits;
};

const decimalField = (fieldName) => ({
    type: mongoose.Schema.Types.Decimal128,
    required: true,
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
                toMinorUnits(value) !== null
            );
        },
        message:
            "Amount must be an exact positive decimal string with at most 2 decimal places and no more than 999999999.99.",
    },
});

const serializeDecimalFields = (_doc, ret) => {
    if (ret.amount != null) ret.amount = ret.amount.toString();
    return ret;
};

const paymentTransactionSchema = new mongoose.Schema(
    {
        order: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Order",
            required: true,
            immutable: true,
        },

        type: {
            type: String,
            required: true,
            enum: transactionTypes,
            immutable: true,
        },

        amount: {
            ...decimalField("amount"),
            immutable: true,
        },

        paymentMethod: {
            type: String,
            enum: paymentMethods,
            immutable: true,
        },

        reason: {
            type: String,
            trim: true,
            immutable: true,
        },

        occurredAt: {
            type: Date,
            required: true,
            default: Date.now,
            immutable: true,
        },

        performedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            immutable: true,
        },

        idempotencyKey: {
            type: String,
            required: true,
            trim: true,
            minlength: 1,
            immutable: true,
        },

        requestHash: {
            type: String,
            required: true,
            trim: true,
            minlength: 1,
            immutable: true,
        },

        status: {
            type: String,
            required: true,
            enum: ["POSTED"],
            default: "POSTED",
            immutable: true,
        },
    },
    {
        toJSON: { transform: serializeDecimalFields },
        toObject: { transform: serializeDecimalFields },
    }
);

paymentTransactionSchema.pre("validate", function () {
    const reason = typeof this.reason === "string" ? this.reason.trim() : "";

    if (this.type === "RECEIPT" && !this.paymentMethod) {
        this.invalidate(
            "paymentMethod",
            "A RECEIPT requires a payment method."
        );
    }

    if (
        (this.type === "REFUND" || this.type === "OPENING_BALANCE") &&
        !reason
    ) {
        this.invalidate(
            "reason",
            `${this.type} requires a non-empty reason.`
        );
    }
});

const appendOnlyError = () =>
    new Error(
        "Payment transactions are append-only and cannot be modified or deleted."
    );

paymentTransactionSchema.pre("save", function () {
    if (!this.isNew) throw appendOnlyError();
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
    paymentTransactionSchema.pre(
        operation,
        { document: false, query: true },
        function () {
            throw appendOnlyError();
        }
    );
}

paymentTransactionSchema.pre(
    "deleteOne",
    { document: true, query: false },
    function () {
        throw appendOnlyError();
    }
);

paymentTransactionSchema.pre("bulkWrite", function (operations) {
    const containsMutation = operations.some(
        (operation) =>
            !operation ||
            Object.keys(operation).length !== 1 ||
            !Object.prototype.hasOwnProperty.call(operation, "insertOne")
    );

    if (containsMutation) throw appendOnlyError();
});

paymentTransactionSchema.index(
    { idempotencyKey: 1 },
    {
        unique: true,
        name: "payment_transaction_idempotency_key_unique",
    }
);

paymentTransactionSchema.index(
    { order: 1, occurredAt: 1, _id: 1 },
    { name: "payment_transaction_order_chronology_v1" }
);

const PaymentTransaction = mongoose.model(
    "PaymentTransaction",
    paymentTransactionSchema
);

export default PaymentTransaction;
