import { useEffect, useRef, useState } from "react";
import { Navigate } from "react-router-dom";
import { FiDollarSign, FiEdit2, FiPlus, FiSlash } from "react-icons/fi";
import ExpenseAnalytics from "../components/ExpenseAnalytics";
import ExpenseForm from "../components/ExpenseForm";
import Layout from "../components/Layout";
import API from "../services/api";

const pageSize = 25;
const expenseCategories = [
    "Ingredients",
    "Packaging",
    "Utilities",
    "Equipment",
    "Delivery",
    "Maintenance",
    "Marketing",
    "Other",
];

const createEmptyFilters = () => ({
    from: "",
    to: "",
    category: "",
});

const getFilterParams = (filters) => Object.fromEntries(
    Object.entries(filters).filter(([, value]) => value !== "")
);

const getStoredUser = () => {
    try {
        const user = JSON.parse(localStorage.getItem("user"));
        return user && typeof user === "object" && !Array.isArray(user)
            ? user
            : null;
    } catch {
        return null;
    }
};

const formatExpenseDate = (value) => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(value)) {
        return "Date unavailable";
    }

    const date = new Date(`${value.slice(0, 10)}T00:00:00.000Z`);
    return Number.isFinite(date.getTime())
        ? date.toLocaleDateString("en-IN", {
            day: "numeric",
            month: "short",
            year: "numeric",
            timeZone: "UTC",
        })
        : "Date unavailable";
};

const formatAmount = (value) =>
    typeof value === "string" ? `₹${value}` : "—";

