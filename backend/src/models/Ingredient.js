import mongoose from "mongoose";

const isFiniteNonNegativeDecimal = (value) => {
    if (value == null) return false;

    const text = value.toString();

    return !["NaN", "Infinity", "-Infinity", "+Infinity"].includes(text) &&
        !text.startsWith("-");
};

const MAX_STOCK_MAGNITUDE = Number.MAX_SAFE_INTEGER / 1000;

const toThousandths = (value) => {
    if (
        !Number.isFinite(value) ||
        value < 0 ||
        value > MAX_STOCK_MAGNITUDE
    ) {
        return null;
    }

    const thousandths = Math.round(value * 1000);

    if (
        !Number.isSafeInteger(thousandths) ||
        thousandths / 1000 !== value
    ) {
        return null;
    }

    return BigInt(thousandths);
};

const isValidStockValue = (value) =>
    Number.isFinite(value) &&
    value >= 0 &&
    toThousandths(value) !== null;

const ingredientSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: true,
            trim: true,
            minlength: 1,
        },

        category: {
            type: String,
            required: true,
            trim: true,
            minlength: 1,
        },

        unit: {
            type: String,
            required: true,
            enum: ["g", "ml", "pcs"],
            immutable: true,
        },

        currentStock: {
            type: Number,
            required: true,
            default: 0,
            min: 0,
            validate: {
                validator: isValidStockValue,
                message:
                    "Current stock must be finite, non-negative, and exactly representable in safe thousandths.",
            },
        },

        minimumStock: {
            type: Number,
            required: true,
            default: 0,
            min: 0,
            validate: {
                validator: isValidStockValue,
                message:
                    "Minimum stock must be finite, non-negative, and exactly representable in safe thousandths.",
            },
        },

        costPerUnit: {
            type: mongoose.Schema.Types.Decimal128,
            required: true,
            validate: {
                validator: isFiniteNonNegativeDecimal,
                message: "Cost per unit must be a finite, non-negative amount.",
            },
        },

        isActive: {
            type: Boolean,
            default: true,
        },
    },
    {
        timestamps: true,
        toJSON: {
            transform: (doc, ret) => {
                if (doc.costPerUnit != null) {
                    ret.costPerUnit = doc.costPerUnit.toString();
                }

                return ret;
            },
        },
    }
);

ingredientSchema.pre("validate", function () {
    if (this.unit !== "pcs") return;

    if (Number.isFinite(this.currentStock) &&
        !Number.isInteger(this.currentStock)) {
        this.invalidate("currentStock", "Stock in pieces must be a whole number.");
    }

    if (Number.isFinite(this.minimumStock) &&
        !Number.isInteger(this.minimumStock)) {
        this.invalidate("minimumStock", "Minimum stock in pieces must be a whole number.");
    }
});

ingredientSchema.index(
    { name: 1 },
    {
        unique: true,
        collation: { locale: "en", strength: 2 },
        name: "ingredient_name_ci_unique",
    }
);

const Ingredient = mongoose.model("Ingredient", ingredientSchema);

export default Ingredient;
