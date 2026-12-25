import mongoose from "mongoose";

const pattern = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/;
const toMinor = (value) => {
    const text = value?.toString?.() ?? "";
    if (!pattern.test(text)) return null;
    const [whole, fraction = ""] = text.split(".");
    return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
};
const appendOnlyError = () => new Error("Payment reconciliation reservations are append-only and cannot be modified or deleted.");

const schema = new mongoose.Schema({
    order: { type: mongoose.Schema.Types.ObjectId, ref: "Order", required: true, immutable: true },
    openingBalance: {
        type: mongoose.Schema.Types.Decimal128,
        required: true,
        immutable: true,
        validate: { validator: (value) => { const minor = toMinor(value); return minor !== null && minor >= 0n && minor <= 99_999_999_999n; }, message: "Opening balance must be a non-negative exact decimal amount." },
    },
    reason: { type: String, required: true, trim: true, minlength: 1, immutable: true },
    actorId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, immutable: true },
    idempotencyKey: { type: String, required: true, trim: true, minlength: 1, immutable: true },
    requestHash: { type: String, required: true, trim: true, minlength: 1, immutable: true },
    status: { type: String, required: true, enum: ["POSTED"], default: "POSTED", immutable: true },
    createdAt: { type: Date, required: true, default: Date.now, immutable: true },
}, { timestamps: false, toJSON: { transform: (_doc, ret) => { if (ret.openingBalance) ret.openingBalance = ret.openingBalance.toString(); return ret; } } });

schema.pre("save", function () { if (!this.isNew) throw appendOnlyError(); });
for (const operation of ["updateOne", "updateMany", "findOneAndUpdate", "replaceOne", "findOneAndReplace", "deleteOne", "deleteMany", "findOneAndDelete"]) {
    schema.pre(operation, { document: false, query: true }, () => { throw appendOnlyError(); });
}
schema.pre("deleteOne", { document: true, query: false }, () => { throw appendOnlyError(); });
schema.pre("bulkWrite", function (operations) { if (operations.some((operation) => !operation || Object.keys(operation).length !== 1 || !operation.insertOne)) throw appendOnlyError(); });
schema.index({ idempotencyKey: 1 }, { unique: true, name: "payment_reconciliation_idempotency_key_unique" });
schema.index({ order: 1 }, { unique: true, name: "payment_reconciliation_order_unique" });

export default mongoose.model("PaymentReconciliationReservation", schema);
