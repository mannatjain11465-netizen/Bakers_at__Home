import mongoose from "mongoose";
import Ingredient from "../models/Ingredient.js";

const createFields = [
    "name",
    "category",
    "unit",
    "minimumStock",
    "costPerUnit",
];

const updateFields = [
    "name",
    "category",
    "minimumStock",
    "costPerUnit",
];

const decimalStringPattern = /^(?:\d+(?:\.\d+)?|\.\d+)$/;

const isValidId = (id) =>
    typeof id === "string" && /^[0-9a-fA-F]{24}$/.test(id);

const isPlainObject = (value) =>
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value);

const isValidText = (value) =>
    typeof value === "string" && value.trim().length > 0;

const isValidMinimumStock = (value, unit) =>
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    (unit !== "pcs" || Number.isInteger(value));

const isValidCostPerUnit = (value) => {
    if (typeof value !== "string" || !decimalStringPattern.test(value)) {
        return false;
    }

    try {
        const decimal = mongoose.Types.Decimal128.fromString(value);
        return !["NaN", "Infinity", "-Infinity", "+Infinity"].includes(
            decimal.toString()
        );
    } catch {
        return false;
    }
};

const serializeIngredient = (ingredient, includeCost) => {
    const data = {
        _id: ingredient._id,
        name: ingredient.name,
        category: ingredient.category,
        unit: ingredient.unit,
        currentStock: ingredient.currentStock,
        minimumStock: ingredient.minimumStock,
        isActive: ingredient.isActive,
        createdAt: ingredient.createdAt,
        updatedAt: ingredient.updatedAt,
    };

    if (includeCost) {
        data.costPerUnit = ingredient.costPerUnit.toString();
    }

    return data;
};

