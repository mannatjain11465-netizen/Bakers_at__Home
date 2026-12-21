import { useRef, useState } from "react";
import API from "../services/api";

const decimalStringPattern = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const maxDecimal128Digits = 34;
const minDecimal128Exponent = -6176;
const maxDecimal128Exponent = 6111;
const maxStockMagnitude = Number.MAX_SAFE_INTEGER / 1000;

const isValidMinimumStock = (value, unit) => {
    if (
        !Number.isFinite(value) ||
        value < 0 ||
        value > maxStockMagnitude ||
        (unit === "pcs" && !Number.isInteger(value))
    ) {
        return false;
    }

    const thousandths = Math.round(value * 1000);
    return Number.isSafeInteger(thousandths) && thousandths / 1000 === value;
};

const isValidCostPerUnit = (value) => {
    if (
        typeof value !== "string" ||
        value.length === 0 ||
        value.length >= 7000 ||
        !decimalStringPattern.test(value)
    ) {
        return false;
    }

    const [wholePart = "", fractionalPart = ""] = value.split(".");
    const digits = wholePart + fractionalPart;
    const firstNonZeroIndex = digits.search(/[1-9]/);

    if (firstNonZeroIndex === -1) {
        return true;
    }

    const significantDigits = digits.slice(firstNonZeroIndex);
    const trailingZeroMatch = significantDigits.match(/0+$/);
    const trailingZeros = trailingZeroMatch ? trailingZeroMatch[0].length : 0;
    const excessDigits = Math.max(0, significantDigits.length - maxDecimal128Digits);

    if (excessDigits > trailingZeros) {
        return false;
    }

    const exponentAfterPrecisionLimit = -fractionalPart.length + excessDigits;
    const exponentAfterRemovingTrailingZeros = -fractionalPart.length + trailingZeros;

    return (
        exponentAfterPrecisionLimit <= maxDecimal128Exponent &&
        exponentAfterRemovingTrailingZeros >= minDecimal128Exponent
    );
};

