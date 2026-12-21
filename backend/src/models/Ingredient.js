import mongoose from "mongoose";

const isFiniteNonNegativeDecimal = (value) => {
    if (value == null) return false;

    const text = value.toString();

    return !["NaN", "Infinity", "-Infinity", "+Infinity"].includes(text) &&
        !text.startsWith("-");
};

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
                validator: Number.isFinite,
                message: "Current stock must be finite.",
            },
        },

        minimumStock: {
            type: Number,
            required: true,
            default: 0,
            min: 0,
            validate: {
                validator: Number.isFinite,
                message: "Minimum stock must be finite.",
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
