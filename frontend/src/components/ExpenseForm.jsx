import { useRef, useState } from "react";
import API from "../services/api";

const categories = [
    "Ingredients",
    "Packaging",
    "Utilities",
    "Equipment",
    "Delivery",
    "Maintenance",
    "Marketing",
    "Other",
];

const paymentMethods = [
    "Cash",
    "UPI",
    "Card",
    "Bank Transfer",
    "Other",
];

const amountPattern = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/;
const maxAmountInMinorUnits = 99_999_999_999n;

const formatExpenseDateInput = (value) =>
    typeof value === "string" ? value.slice(0, 10) : "";

const isValidDate = (value) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        return false;
    }

    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(0);
    date.setUTCHours(0, 0, 0, 0);
    date.setUTCFullYear(year, month - 1, day);

    return (
        date.getUTCFullYear() === year &&
        date.getUTCMonth() === month - 1 &&
        date.getUTCDate() === day
    );
};

const validateForm = (formData) => {
    const errors = {};

    if (!isValidDate(formData.expenseDate)) {
        errors.expenseDate = "Enter a valid expense date.";
    }

    if (!amountPattern.test(formData.amount)) {
        errors.amount =
            "Enter a positive amount with up to 2 decimal places (maximum ₹999999999.99).";
    } else {
        const [whole, fraction = ""] = formData.amount.split(".");
        const minorUnits =
            BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0") || "0");

        if (minorUnits <= 0n || minorUnits > maxAmountInMinorUnits) {
            errors.amount =
                "Amount must be greater than zero and no more than ₹999999999.99.";
        }
    }

    if (!categories.includes(formData.category)) {
        errors.category = "Choose a valid category.";
    }

    if (!formData.description.trim()) {
        errors.description = "Description is required.";
    }

    if (!paymentMethods.includes(formData.paymentMethod)) {
        errors.paymentMethod = "Choose a valid payment method.";
    }

    return errors;
};

