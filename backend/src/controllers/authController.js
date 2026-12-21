
import jwt from "jsonwebtoken";
import User from "../models/User.js";

const publicUser = (user) => ({
    id: user._id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: user.role,
});

const generateToken = (user) => {
    return jwt.sign(
        {
            id: user._id,
            role: user.role,
            tokenVersion: user.tokenVersion,
        },
        process.env.JWT_SECRET,
        {
            expiresIn: process.env.JWT_EXPIRES_IN || "7d",
        }
    );
};

// Check whether initial owner setup is complete.
export const getSetupStatus = async (req, res, next) => {
    try {
        const ownerExists = await User.exists({ role: "owner" });

        return res.status(200).json({
            success: true,
            setupRequired: !ownerExists,
        });
    } catch (error) {
        return next(error);
    }
};

// Public registration is only for the first owner.
export const register = async (req, res, next) => {
    try {
        const { name, email, password, phone } = req.body;

        const normalizedName = String(name || "").trim();
        const normalizedEmail = String(email || "").trim().toLowerCase();
        const normalizedPhone = String(phone || "").trim();

        if (
            !normalizedName ||
            !normalizedEmail ||
            !password ||
            !normalizedPhone
        ) {
            return res.status(400).json({
                success: false,
                message: "Name, email, phone and password are required.",
            });
        }

        if (!/^\S+@\S+\.\S+$/.test(normalizedEmail)) {
            return res.status(400).json({
                success: false,
                message: "Invalid email address.",
            });
        }

        if (typeof password !== "string" || password.length < 8) {
            return res.status(400).json({
                success: false,
                message: "Password must contain at least 8 characters.",
            });
        }

        if (!/^\d{10}$/.test(normalizedPhone)) {
            return res.status(400).json({
                success: false,
                message: "Enter a valid 10-digit phone number.",
            });
        }

        // Close public owner registration after initial setup.
        if (await User.exists({ role: "owner" })) {
            return res.status(403).json({
                success: false,
                message: "Owner setup is already complete.",
            });
        }

        const duplicate = await User.findOne({
            $or: [
                { email: normalizedEmail },
                { phone: normalizedPhone },
            ],
        });

        if (duplicate) {
            return res.status(409).json({
                success: false,
                message: "Email or phone number already exists.",
            });
        }

        const user = await User.create({
            name: normalizedName,
            email: normalizedEmail,
            phone: normalizedPhone,
            password,
            role: "owner",
        });

        return res.status(201).json({
            success: true,
            token: generateToken(user),
            user: publicUser(user),
        });
    } catch (error) {
        if (error.code === 11000) {
            return res.status(409).json({
                success: false,
                message: "An account with this email or phone already exists, or owner setup is already complete.",
            });
        }

        return next(error);
    }
};

// Both owner and employees can login.
export const login = async (req, res, next) => {
    try {
        const email = String(req.body.email || "").trim().toLowerCase();
        const password = req.body.password;

        if (!email || !password) {
            return res.status(400).json({
                success: false,
                message: "Email and password are required.",
            });
        }

        const user = await User.findOne({ email })
            .select("+password +tokenVersion");

        if (!user || !(await user.comparePassword(password))) {
            return res.status(401).json({
                success: false,
                message: "Invalid email or password.",
            });
        }

        if (!user.isActive) {
            return res.status(403).json({
                success: false,
                message: "Your account has been deactivated. Contact the owner.",
            });
        }

        return res.status(200).json({
            success: true,
            token: generateToken(user),
            user: publicUser(user),
        });
    } catch (error) {
        return next(error);
    }
};

// Return currently authenticated user.
export const getMe = async (req, res, next) => {
    try {
        const user = await User.findById(req.user.id);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User not found.",
            });
        }

        return res.status(200).json({
            success: true,
            user: publicUser(user),
        });
    } catch (error) {
        return next(error);
    }
};