const handleError = (error, res) => {
    if (error.code === 11000) {
        return res.status(409).json({
            success: false,
            message: "An ingredient with this name already exists.",
        });
    }

    if (
        error.name === "ValidationError" ||
        error.name === "CastError"
    ) {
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

const validateBodyObject = (body, res) => {
    if (!isPlainObject(body)) {
        res.status(400).json({
            success: false,
            message: "Request body must be a JSON object.",
        });
        return false;
    }

    return true;
};

const rejectUnexpectedFields = (body, allowedFields, res) => {
    const unexpectedField = Object.keys(body).find(
        (field) => !allowedFields.includes(field)
    );

    if (!unexpectedField) return false;

    let message = `Field '${unexpectedField}' is not allowed.`;

    if (unexpectedField === "currentStock") {
        message = "currentStock cannot be set through ingredient CRUD.";
    } else if (unexpectedField === "unit") {
        message = "unit cannot be changed after ingredient creation.";
    } else if (unexpectedField === "isActive") {
        message = "Use the status endpoint to change isActive.";
    }

    res.status(400).json({
        success: false,
        message,
    });
    return true;
};

export const getIngredients = async (req, res) => {
    try {
        const requestedStatus = req.query.isActive;
        let filter = { isActive: true };

        if (requestedStatus === "true") {
            filter = { isActive: true };
        } else if (requestedStatus === "false") {
            filter = { isActive: false };
        } else if (requestedStatus === "all") {
            filter = {};
        } else if (requestedStatus !== undefined) {
            return res.status(400).json({
                success: false,
                message: "isActive must be 'true', 'false', or 'all'.",
            });
        }

        const ingredients = await Ingredient.find(filter)
            .sort({ createdAt: -1 });

        const includeCost = req.user?.role === "owner";

        return res.status(200).json({
            success: true,
            count: ingredients.length,
            data: ingredients.map((ingredient) =>
                serializeIngredient(ingredient, includeCost)
            ),
        });
    } catch (error) {
        return handleError(error, res);
    }
};

export const getIngredientById = async (req, res) => {
    try {
        const { id } = req.params;

        if (!isValidId(id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid ingredient ID.",
            });
        }

        const ingredient = await Ingredient.findById(id);

        if (!ingredient) {
            return res.status(404).json({
                success: false,
                message: "Ingredient not found.",
            });
        }

        return res.status(200).json({
            success: true,
            data: serializeIngredient(
                ingredient,
                req.user?.role === "owner"
            ),
        });
    } catch (error) {
        return handleError(error, res);
    }
};

export const createIngredient = async (req, res) => {
    try {
        if (!validateBodyObject(req.body, res)) return;

        if (rejectUnexpectedFields(req.body, createFields, res)) return;

        const { name, category, unit, minimumStock, costPerUnit } = req.body;

        if (!isValidText(name)) {
            return res.status(400).json({
                success: false,
                message: "Name is required and cannot be empty.",
            });
        }

        if (!isValidText(category)) {
            return res.status(400).json({
                success: false,
                message: "Category is required and cannot be empty.",
            });
        }

        if (!["g", "ml", "pcs"].includes(unit)) {
            return res.status(400).json({
                success: false,
                message: "Unit must be 'g', 'ml', or 'pcs'.",
            });
        }

        if (
            minimumStock !== undefined &&
            !isValidMinimumStock(minimumStock, unit)
        ) {
            return res.status(400).json({
                success: false,
                message: unit === "pcs"
                    ? "Minimum stock must be a finite, non-negative whole number for pcs."
                    : "Minimum stock must be a finite, non-negative number.",
            });
        }

        if (!isValidCostPerUnit(costPerUnit)) {
            return res.status(400).json({
                success: false,
                message: "costPerUnit must be a non-negative decimal string.",
            });
        }

        const ingredient = new Ingredient({
            name: name.trim(),
            category: category.trim(),
            unit,
            costPerUnit,
        });

        if (minimumStock !== undefined) {
            ingredient.minimumStock = minimumStock;
        }

        await ingredient.save();

        return res.status(201).json({
            success: true,
            data: serializeIngredient(ingredient, true),
        });
    } catch (error) {
        return handleError(error, res);
    }
};

export const updateIngredient = async (req, res) => {
    try {
        const { id } = req.params;

        if (!isValidId(id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid ingredient ID.",
            });
        }

        if (!validateBodyObject(req.body, res)) return;

        if (rejectUnexpectedFields(req.body, updateFields, res)) return;

        if (Object.keys(req.body).length === 0) {
            return res.status(400).json({
                success: false,
                message: "At least one editable field is required.",
            });
        }

        const ingredient = await Ingredient.findById(id);

        if (!ingredient) {
            return res.status(404).json({
                success: false,
                message: "Ingredient not found.",
            });
        }

        const { name, category, minimumStock, costPerUnit } = req.body;

        if (name !== undefined) {
            if (!isValidText(name)) {
                return res.status(400).json({
                    success: false,
                    message: "Name cannot be empty.",
                });
            }
            ingredient.name = name.trim();
        }

        if (category !== undefined) {
            if (!isValidText(category)) {
                return res.status(400).json({
                    success: false,
                    message: "Category cannot be empty.",
                });
            }
            ingredient.category = category.trim();
        }

        if (
            minimumStock !== undefined &&
            !isValidMinimumStock(minimumStock, ingredient.unit)
        ) {
            return res.status(400).json({
                success: false,
                message: ingredient.unit === "pcs"
                    ? "Minimum stock must be a finite, non-negative whole number for pcs."
                    : "Minimum stock must be a finite, non-negative number.",
            });
        }

        if (minimumStock !== undefined) {
            ingredient.minimumStock = minimumStock;
        }

        if (costPerUnit !== undefined) {
            if (!isValidCostPerUnit(costPerUnit)) {
                return res.status(400).json({
                    success: false,
                    message: "costPerUnit must be a non-negative decimal string.",
                });
            }
            ingredient.costPerUnit = costPerUnit;
        }

        await ingredient.save();

        return res.status(200).json({
            success: true,
            data: serializeIngredient(ingredient, true),
        });
    } catch (error) {
        return handleError(error, res);
    }
};

export const updateIngredientStatus = async (req, res) => {
    try {
        const { id } = req.params;

        if (!isValidId(id)) {
            return res.status(400).json({
                success: false,
                message: "Invalid ingredient ID.",
            });
        }

        if (!validateBodyObject(req.body, res)) return;

        if (rejectUnexpectedFields(req.body, ["isActive"], res)) return;

        if (typeof req.body.isActive !== "boolean") {
            return res.status(400).json({
                success: false,
                message: "isActive must be a boolean.",
            });
        }

        const ingredient = await Ingredient.findById(id);

        if (!ingredient) {
            return res.status(404).json({
                success: false,
                message: "Ingredient not found.",
            });
        }

        if (ingredient.isActive === req.body.isActive) {
            return res.status(400).json({
                success: false,
                message: req.body.isActive
                    ? "Ingredient is already active."
                    : "Ingredient is already inactive.",
            });
        }

        ingredient.isActive = req.body.isActive;
        await ingredient.save();

        return res.status(200).json({
            success: true,
            message: req.body.isActive
                ? "Ingredient activated successfully."
                : "Ingredient deactivated successfully.",
            data: serializeIngredient(ingredient, true),
        });
    } catch (error) {
        return handleError(error, res);
    }
};
