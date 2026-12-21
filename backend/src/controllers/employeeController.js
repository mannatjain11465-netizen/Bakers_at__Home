
import mongoose from "mongoose";
import User from "../models/User.js";

const publicEmployee = (employee) => ({
    id: employee._id,
    name: employee.name,
    email: employee.email,
    phone: employee.phone,
    role: employee.role,
    isActive: employee.isActive,
    createdAt: employee.createdAt,
    updatedAt: employee.updatedAt,
});

const isValidId = (id) => mongoose.Types.ObjectId.isValid(id);

const handleError = (error, res) => {
    if (error.code === 11000) {
        const field = Object.keys(error.keyPattern || {})[0];

        return res.status(409).json({
            success: false,
            message: `${field || "Field"} already exists.`,
        });
    }

    if (error.name === "ValidationError") {
        return res.status(400).json({
            success: false,
            message: error.message,
        });
    }

    return res.status(500).json({
        success: false,
        message: "Internal server error.",
    });
};

// Get all employees.
export const getEmployees = async (req, res) => {
    try {
        const employees = await User.find({
            role: "employee",
        }).sort({ createdAt: -1 });

        return res.status(200).json({
            success: true,
            count: employees.length,
            data: employees.map(publicEmployee),
        });
    } catch (error) {
        return handleError(error, res);
    }
};

// Create employee.
export const createEmployee = async (req, res) => {
    try {
        const name = String(req.body.name || "").trim();
        const email = String(req.body.email || "").trim().toLowerCase();
        const phone = String(req.body.phone || "").trim();
        const { password } = req.body;

        if (!name || !email || !phone || !password) {
            return res.status(400).json({
                success: false,
                message: "Name, email, phone and password are required.",
            });
        }

        if (!/^\S+@\S+\.\S+$/.test(email)) {
            return res.status(400).json({
                success: false,
                message: "Invalid email address.",
            });
        }

        if (!/^\d{10}$/.test(phone)) {
            return res.status(400).json({
                success: false,
                message: "Phone must contain exactly 10 digits.",
            });
        }

        if (typeof password !== "string" || password.length < 8) {
            return res.status(400).json({
                success: false,
                message: "Password must contain at least 8 characters.",
            });
        }

        const employee = await User.create({
            name,
            email,
            phone,
            password,
            role: "employee",
        });

        return res.status(201).json({
            success: true,
            message: "Employee created successfully.",
            data: publicEmployee(employee),
        });
    } catch (error) {
        return handleError(error, res);
    }
};

// Get employee by ID.
export const getEmployeeById = async (req, res) => {
    try {
        const { id } = req.params;

        if (!isValidId(id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid employee ID.",
            });
        }

        const employee = await User.findOne({
            _id: id,
            role: "employee",
        });

        if (!employee) {
            return res.status(404).json({
                success: false,
                message: "Employee not found.",
            });
        }

        return res.status(200).json({
            success: true,
            data: publicEmployee(employee),
        });
    } catch (error) {
        return handleError(error, res);
    }
};

// Update employee details.
export const updateEmployee = async (req, res) => {
    try {
        const { id } = req.params;

        if (!isValidId(id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid employee ID.",
            });
        }

        const employee = await User.findOne({
            _id: id,
            role: "employee",
        });

        if (!employee) {
            return res.status(404).json({
                success: false,
                message: "Employee not found.",
            });
        }

        const { name, email, phone } = req.body;

        if (name !== undefined) {
            if (typeof name !== "string" || !name.trim()) {
                return res.status(400).json({
                    success: false,
                    message: "Name cannot be empty.",
                });
            }
            employee.name = name.trim();
        }

        if (email !== undefined) {
            if (typeof email !== "string" ||
                !/^\S+@\S+\.\S+$/.test(email.trim())) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid email address.",
                });
            }
            employee.email = email.trim().toLowerCase();
        }

        if (phone !== undefined) {
            if (typeof phone !== "string" ||
                !/^\d{10}$/.test(phone.trim())) {
                return res.status(400).json({
                    success: false,
                    message: "Phone must contain exactly 10 digits.",
                });
            }
            employee.phone = phone.trim();
        }

        await employee.save();

        return res.status(200).json({
            success: true,
            message: "Employee updated successfully.",
            data: publicEmployee(employee),
        });
    } catch (error) {
        return handleError(error, res);
    }
};

// Deactivate employee instead of permanently deleting.
export const deleteEmployee = async (req, res) => {
    try {
        const { id } = req.params;

        if (!isValidId(id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid employee ID.",
            });
        }

        const employee = await User.findOne({
            _id: id,
            role: "employee",
        }).select("+tokenVersion");

        if (!employee) {
            return res.status(404).json({
                success: false,
                message: "Employee not found.",
            });
        }

        if (!employee.isActive) {
            return res.status(400).json({
                success: false,
                message: "Employee is already deactivated.",
            });
        }

        employee.isActive = false;
        employee.tokenVersion += 1;

        await employee.save();

        return res.status(200).json({
            success: true,
            message: "Employee deactivated successfully.",
            data: publicEmployee(employee),
        });
    } catch (error) {
        return handleError(error, res);
    }
};

// Reactivate employee.
export const reactivateEmployee = async (req, res) => {
    try {
        const { id } = req.params;

        if (!isValidId(id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid employee ID.",
            });
        }

        const employee = await User.findOne({
            _id: id,
            role: "employee",
        }).select("+tokenVersion");

        if (!employee) {
            return res.status(404).json({
                success: false,
                message: "Employee not found.",
            });
        }

        if (employee.isActive) {
            return res.status(400).json({
                success: false,
                message: "Employee is already active.",
            });
        }

        employee.isActive = true;
        await employee.save();

        return res.status(200).json({
            success: true,
            message: "Employee reactivated successfully.",
            data: publicEmployee(employee),
        });
    } catch (error) {
        return handleError(error, res);
    }
};
