
import mongoose from "mongoose";
import bcrypt from "bcryptjs";

const userSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: true,
            trim: true,
        },

        email: {
            type: String,
            required: true,
            unique: true,
            trim: true,
            lowercase: true,
            match: [/\S+@\S+\.\S+/, "Please enter a valid email address"],
        },

        password: {
            type: String,
            required: true,
            minlength: 8,
            select: false,
        },

        phone: {
            type: String,
            unique: true,
            trim: true,
            match: [/^\d{10}$/, "Please enter a valid 10-digit phone number"],
        },

        role: {
            type: String,
            enum: ["owner", "employee"],
            required: true,
        },

        isActive: {
            type: Boolean,
            default: true,
        },

        tokenVersion: {
            type: Number,
            default: 0,
            select: false,
        },
    },
    {
        timestamps: true,
    }
);

// Only one owner can exist in this bakery.
userSchema.index(
    { role: 1 },
    {
        unique: true,
        partialFilterExpression: { role: "owner" },
        name: "single_bakery_owner",
    }
);

// Hash password before saving.
userSchema.pre("save", async function () {
    if (!this.isModified("password")) return;

    this.password = await bcrypt.hash(this.password, 10);
});

userSchema.methods.comparePassword = async function (enteredPassword) {
    return bcrypt.compare(enteredPassword, this.password);
};

const User = mongoose.model("User", userSchema);

export default User;
