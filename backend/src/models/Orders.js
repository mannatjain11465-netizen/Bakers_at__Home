import mongoose from "mongoose";

const reconciliationSchema = new mongoose.Schema(
  {
    actorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    reconciledAt: {
      type: Date,
      required: true,
    },
    reason: {
      type: String,
      required: true,
      trim: true,
    },
    idempotencyKey: {
      type: String,
      required: true,
      trim: true,
    },
    requestHash: {
      type: String,
      required: true,
      trim: true,
    },
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
{
  customer: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Customer",
    required: true,
  },

  occasion: {
    type: String,
    required: true,
  },

  celebrant: {
    name: String,
    relation: String,
    gender: String,
    age: Number,
  },

  guestCount: Number,

  deliveryDate: {
    type: Date,
    required: true,
  },

  deliveryTime: {
    type: String,
    required: true,
  },

  orderType: {
    type: String,
    enum: ["Pickup", "Delivery"],
    required: true,
  },

  address: String,

  items: {
    type: [
      {
        category: {
          type: String,
          required: true,
        },

        name: {
          type: String,
          required: true,
        },

        quantity: {
          type: Number,
          required: true,
        },

        unit: {
          type: String,
          enum: ["cake", "box", "jar", "piece"],
          required: true,
        },

        weight: Number,

        flavour: String,

        unitPrice: {
          type: Number,
          required: true,
        },
      },
    ],

    validate: {
      validator: (arr) => arr.length > 0,
      message: "Order must contain at least one item",
    },
  },

  payment: {
    totalAmount: {
      type: Number,
      required: true,
    },

    paymentMethod: {
      type: String,
      enum: ["Cash", "Google Pay"],
      default: "Cash",
    },

    paymentStatus: {
      type: String,
      enum: ["Pending", "Partially Paid", "Paid"],
      default: "Pending",
    },

    advancePaid: {
      type: Number,
      default: 0,
    },

    remainingAmount: {
      type: Number,
      required: true,
    },

    ledgerState: {
      type: String,
      enum: ["UNVERIFIED", "VERIFIED"],
      default: "UNVERIFIED",
    },

    reconciliation: {
      type: reconciliationSchema,
      default: undefined,
    },
  },

  status: {
    type: String,
    enum: [
      "Inquiry",
      "Confirmed",
      "In Progress",
      "Ready",
      "Delivered",
      "Cancelled",
    ],
    default: "Inquiry",
  },

  discussionNotes: String,

  referenceImages: [String],
},
{
  timestamps: true,
}
);

orderSchema.post("init", function () {
  const reconciliation = this.payment?.reconciliation;
  if (reconciliation) this.$locals.originalReconciliation = reconciliation.toObject();
});

orderSchema.post("save", function () {
  const reconciliation = this.payment?.reconciliation;
  if (reconciliation) this.$locals.originalReconciliation = reconciliation.toObject();
  else delete this.$locals.originalReconciliation;
});

orderSchema.pre("validate", function () {
  const original = this.$locals.originalReconciliation;
  const current = this.payment?.reconciliation;
  if (!original) return;
  if (!current) {
    this.invalidate("payment.reconciliation", "Payment reconciliation metadata is immutable.");
    return;
  }
  for (const field of ["actorId", "reconciledAt", "reason", "idempotencyKey", "requestHash"]) {
    const before = original[field]?.toString?.() ?? original[field];
    const after = current[field]?.toString?.() ?? current[field];
    if (before !== after) {
      this.invalidate(`payment.reconciliation.${field}`, "Payment reconciliation metadata is immutable.");
    }
  }
});

const Order = mongoose.model("Order", orderSchema);

export default Order;