function ExpenseForm({ expense, onCancel, onSaved }) {
    const [formData, setFormData] = useState({
        expenseDate: formatExpenseDateInput(expense?.expenseDate) ||
            new Date().toISOString().slice(0, 10),
        amount: expense?.amount ?? "",
        category: expense?.category ?? categories[0],
        description: expense?.description ?? "",
        vendor: expense?.vendor ?? "",
        paymentMethod: expense?.paymentMethod ?? paymentMethods[0],
    });
    const [fieldErrors, setFieldErrors] = useState({});
    const [formError, setFormError] = useState("");
    const [isSaving, setIsSaving] = useState(false);
    const submissionInProgress = useRef(false);
    const isEditing = Boolean(expense);

    const handleChange = (event) => {
        const { name, value } = event.target;
        setFormData((currentData) => ({
            ...currentData,
            [name]: value,
        }));
        setFieldErrors((currentErrors) => ({
            ...currentErrors,
            [name]: "",
        }));
        setFormError("");
    };

    const handleSubmit = async (event) => {
        event.preventDefault();
        if (submissionInProgress.current) return;

        const errors = validateForm(formData);
        setFieldErrors(errors);
        setFormError("");
        if (Object.keys(errors).length > 0) return;

        const payload = {
            expenseDate: formData.expenseDate,
            amount: formData.amount,
            category: formData.category,
            description: formData.description.trim(),
            vendor: formData.vendor.trim(),
            paymentMethod: formData.paymentMethod,
        };

        submissionInProgress.current = true;
        setIsSaving(true);

        try {
            const response = isEditing
                ? await API.patch(`/expenses/${expense._id}`, payload)
                : await API.post("/expenses", payload);

            if (response.data?.success !== true) {
                throw new Error("The server did not confirm the expense save.");
            }

            onSaved(isEditing ? "Expense updated." : "Expense added.");
        } catch (requestError) {
            setFormError(
                requestError.response?.data?.message ||
                requestError.message ||
                `Failed to ${isEditing ? "update" : "create"} expense.`
            );
        } finally {
            submissionInProgress.current = false;
            setIsSaving(false);
        }
    };

    const inputClassName =
        "w-full min-w-0 rounded-lg border border-pink-100 bg-white px-3 py-2 text-slate-800 focus:outline-none focus:ring-2 focus:ring-pink-300 disabled:bg-gray-100";

    return (
        <section
            aria-labelledby="expense-form-heading"
            className="mb-6 rounded-xl border border-pink-100 bg-white p-4 shadow-sm sm:p-6"
        >
            <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h2
                        id="expense-form-heading"
                        className="text-xl font-semibold text-slate-800"
                    >
                        {isEditing ? "Edit expense" : "Add expense"}
                    </h2>
                    <p className="mt-1 text-sm text-gray-600">
                        Record the expense details. Financial records cannot be deleted.
                    </p>
                </div>
                <button
                    type="button"
                    onClick={onCancel}
                    disabled={isSaving}
                    className="min-h-11 rounded-lg px-3 font-semibold text-slate-600 hover:bg-gray-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 disabled:opacity-60"
                >
                    Close form
                </button>
            </div>

            {formError && (
                <div
                    role="alert"
                    className="mb-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700"
                >
                    {formError}
                </div>
            )}

            <form onSubmit={handleSubmit} noValidate className="grid gap-4 sm:grid-cols-2">
                <div>
                    <label
                        htmlFor="expense-date"
                        className="mb-1 block text-sm font-semibold text-slate-700"
                    >
                        Expense date
                    </label>
                    <input
                        id="expense-date"
                        name="expenseDate"
                        type="date"
                        value={formData.expenseDate}
                        onChange={handleChange}
                        required
                        disabled={isSaving}
                        aria-invalid={Boolean(fieldErrors.expenseDate)}
                        aria-describedby={fieldErrors.expenseDate
                            ? "expense-date-error"
                            : undefined}
                        className={inputClassName}
                    />
                    {fieldErrors.expenseDate && (
                        <p id="expense-date-error" className="mt-1 text-sm text-red-700">
                            {fieldErrors.expenseDate}
                        </p>
                    )}
                </div>

                <div>
                    <label
                        htmlFor="expense-amount"
                        className="mb-1 block text-sm font-semibold text-slate-700"
                    >
                        Amount (INR)
                    </label>
                    <input
                        id="expense-amount"
                        name="amount"
                        type="text"
                        inputMode="decimal"
                        autoComplete="off"
                        value={formData.amount}
                        onChange={handleChange}
                        required
                        disabled={isSaving}
                        aria-invalid={Boolean(fieldErrors.amount)}
                        aria-describedby={fieldErrors.amount
                            ? "expense-amount-error"
                            : undefined}
                        placeholder="e.g. 125.50"
                        className={inputClassName}
                    />
                    {fieldErrors.amount && (
                        <p id="expense-amount-error" className="mt-1 text-sm text-red-700">
                            {fieldErrors.amount}
                        </p>
                    )}
                </div>

                <div>
                    <label
                        htmlFor="expense-category"
                        className="mb-1 block text-sm font-semibold text-slate-700"
                    >
                        Category
                    </label>
                    <select
                        id="expense-category"
                        name="category"
                        value={formData.category}
                        onChange={handleChange}
                        required
                        disabled={isSaving}
                        aria-invalid={Boolean(fieldErrors.category)}
                        aria-describedby={fieldErrors.category
                            ? "expense-category-error"
                            : undefined}
                        className={inputClassName}
                    >
                        {categories.map((category) => (
                            <option key={category} value={category}>
                                {category}
                            </option>
                        ))}
                    </select>
                    {fieldErrors.category && (
                        <p id="expense-category-error" className="mt-1 text-sm text-red-700">
                            {fieldErrors.category}
                        </p>
                    )}
                </div>

                <div>
                    <label
                        htmlFor="expense-payment-method"
                        className="mb-1 block text-sm font-semibold text-slate-700"
                    >
                        Payment method
                    </label>
                    <select
                        id="expense-payment-method"
                        name="paymentMethod"
                        value={formData.paymentMethod}
                        onChange={handleChange}
                        required
                        disabled={isSaving}
                        aria-invalid={Boolean(fieldErrors.paymentMethod)}
                        aria-describedby={fieldErrors.paymentMethod
                            ? "expense-payment-method-error"
                            : undefined}
                        className={inputClassName}
                    >
                        {paymentMethods.map((paymentMethod) => (
                            <option key={paymentMethod} value={paymentMethod}>
                                {paymentMethod}
                            </option>
                        ))}
                    </select>
                    {fieldErrors.paymentMethod && (
                        <p
                            id="expense-payment-method-error"
                            className="mt-1 text-sm text-red-700"
                        >
                            {fieldErrors.paymentMethod}
                        </p>
                    )}
                </div>

                <div className="sm:col-span-2">
                    <label
                        htmlFor="expense-description"
                        className="mb-1 block text-sm font-semibold text-slate-700"
                    >
                        Description
                    </label>
                    <input
                        id="expense-description"
                        name="description"
                        type="text"
                        value={formData.description}
                        onChange={handleChange}
                        required
                        disabled={isSaving}
                        aria-invalid={Boolean(fieldErrors.description)}
                        aria-describedby={fieldErrors.description
                            ? "expense-description-error"
                            : undefined}
                        className={inputClassName}
                    />
                    {fieldErrors.description && (
                        <p
                            id="expense-description-error"
                            className="mt-1 text-sm text-red-700"
                        >
                            {fieldErrors.description}
                        </p>
                    )}
                </div>

                <div className="sm:col-span-2">
                    <label
                        htmlFor="expense-vendor"
                        className="mb-1 block text-sm font-semibold text-slate-700"
                    >
                        Vendor <span className="font-normal text-gray-500">(optional)</span>
                    </label>
                    <input
                        id="expense-vendor"
                        name="vendor"
                        type="text"
                        value={formData.vendor}
                        onChange={handleChange}
                        disabled={isSaving}
                        className={inputClassName}
                    />
                </div>

                <div className="flex flex-wrap justify-end gap-3 pt-2 sm:col-span-2">
                    <button
                        type="button"
                        onClick={onCancel}
                        disabled={isSaving}
                        className="min-h-11 rounded-lg border border-gray-300 px-4 py-2 font-semibold text-slate-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 disabled:opacity-60"
                    >
                        Cancel
                    </button>
                    <button
                        type="submit"
                        disabled={isSaving}
                        className="min-h-11 rounded-lg bg-pink-600 px-5 py-2 font-semibold text-white hover:bg-pink-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                        {isSaving
                            ? "Saving..."
                            : isEditing
                                ? "Save changes"
                                : "Add expense"}
                    </button>
                </div>
            </form>
        </section>
    );
}

export default ExpenseForm;
