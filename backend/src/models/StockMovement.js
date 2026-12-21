import mongoose from "mongoose";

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

const isValidNonNegativeStock = (value) =>
    Number.isFinite(value) &&
    value >= 0 &&
    toThousandths(value) !== null;

const stockMovementSchema = new mongoose.Schema(
    {
        ingredient: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Ingredient",
            required: true,
            immutable: true,
        },

        type: {
            type: String,
            enum: ["IN", "OUT", "ADJUSTMENT"],
            required: true,
            immutable: true,
        },

        quantity: {
            type: Number,
            required: true,
            validate: {
                validator: (value) =>
                    Number.isFinite(value) &&
                    value > 0 &&
                    toThousandths(value) !== null,
                message:
                    "Quantity must be finite, positive, and exactly representable in safe thousandths.",
            },
            immutable: true,
        },

        unit: {
            type: String,
            enum: ["g", "ml", "pcs"],
            required: true,
            immutable: true,
        },

        previousStock: {
            type: Number,
            required: true,
            min: 0,
            validate: {
                validator: isValidNonNegativeStock,
                message:
                    "Previous stock must be finite, non-negative, and have at most 3 decimal places.",
            },
            immutable: true,
        },

        newStock: {
            type: Number,
            required: true,
            min: 0,
            validate: {
                validator: isValidNonNegativeStock,
                message:
                    "New stock must be finite, non-negative, and have at most 3 decimal places.",
            },
            immutable: true,
        },

        adjustmentDirection: {
            type: String,
            enum: ["INCREASE", "DECREASE"],
            required() {
                return this.type === "ADJUSTMENT";
            },
            validate: {
                validator(value) {
                    return this.type === "ADJUSTMENT"
                        ? ["INCREASE", "DECREASE"].includes(value)
                        : value === undefined;
                },
                message:
                    "Adjustment direction is required only for ADJUSTMENT movements.",
            },
            immutable: true,
        },

        reason: {
            type: String,
            required: true,
            trim: true,
            minlength: 1,
            immutable: true,
        },

        performedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            immutable: true,
        },

        productionConsumption: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "ProductionConsumption",
            immutable: true,
            validate: {
                validator(value) {
                    return value == null || this.type === "OUT";
                },
                message:
                    "Only OUT movements can reference a production consumption.",
            },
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
    },
    {
        timestamps: true,
    }
);

stockMovementSchema.pre("validate", function () {
    if (this.unit === "pcs") {
        for (const field of ["quantity", "previousStock", "newStock"]) {
            const value = this[field];

            if (Number.isFinite(value) && !Number.isInteger(value)) {
                this.invalidate(
                    field,
                    `${field} must be a whole number for pcs.`
                );
            }
        }
    }

    const previous = toThousandths(this.previousStock);
    const quantity = toThousandths(this.quantity);
    const actualNewStock = toThousandths(this.newStock);

    if (
        !["IN", "OUT", "ADJUSTMENT"].includes(this.type) ||
        previous === null ||
        quantity === null ||
        actualNewStock === null ||
        this.quantity <= 0
    ) {
        return;
    }

    let expectedNewStock;

    if (this.type === "IN") {
        if (this.adjustmentDirection !== undefined) {
            this.invalidate(
                "adjustmentDirection",
                "Adjustment direction is not allowed for IN movements."
            );
            return;
        }

        expectedNewStock = previous + quantity;
    } else if (this.type === "OUT") {
        if (this.adjustmentDirection !== undefined) {
            this.invalidate(
                "adjustmentDirection",
                "Adjustment direction is not allowed for OUT movements."
            );
            return;
        }

        expectedNewStock = previous - quantity;
    } else {
        if (!["INCREASE", "DECREASE"].includes(this.adjustmentDirection)) {
            return;
        }

        expectedNewStock =
            this.adjustmentDirection === "INCREASE"
                ? previous + quantity
                : previous - quantity;
    }

    if (expectedNewStock < 0n || actualNewStock !== expectedNewStock) {
        this.invalidate(
            "newStock",
            "New stock must match the movement type, quantity, previous stock, and adjustment direction."
        );
    }
});

stockMovementSchema.index(
    { ingredient: 1, createdAt: -1, _id: -1 },
    { name: "ingredient_movement_history_v2" }
);

stockMovementSchema.index(
    { createdAt: -1, _id: -1 },
    { name: "global_movement_history" }
);

stockMovementSchema.index(
    { idempotencyKey: 1 },
    {
        unique: true,
        name: "stock_movement_idempotency_key_unique",
    }
);

const StockMovement = mongoose.model("StockMovement", stockMovementSchema);

export default StockMovement;