function IngredientForm({ ingredient, onCancel, onSaved }) {
    const [formData, setFormData] = useState({
        name: ingredient?.name ?? "",
        category: ingredient?.category ?? "",
        unit: ingredient?.unit ?? "g",
        minimumStock: String(ingredient?.minimumStock ?? 0),
        costPerUnit: ingredient?.costPerUnit ?? "",
    });
    const [isSaving, setIsSaving] = useState(false);
    const [error, setError] = useState("");
    const submissionInProgress = useRef(false);
    const isEditing = Boolean(ingredient);

    const handleChange = (event) => {
        setFormData((currentData) => ({
            ...currentData,
            [event.target.name]: event.target.value,
        }));
    };

    const handleSubmit = async (event) => {
        event.preventDefault();
        if (submissionInProgress.current) {
            return;
        }

        setError("");

        if (!formData.name.trim()) {
            setError("Name is required and cannot be empty.");
            return;
        }

        if (!formData.category.trim()) {
            setError("Category is required and cannot be empty.");
            return;
        }

        const minimumStock = Number(formData.minimumStock);
        if (
            formData.minimumStock.trim() === "" ||
            !isValidMinimumStock(minimumStock, formData.unit)
        ) {
            setError(
                formData.unit === "pcs"
                    ? "Minimum stock must be a finite, non-negative whole number for pcs, within the supported range."
                    : "Minimum stock must be finite, non-negative, and exactly representable in safe thousandths."
            );
            return;
        }

        if (!isValidCostPerUnit(formData.costPerUnit)) {
            setError("costPerUnit must be a non-negative decimal string.");
            return;
        }

        submissionInProgress.current = true;
        setIsSaving(true);

        try {
            const payload = {
                name: formData.name.trim(),
                category: formData.category.trim(),
                minimumStock,
                costPerUnit: formData.costPerUnit,
            };

            if (isEditing) {
                await API.patch(`/ingredients/${ingredient._id}`, payload);
                window.alert("Ingredient updated successfully.");
            } else {
                await API.post("/ingredients", {
                    ...payload,
                    unit: formData.unit,
                });
                window.alert("Ingredient created successfully.");
            }

            onSaved();
        } catch (requestError) {
            setError(
                requestError.response?.data?.message ||
                `Failed to ${isEditing ? "update" : "create"} ingredient.`
            );
        } finally {
            submissionInProgress.current = false;
            setIsSaving(false);
        }
    };

    return (
        <section
            aria-labelledby="ingredient-form-heading"
            className="mb-6 rounded-xl border border-pink-100 bg-white p-5 shadow-sm"
        >
            <h3
                id="ingredient-form-heading"
                className="mb-4 text-lg font-semibold text-slate-800"
            >
                {isEditing ? "Edit Ingredient" : "Add Ingredient"}
            </h3>

            {error && (
                <p role="alert" className="mb-4 rounded-lg bg-red-50 p-3 text-red-700">
                    {error}
                </p>
            )}

            <form onSubmit={handleSubmit} className="grid gap-4 sm:grid-cols-2">
                <div>
                    <label
                        htmlFor="ingredient-name"
                        className="mb-1 block text-sm font-semibold text-slate-700"
                    >
                        Name
                    </label>
                    <input
                        id="ingredient-name"
                        name="name"
                        type="text"
                        value={formData.name}
                        onChange={handleChange}
                        required
                        className="w-full rounded-lg border border-pink-100 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300"
                    />
                </div>

                <div>
                    <label
                        htmlFor="ingredient-category"
                        className="mb-1 block text-sm font-semibold text-slate-700"
                    >
                        Category
                    </label>
                    <input
                        id="ingredient-category"
                        name="category"
                        type="text"
                        value={formData.category}
                        onChange={handleChange}
                        required
                        className="w-full rounded-lg border border-pink-100 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300"
                    />
                </div>

                <div>
                    <label
                        htmlFor="ingredient-unit"
                        className="mb-1 block text-sm font-semibold text-slate-700"
                    >
                        Unit
                    </label>
                    <select
                        id="ingredient-unit"
                        name="unit"
                        value={formData.unit}
                        onChange={handleChange}
                        disabled={isEditing}
                        className="w-full rounded-lg border border-pink-100 bg-white px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300 disabled:bg-gray-100"
                    >
                        <option value="g">g</option>
                        <option value="ml">ml</option>
                        <option value="pcs">pcs</option>
                    </select>
                    {isEditing && (
                        <p className="mt-1 text-xs text-gray-500">
                            Unit cannot be changed after creation.
                        </p>
                    )}
                </div>

                <div>
                    <label
                        htmlFor="ingredient-minimum-stock"
                        className="mb-1 block text-sm font-semibold text-slate-700"
                    >
                        Minimum stock
                    </label>
                    <input
                        id="ingredient-minimum-stock"
                        name="minimumStock"
                        type="number"
                        min="0"
                        step={formData.unit === "pcs" ? "1" : "0.001"}
                        value={formData.minimumStock}
                        onChange={handleChange}
                        required
                        className="w-full rounded-lg border border-pink-100 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300"
                    />
                </div>

                <div>
                    <label
                        htmlFor="ingredient-cost-per-unit"
                        className="mb-1 block text-sm font-semibold text-slate-700"
                    >
                        Cost per unit
                    </label>
                    <input
                        id="ingredient-cost-per-unit"
                        name="costPerUnit"
                        type="text"
                        inputMode="decimal"
                        value={formData.costPerUnit}
                        onChange={handleChange}
                        required
                        className="w-full rounded-lg border border-pink-100 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300"
                    />
                </div>

                <p className="self-end text-sm text-gray-500 sm:col-span-2">
                    Current stock is read-only here and is changed through Stock Operations.
                </p>

                <div className="flex justify-end gap-3 sm:col-span-2">
                    <button
                        type="button"
                        onClick={onCancel}
                        disabled={isSaving}
                        className="rounded-lg border border-gray-300 px-4 py-2 font-semibold text-slate-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 disabled:opacity-60"
                    >
                        Cancel
                    </button>
                    <button
                        type="submit"
                        disabled={isSaving}
                        className="rounded-lg bg-pink-600 px-4 py-2 font-semibold text-white hover:bg-pink-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                        {isSaving
                            ? "Saving..."
                            : isEditing
                                ? "Save Changes"
                                : "Create Ingredient"}
                    </button>
                </div>
            </form>
        </section>
    );
}

export default IngredientForm;
