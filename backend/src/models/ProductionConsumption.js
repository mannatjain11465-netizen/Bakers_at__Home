import mongoose from "mongoose";

const productionConsumptionSchema = new mongoose.Schema(
    {
        order: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Order",
            required: true,
            immutable: true,
        },

        performedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
            immutable: true,
        },

        reason: {
            type: String,
            required: true,
            trim: true,
            minlength: 1,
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

        movements: {
            type: [
                {
                    type: mongoose.Schema.Types.ObjectId,
                    ref: "StockMovement",
                },
            ],
            default: [],
        },
    },
    {
        timestamps: true,
    }
);

productionConsumptionSchema.index(
    { idempotencyKey: 1 },
    {
        unique: true,
        name: "production_consumption_idempotency_key_unique",
    }
);

productionConsumptionSchema.index(
    { order: 1, createdAt: -1, _id: -1 },
    { name: "production_consumption_order_history_v1" }
);

const ProductionConsumption = mongoose.model(
    "ProductionConsumption",
    productionConsumptionSchema
);

export default ProductionConsumption;
