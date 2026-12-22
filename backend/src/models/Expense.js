import mongoose from "mongoose";

const categories = [
    "Ingredients",
    "Packaging",
    "Utilities",
    "Equipment",
    "Delivery",
    "Maintenance",
    "Marketing",
    "Other",
];

const paymentMethods = [
    "Cash",
    "UPI",
    "Card",
    "Bank Transfer",
    "Other",
];

const amountPattern = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/;
const MAX_AMOUNT_IN_MINOR_UNITS = 99_999_999_999n;

const isValidAmount = (value) => {
    if (value == null || typeof value.toString !== "function") {
        return false;
    }

    const amount = value.toString();
    if (!amountPattern.test(amount)) {
        return false;
    }

    const [whole, fraction = ""] = amount.split(".");
    const minorUnits =
        BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0") || "0");

    return minorUnits > 0n && minorUnits <= MAX_AMOUNT_IN_MINOR_UNITS;
};

const expenseSchema = new mongoose.Schema(
    {
        expenseDate: {
            type: Date,
            required: true,
        },

        amount: {
            type: mongoose.Schema.Types.Decimal128,
            required: true,
            set(value) {
                if (this?.$locals) {
                    // Strings are external inputs; Decimal128 is allowed internally and when hydrating.
                    this.$locals.expenseAmountInputValid =
                        typeof value === "string" ||
                        value instanceof mongoose.Types.Decimal128;
                }

                return value;
            },
            validate: {
                validator(value) {
                    return this?.$locals?.expenseAmountInputValid !== false &&
                        isValidAmount(value);
                },
                message:
                    "Amount must be a positive decimal string with at most 2 decimal places and no more than 999999999.99.",
            },
        },

        category: {
            type: String,
            required: true,
            enum: categories,
        },

        description: {
            type: String,
            required: true,
            trim: true,
            minlength: 1,
        },

        vendor: {
            type: String,
            trim: true,
        },

        paymentMethod: {
            type: String,
            required: true,
            enum: paymentMethods,
        },

        createdBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            immutable: true,
        },

        updatedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
        },

        isVoided: {
            type: Boolean,
            default: false,
        },

        voidReason: {
            type: String,
            trim: true,
        },
    },
    {
        timestamps: true,
        toJSON: {
            transform: (doc, ret) => {
                if (ret.amount != null) {
                    ret.amount = ret.amount.toString();
                }

                return ret;
            },
        },
    }
);

expenseSchema.pre("validate", async function () {
    const hasVoidReason =
        this.voidReason !== undefined && this.voidReason !== null;

    if (this.isVoided && !this.voidReason?.trim()) {
        this.invalidate(
            "voidReason",
            "A non-empty void reason is required for voided expenses."
        );
    } else if (!this.isVoided && hasVoidReason) {
        this.invalidate(
            "voidReason",
            "A void reason is allowed only for voided expenses."
        );
    }

    // Query updates bypass this document hook and require service-level guards.
    if (
        !this.isNew &&
        (
            (this.isModified("isVoided") && !this.isVoided) ||
            this.isModified("voidReason")
        )
    ) {
        const persistedExpense = await this.constructor
            .findById(this._id)
            .select("isVoided voidReason")
            .lean();

        if (persistedExpense?.isVoided) {
            if (this.isModified("isVoided") && !this.isVoided) {
                this.invalidate(
                    "isVoided",
                    "A voided expense cannot be unvoided."
                );
            }

            if (
                this.isModified("voidReason") &&
                this.voidReason !== persistedExpense.voidReason
            ) {
                this.invalidate(
                    "voidReason",
                    "A void reason cannot be changed after an expense is voided."
                );
            }
        }
    }
});

expenseSchema.index(
    { expenseDate: -1, _id: -1 },
    { name: "expense_date_v1" }
);

expenseSchema.index(
    { category: 1, expenseDate: -1, _id: -1 },
    { name: "expense_category_date_v1" }
);

const Expense = mongoose.model("Expense", expenseSchema);

export default Expense;