function Expenses() {
    const isOwner = getStoredUser()?.role === "owner";
    const [expenses, setExpenses] = useState([]);
    const [pagination, setPagination] = useState({
        page: 1,
        hasMore: false,
        nextPage: null,
    });
    const [page, setPage] = useState(1);
    const [reloadVersion, setReloadVersion] = useState(0);
    const [isLoading, setIsLoading] = useState(true);
    const [loadError, setLoadError] = useState("");
    const [draftFilters, setDraftFilters] = useState(createEmptyFilters);
    const [appliedFilters, setAppliedFilters] = useState(createEmptyFilters);
    const [filterError, setFilterError] = useState("");
    const [summaryData, setSummaryData] = useState(null);
    const [isSummaryLoading, setIsSummaryLoading] = useState(true);
    const [summaryError, setSummaryError] = useState("");
    const [successMessage, setSuccessMessage] = useState("");
    const [editingExpense, setEditingExpense] = useState(null);
    const [isCreateFormOpen, setIsCreateFormOpen] = useState(false);
    const [expenseToVoid, setExpenseToVoid] = useState(null);
    const [voidReason, setVoidReason] = useState("");
    const [voidError, setVoidError] = useState("");
    const [isVoiding, setIsVoiding] = useState(false);
    const [voidingExpenseId, setVoidingExpenseId] = useState(null);
    const voidSubmissionInProgress = useRef(false);
    const isVoidingRef = useRef(false);
    const dialogRef = useRef(null);
    const reasonInputRef = useRef(null);
    const voidTriggerRef = useRef(null);

    useEffect(() => {
        if (!isOwner) return undefined;

        let isCurrentRequest = true;

        API.get("/expenses", {
            params: {
                ...getFilterParams(appliedFilters),
                page,
                limit: pageSize,
            },
        })
            .then((response) => {
                if (!isCurrentRequest) return;

                const result = response.data;
                if (
                    result?.success !== true ||
                    !Array.isArray(result.data) ||
                    !result.pagination ||
                    result.pagination.page !== page ||
                    typeof result.pagination.hasMore !== "boolean"
                ) {
                    setExpenses([]);
                    setLoadError("The expenses response was invalid.");
                    return;
                }

                setExpenses(result.data);
                setPagination(result.pagination);
            })
            .catch((requestError) => {
                if (isCurrentRequest) {
                    setLoadError(
                        requestError.response?.data?.message ||
                        "Failed to load expenses."
                    );
                }
            })
            .finally(() => {
                if (isCurrentRequest) setIsLoading(false);
            });

        return () => {
            isCurrentRequest = false;
        };
    }, [isOwner, page, reloadVersion, appliedFilters]);

    useEffect(() => {
        if (!isOwner) return undefined;

        let isCurrentRequest = true;

        API.get("/expenses/summary", {
            params: getFilterParams(appliedFilters),
        })
            .then((response) => {
                if (!isCurrentRequest) return;

                const result = response.data?.data;
                if (
                    response.data?.success !== true ||
                    !result ||
                    typeof result.totalAmount !== "string" ||
                    !Number.isSafeInteger(result.expenseCount) ||
                    !Array.isArray(result.categoryBreakdown) ||
                    !result.categoryBreakdown.every((item) =>
                        item &&
                        typeof item.category === "string" &&
                        typeof item.totalAmount === "string" &&
                        Number.isSafeInteger(item.expenseCount)
                    ) ||
                    !Array.isArray(result.monthlyBreakdown) ||
                    !result.monthlyBreakdown.every((item) =>
                        item &&
                        typeof item.month === "string" &&
                        typeof item.totalAmount === "string" &&
                        Number.isSafeInteger(item.expenseCount)
                    )
                ) {
                    setSummaryData(null);
                    setSummaryError("The expense summary response was invalid.");
                    return;
                }

                setSummaryData(result);
            })
            .catch((requestError) => {
                if (isCurrentRequest) {
                    setSummaryData(null);
                    setSummaryError(
                        requestError.response?.data?.message ||
                        "Failed to load expense analytics."
                    );
                }
            })
            .finally(() => {
                if (isCurrentRequest) setIsSummaryLoading(false);
            });

        return () => {
            isCurrentRequest = false;
        };
    }, [isOwner, appliedFilters, reloadVersion]);

    useEffect(() => {
        if (!expenseToVoid) return undefined;

        const previousOverflow = document.body.style.overflow;
        document.body.style.overflow = "hidden";
        reasonInputRef.current?.focus();

        const focusableElements = () => Array.from(
            dialogRef.current?.querySelectorAll(
                "button:not([disabled]), textarea:not([disabled])"
            ) ?? []
        ).filter((element) => element.getClientRects().length > 0);

        const handleDialogKeyDown = (event) => {
            if (event.key === "Escape" && !isVoidingRef.current) {
                event.preventDefault();
                setExpenseToVoid(null);
                return;
            }

            if (event.key !== "Tab") return;
            const elements = focusableElements();
            if (elements.length === 0) {
                event.preventDefault();
                dialogRef.current?.focus();
                return;
            }

            const firstElement = elements[0];
            const lastElement = elements[elements.length - 1];
            if (
                event.shiftKey &&
                document.activeElement === firstElement
            ) {
                event.preventDefault();
                lastElement.focus();
            } else if (
                !event.shiftKey &&
                document.activeElement === lastElement
            ) {
                event.preventDefault();
                firstElement.focus();
            }
        };

        window.addEventListener("keydown", handleDialogKeyDown);
        return () => {
            document.body.style.overflow = previousOverflow;
            window.removeEventListener("keydown", handleDialogKeyDown);
            window.requestAnimationFrame(() => {
                if (voidTriggerRef.current?.isConnected) {
                    voidTriggerRef.current.focus();
                }
            });
        };
    }, [expenseToVoid]);

    if (!isOwner) {
        return <Navigate to="/dashboard" replace />;
    }

    const refreshExpenses = () => {
        setIsLoading(true);
        setLoadError("");
        setIsSummaryLoading(true);
        setSummaryError("");
        setReloadVersion((version) => version + 1);
    };

    const changePage = (nextPage) => {
        setIsLoading(true);
        setLoadError("");
        setPage(nextPage);
    };

    const applyFilterValues = (nextFilters) => {
        if (
            nextFilters.from &&
            nextFilters.to &&
            nextFilters.from > nextFilters.to
        ) {
            setFilterError("The start date must be on or before the end date.");
            return;
        }

        setFilterError("");
        setIsLoading(true);
        setLoadError("");
        setIsSummaryLoading(true);
        setSummaryError("");
        setAppliedFilters(nextFilters);
        setPage(1);
        setReloadVersion((version) => version + 1);
    };

    const handleApplyFilters = (event) => {
        event.preventDefault();
        applyFilterValues(draftFilters);
    };

    const clearFilters = () => {
        const clearedFilters = createEmptyFilters();
        setDraftFilters(clearedFilters);
        applyFilterValues(clearedFilters);
    };

    const retrySummary = () => {
        refreshExpenses();
    };

    const hasAppliedFilters = Boolean(
        appliedFilters.from || appliedFilters.to || appliedFilters.category
    );

    const handleExpenseSaved = (message) => {
        setEditingExpense(null);
        setIsCreateFormOpen(false);
        setSuccessMessage(message);
        refreshExpenses();
    };

    const openCreateForm = () => {
        setEditingExpense(null);
        setIsCreateFormOpen(true);
        setSuccessMessage("");
    };

    const openEditForm = (expense) => {
        setIsCreateFormOpen(false);
        setEditingExpense(expense);
        setSuccessMessage("");
    };

    const closeExpenseForm = () => {
        setEditingExpense(null);
        setIsCreateFormOpen(false);
    };

    const openVoidDialog = (expense, event) => {
        voidTriggerRef.current = event.currentTarget;
        setVoidReason("");
        setVoidError("");
        setExpenseToVoid(expense);
        setSuccessMessage("");
    };

    const closeVoidDialog = () => {
        if (isVoiding) return;
        setExpenseToVoid(null);
        setVoidReason("");
        setVoidError("");
    };

    const confirmVoid = async () => {
        if (voidSubmissionInProgress.current || !expenseToVoid) return;

        const reason = voidReason.trim();
        if (!reason) {
            setVoidError("A void reason is required.");
            reasonInputRef.current?.focus();
            return;
        }

        voidSubmissionInProgress.current = true;
        isVoidingRef.current = true;
        setIsVoiding(true);
        setVoidingExpenseId(expenseToVoid._id);
        setVoidError("");

        try {
            const response = await API.patch(
                `/expenses/${expenseToVoid._id}/void`,
                { reason }
            );
            if (response.data?.success !== true) {
                throw new Error("The server did not confirm the expense void.");
            }

            setExpenseToVoid(null);
            setVoidReason("");
            setSuccessMessage("Expense voided. Financial history was preserved.");
            refreshExpenses();
        } catch (requestError) {
            setVoidError(
                requestError.response?.data?.message ||
                requestError.message ||
                "Failed to void expense."
            );
        } finally {
            voidSubmissionInProgress.current = false;
            isVoidingRef.current = false;
            setIsVoiding(false);
            setVoidingExpenseId(null);
        }
    };

    return (
        <Layout>
            <section aria-labelledby="expenses-heading" className="mx-auto w-full max-w-7xl">
                <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
                    <div className="min-w-0">
                        <h1
                            id="expenses-heading"
                            className="text-3xl font-bold text-slate-800 md:text-4xl"
                        >
                            Expenses
                        </h1>
                        <p className="mt-2 text-gray-600">
                            Record and manage bakery expenses. Voided entries remain in your history.
                        </p>
                    </div>
                    {!isCreateFormOpen && !editingExpense && (
                        <button
                            type="button"
                            onClick={openCreateForm}
                            className="inline-flex min-h-11 items-center justify-center gap-2 rounded-lg bg-pink-600 px-4 py-2 font-semibold text-white shadow-sm hover:bg-pink-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 focus-visible:ring-offset-2"
                        >
                            <FiPlus aria-hidden="true" />
                            Add expense
                        </button>
                    )}
                </div>

                {successMessage && (
                    <div
                        role="status"
                        className="mb-5 rounded-lg border border-green-200 bg-green-50 p-3 text-sm font-medium text-green-800"
                    >
                        {successMessage}
                    </div>
                )}

                {(isCreateFormOpen || editingExpense) && (
                    <ExpenseForm
                        key={editingExpense?._id ?? "new-expense"}
                        expense={editingExpense}
                        onCancel={closeExpenseForm}
                        onSaved={handleExpenseSaved}
                    />
                )}

                <form
                    onSubmit={handleApplyFilters}
                    className="mb-6 rounded-xl border border-pink-100 bg-white p-4 shadow-sm sm:p-6"
                >
                    <div className="mb-4">
                        <h2 className="text-lg font-semibold text-slate-800">
                            Filter expenses
                        </h2>
                        <p className="mt-1 text-sm text-gray-600">
                            Apply the same filters to the expense list and analytics. Date-only bounds include the full UTC day. Voided entries remain in the list but are excluded from analytics.
                        </p>
                    </div>

                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                        <div className="min-w-0">
                            <label
                                htmlFor="expense-filter-from"
                                className="mb-1 block text-sm font-semibold text-slate-700"
                            >
                                From date
                            </label>
                            <input
                                id="expense-filter-from"
                                type="date"
                                value={draftFilters.from}
                                onChange={(event) => {
                                    setDraftFilters((current) => ({
                                        ...current,
                                        from: event.target.value,
                                    }));
                                    setFilterError("");
                                }}
                                aria-invalid={Boolean(filterError)}
                                aria-describedby={filterError
                                    ? "expense-filter-error"
                                    : undefined}
                                className="w-full min-w-0 rounded-lg border border-pink-100 bg-white px-3 py-2 text-slate-800 focus:outline-none focus:ring-2 focus:ring-pink-300"
                            />
                        </div>

                        <div className="min-w-0">
                            <label
                                htmlFor="expense-filter-to"
                                className="mb-1 block text-sm font-semibold text-slate-700"
                            >
                                To date
                            </label>
                            <input
                                id="expense-filter-to"
                                type="date"
                                value={draftFilters.to}
                                onChange={(event) => {
                                    setDraftFilters((current) => ({
                                        ...current,
                                        to: event.target.value,
                                    }));
                                    setFilterError("");
                                }}
                                aria-invalid={Boolean(filterError)}
                                aria-describedby={filterError
                                    ? "expense-filter-error"
                                    : undefined}
                                className="w-full min-w-0 rounded-lg border border-pink-100 bg-white px-3 py-2 text-slate-800 focus:outline-none focus:ring-2 focus:ring-pink-300"
                            />
                        </div>

                        <div className="min-w-0">
                            <label
                                htmlFor="expense-filter-category"
                                className="mb-1 block text-sm font-semibold text-slate-700"
                            >
                                Category
                            </label>
                            <select
                                id="expense-filter-category"
                                value={draftFilters.category}
                                onChange={(event) => {
                                    setDraftFilters((current) => ({
                                        ...current,
                                        category: event.target.value,
                                    }));
                                    setFilterError("");
                                }}
                                className="w-full min-w-0 rounded-lg border border-pink-100 bg-white px-3 py-2 text-slate-800 focus:outline-none focus:ring-2 focus:ring-pink-300"
                            >
                                <option value="">All categories</option>
                                {expenseCategories.map((category) => (
                                    <option key={category} value={category}>
                                        {category}
                                    </option>
                                ))}
                            </select>
                        </div>

                        <div className="flex flex-wrap items-end gap-2">
                            <button
                                type="submit"
                                className="min-h-11 rounded-lg bg-pink-600 px-4 py-2 font-semibold text-white hover:bg-pink-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 focus-visible:ring-offset-2"
                            >
                                Apply filters
                            </button>
                            <button
                                type="button"
                                onClick={clearFilters}
                                disabled={
                                    !draftFilters.from &&
                                    !draftFilters.to &&
                                    !draftFilters.category &&
                                    !appliedFilters.from &&
                                    !appliedFilters.to &&
                                    !appliedFilters.category
                                }
                                className="min-h-11 rounded-lg border border-pink-200 bg-white px-4 py-2 font-semibold text-pink-700 hover:bg-pink-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                                Clear filters
                            </button>
                        </div>
                    </div>

                    {filterError && (
                        <p
                            id="expense-filter-error"
                            role="alert"
                            className="mt-3 text-sm text-red-700"
                        >
                            {filterError}
                        </p>
                    )}
                </form>

                <ExpenseAnalytics
                    summary={summaryData}
                    filters={appliedFilters}
                    isLoading={isSummaryLoading}
                    error={summaryError}
                    onRetry={retrySummary}
                />

                {loadError && (
                    <div
                        role="alert"
                        className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-red-700"
                    >
                        <p>{loadError}</p>
                        <button
                            type="button"
                            onClick={refreshExpenses}
                            className="min-h-11 rounded-md px-3 font-semibold underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
                        >
                            Try again
                        </button>
                    </div>
                )}

                {isLoading ? (
                    <div
                        role="status"
                        className="rounded-xl border border-pink-100 bg-white p-10 text-center text-gray-600 shadow-sm"
                    >
                        Loading expenses...
                    </div>
                ) : loadError ? null : expenses.length === 0 ? (
                    <div className="rounded-xl border border-pink-100 bg-white px-5 py-12 text-center shadow-sm">
                        <span className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-pink-50 text-pink-600">
                            <FiDollarSign aria-hidden="true" size={24} />
                        </span>
                        <h2 className="text-lg font-semibold text-slate-800">
                            {hasAppliedFilters
                                ? "No expenses match these filters"
                                : "No expenses recorded"}
                        </h2>
                        <p className="mt-2 text-sm text-gray-600">
                            {hasAppliedFilters
                                ? "Adjust the filters or clear them to see more expenses."
                                : "Add your first expense to start keeping a financial record."}
                        </p>
                        {!isCreateFormOpen && (
                            <button
                                type="button"
                                onClick={openCreateForm}
                                className="mt-5 min-h-11 rounded-lg bg-pink-600 px-4 py-2 font-semibold text-white hover:bg-pink-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 focus-visible:ring-offset-2"
                            >
                                Add expense
                            </button>
                        )}
                    </div>
                ) : (
                    <>
                        <p className="mb-3 text-sm text-gray-600">
                            Showing {expenses.length} expense{expenses.length === 1 ? "" : "s"}
                            {" "}on page {pagination.page}.
                        </p>

                        <div className="hidden overflow-x-auto rounded-xl border border-pink-100 bg-white shadow-sm md:block">
                            <table className="w-full min-w-[960px] table-fixed divide-y divide-pink-100 text-left">
                                <caption className="sr-only">
                                    Expense records, including voided financial history
                                </caption>
                                <colgroup>
                                    <col className="w-[10%]" />
                                    <col className="w-[18%]" />
                                    <col className="w-[12%]" />
                                    <col className="w-[12%]" />
                                    <col className="w-[13%]" />
                                    <col className="w-[11%]" />
                                    <col className="w-[12%]" />
                                    <col className="w-[12%]" />
                                </colgroup>
                                <thead className="bg-pink-50 text-sm text-slate-700">
                                    <tr>
                                        {[
                                            "Date",
                                            "Description",
                                            "Category",
                                            "Vendor",
                                            "Payment method",
                                            "Amount",
                                            "Status",
                                            "Actions",
                                        ].map((heading) => (
                                            <th
                                                key={heading}
                                                scope="col"
                                                className="px-3 py-3 font-semibold"
                                            >
                                                {heading}
                                            </th>
                                        ))}
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-pink-100 text-sm text-slate-700">
                                    {expenses.map((expense) => (
                                        <tr
                                            key={expense._id}
                                            className={expense.isVoided ? "bg-gray-50/80" : ""}
                                        >
                                            <td className="break-words px-3 py-4 align-top">
                                                {formatExpenseDate(expense.expenseDate)}
                                            </td>
                                            <td className="break-words px-3 py-4 align-top font-medium">
                                                {expense.description}
                                            </td>
                                            <td className="break-words px-3 py-4 align-top">
                                                {expense.category}
                                            </td>
                                            <td className="break-words px-3 py-4 align-top">
                                                {expense.vendor || "—"}
                                            </td>
                                            <td className="break-words px-3 py-4 align-top">
                                                {expense.paymentMethod}
                                            </td>
                                            <td className="break-words px-3 py-4 align-top font-semibold tabular-nums">
                                                {formatAmount(expense.amount)}
                                            </td>
                                            <td className="break-words px-3 py-4 align-top">
                                                <ExpenseStatus expense={expense} />
                                            </td>
                                            <td className="px-3 py-4 align-top">
                                                <ExpenseActions
                                                    expense={expense}
                                                    isVoiding={voidingExpenseId === expense._id}
                                                    onEdit={openEditForm}
                                                    onVoid={openVoidDialog}
                                                />
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>

                        <div className="space-y-3 md:hidden">
                            {expenses.map((expense) => (
                                <article
                                    key={expense._id}
                                    className={`min-w-0 rounded-xl border bg-white p-4 shadow-sm ${
                                        expense.isVoided
                                            ? "border-gray-300"
                                            : "border-pink-100"
                                    }`}
                                >
                                    <div className="flex flex-wrap items-start justify-between gap-3">
                                        <div className="min-w-0 flex-1">
                                            <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">
                                                {formatExpenseDate(expense.expenseDate)}
                                            </p>
                                            <h2 className="mt-1 break-words font-semibold text-slate-800">
                                                {expense.description}
                                            </h2>
                                        </div>
                                        <p className="max-w-full break-words text-right font-bold tabular-nums text-pink-700">
                                            {formatAmount(expense.amount)}
                                        </p>
                                    </div>

                                    <dl className="mt-4 grid min-w-0 grid-cols-2 gap-x-3 gap-y-3 text-sm">
                                        <ExpenseDetail label="Category" value={expense.category} />
                                        <ExpenseDetail
                                            label="Vendor"
                                            value={expense.vendor || "—"}
                                        />
                                        <ExpenseDetail
                                            label="Payment"
                                            value={expense.paymentMethod}
                                        />
                                        <div className="min-w-0">
                                            <dt className="text-xs font-semibold uppercase tracking-wide text-gray-500">
                                                Status
                                            </dt>
                                            <dd className="mt-1">
                                                <ExpenseStatus expense={expense} />
                                            </dd>
                                        </div>
                                    </dl>

                                    {expense.isVoided && expense.voidReason && (
                                        <p className="mt-3 break-words rounded-lg bg-gray-100 p-2 text-sm text-gray-700">
                                            <span className="font-semibold">Void reason:</span>
                                            {" "}{expense.voidReason}
                                        </p>
                                    )}

                                    <div className="mt-4 border-t border-gray-100 pt-3">
                                        <ExpenseActions
                                            expense={expense}
                                            isVoiding={voidingExpenseId === expense._id}
                                            onEdit={openEditForm}
                                            onVoid={openVoidDialog}
                                        />
                                    </div>
                                </article>
                            ))}
                        </div>

                        <nav
                            aria-label="Expense pages"
                            className="mt-5 flex flex-wrap items-center justify-between gap-3"
                        >
                            <button
                                type="button"
                                onClick={() => changePage(Math.max(1, page - 1))}
                                disabled={page === 1 || isLoading}
                                className="min-h-11 rounded-lg border border-pink-200 bg-white px-4 py-2 font-semibold text-pink-700 hover:bg-pink-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                                Previous
                            </button>
                            <span aria-live="polite" className="text-sm text-gray-600">
                                Page {pagination.page}
                            </span>
                            <button
                                type="button"
                                onClick={() => {
                                    if (pagination.nextPage) {
                                        changePage(pagination.nextPage);
                                    }
                                }}
                                disabled={!pagination.hasMore || isLoading}
                                className="min-h-11 rounded-lg border border-pink-200 bg-white px-4 py-2 font-semibold text-pink-700 hover:bg-pink-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                                Next
                            </button>
                        </nav>
                    </>
                )}
            </section>

            {expenseToVoid && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
                    <div
                        ref={dialogRef}
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="void-expense-heading"
                        aria-describedby="void-expense-description"
                        tabIndex="-1"
                        onClick={(event) => event.stopPropagation()}
                        className="w-full max-w-lg rounded-xl bg-white p-5 shadow-xl focus:outline-none sm:p-6"
                    >
                        <h2
                            id="void-expense-heading"
                            className="text-xl font-semibold text-slate-800"
                        >
                            Void expense?
                        </h2>
                        <p
                            id="void-expense-description"
                            className="mt-2 break-words text-sm text-gray-600"
                        >
                            This marks “{expenseToVoid.description}” as voided. Its financial history
                            will remain available and this action cannot be undone.
                        </p>

                        <label
                            htmlFor="void-expense-reason"
                            className="mb-1 mt-5 block text-sm font-semibold text-slate-700"
                        >
                            Reason <span className="text-red-600">*</span>
                        </label>
                        <textarea
                            ref={reasonInputRef}
                            id="void-expense-reason"
                            value={voidReason}
                            onChange={(event) => {
                                setVoidReason(event.target.value);
                                setVoidError("");
                            }}
                            required
                            rows={3}
                            maxLength={500}
                            disabled={isVoiding}
                            aria-invalid={Boolean(voidError)}
                            aria-describedby={voidError
                                ? "void-expense-error"
                                : "void-expense-help"}
                            className="w-full resize-y rounded-lg border border-pink-100 px-3 py-2 text-slate-800 focus:outline-none focus:ring-2 focus:ring-pink-300 disabled:bg-gray-100"
                        />
                        {voidError ? (
                            <p id="void-expense-error" role="alert" className="mt-1 text-sm text-red-700">
                                {voidError}
                            </p>
                        ) : (
                            <p id="void-expense-help" className="mt-1 text-xs text-gray-500">
                                Enter a short reason. Leading and trailing spaces will be removed.
                            </p>
                        )}

                        <div className="mt-6 flex flex-wrap justify-end gap-3">
                            <button
                                type="button"
                                onClick={closeVoidDialog}
                                disabled={isVoiding}
                                className="min-h-11 rounded-lg border border-gray-300 px-4 py-2 font-semibold text-slate-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 disabled:cursor-not-allowed disabled:opacity-60"
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                onClick={confirmVoid}
                                disabled={isVoiding || !voidReason.trim()}
                                className="inline-flex min-h-11 items-center gap-2 rounded-lg bg-red-600 px-4 py-2 font-semibold text-white hover:bg-red-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
                            >
                                <FiSlash aria-hidden="true" />
                                {isVoiding ? "Voiding..." : "Void expense"}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </Layout>
    );
}

function ExpenseStatus({ expense }) {
    return expense.isVoided ? (
        <span className="inline-flex max-w-full flex-col items-start gap-1">
            <span className="inline-flex rounded-full border border-gray-300 bg-gray-100 px-2.5 py-1 text-xs font-semibold text-gray-800">
                Voided
            </span>
            {expense.voidReason && (
                <span className="break-words text-xs text-gray-600">
                    {expense.voidReason}
                </span>
            )}
        </span>
    ) : (
        <span className="inline-flex rounded-full bg-green-100 px-2.5 py-1 text-xs font-semibold text-green-800">
            Recorded
        </span>
    );
}

function ExpenseActions({ expense, isVoiding, onEdit, onVoid }) {
    if (expense.isVoided) {
        return (
            <span className="text-sm text-gray-500">
                History retained
            </span>
        );
    }

    return (
        <div className="flex flex-wrap gap-2">
            <button
                type="button"
                onClick={() => onEdit(expense)}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-pink-200 px-3 py-2 text-sm font-semibold text-pink-700 hover:bg-pink-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500"
            >
                <FiEdit2 aria-hidden="true" />
                Edit
                <span className="sr-only"> {expense.description}</span>
            </button>
            <button
                type="button"
                onClick={(event) => onVoid(expense, event)}
                disabled={isVoiding}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-red-200 px-3 py-2 text-sm font-semibold text-red-700 hover:bg-red-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 disabled:cursor-not-allowed disabled:opacity-60"
            >
                <FiSlash aria-hidden="true" />
                Void
                <span className="sr-only"> {expense.description}</span>
            </button>
        </div>
    );
}

function ExpenseDetail({ label, value }) {
    return (
        <div className="min-w-0">
            <dt className="text-xs font-semibold uppercase tracking-wide text-gray-500">
                {label}
            </dt>
            <dd className="mt-1 break-words text-slate-700">{value}</dd>
        </div>
    );
}

export default Expenses;
