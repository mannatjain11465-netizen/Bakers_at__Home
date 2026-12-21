import { useEffect, useMemo, useState } from "react";
import API from "../services/api";

const pageSizes = [10, 25, 50, 100];
const movementTypes = ["IN", "OUT", "ADJUSTMENT"];
const localDateTimePattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const isoTimestampPattern =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const objectIdPattern = /^[0-9a-f]{24}$/i;

const emptyFilters = {
    ingredientId: "",
    type: "",
    from: "",
    to: "",
};

const parseLocalDateTime = (value) => {
    if (typeof value !== "string" || !localDateTimePattern.test(value)) {
        return null;
    }

    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) {
        return null;
    }

    const [datePart, timePart] = value.split("T");
    const [year, month, day] = datePart.split("-").map(Number);
    const [hour, minute] = timePart.split(":").map(Number);

    if (
        date.getFullYear() !== year ||
        date.getMonth() + 1 !== month ||
        date.getDate() !== day ||
        date.getHours() !== hour ||
        date.getMinutes() !== minute
    ) {
        return null;
    }

    return date;
};

const createAppliedDateRange = (fromValue, toValue) => {
    if (!fromValue && !toValue) {
        return { isValid: true, from: "", to: "" };
    }

    if (!fromValue || !toValue) {
        return {
            isValid: false,
            error: "Enter both date and time boundaries, or clear both.",
        };
    }

    const fromDate = parseLocalDateTime(fromValue);
    const toDate = parseLocalDateTime(toValue);
    if (!fromDate || !toDate) {
        return {
            isValid: false,
            error: "Enter valid local date and time values.",
        };
    }

    if (fromDate.getTime() > toDate.getTime()) {
        return {
            isValid: false,
            error: "The From date and time must not be after the To date and time.",
        };
    }

    const toExclusiveDate = new Date(toDate.getTime() + 60_000);
    const from = fromDate.toISOString();
    const to = toExclusiveDate.toISOString();

    if (!isoTimestampPattern.test(from) || !isoTimestampPattern.test(to)) {
        return {
            isValid: false,
            error: "The selected date range is outside the supported range.",
        };
    }

    return { isValid: true, from, to };
};

const hasValidPagination = (pagination) =>
    pagination !== null &&
    typeof pagination === "object" &&
    Number.isSafeInteger(pagination.page) &&
    pagination.page > 0 &&
    Number.isSafeInteger(pagination.limit) &&
    pagination.limit > 0 &&
    pagination.limit <= 100 &&
    typeof pagination.hasMore === "boolean" &&
    (pagination.hasMore
        ? Number.isSafeInteger(pagination.nextPage) &&
            pagination.nextPage > pagination.page
        : pagination.nextPage === null);

const formatDateTime = (value) => {
    const date = new Date(value);
    return Number.isFinite(date.getTime())
        ? date.toLocaleString()
        : "Date unavailable";
};

const formatAmount = (value) =>
    typeof value === "string" ? value : "—";

const movementTypeStyles = {
    IN: "bg-green-100 text-green-800",
    OUT: "bg-red-100 text-red-800",
    ADJUSTMENT: "bg-amber-100 text-amber-900",
};

function MovementHistory() {
    const [ingredients, setIngredients] = useState([]);
    const [ingredientsLoading, setIngredientsLoading] = useState(true);
    const [ingredientsError, setIngredientsError] = useState("");
    const [ingredientReloadVersion, setIngredientReloadVersion] = useState(0);
    const [draftFilters, setDraftFilters] = useState(emptyFilters);
    const [appliedFilters, setAppliedFilters] = useState(emptyFilters);
    const [filterError, setFilterError] = useState("");
    const [movements, setMovements] = useState([]);
    const [pagination, setPagination] = useState({
        page: 1,
        limit: 25,
        hasMore: false,
        nextPage: null,
    });
    const [page, setPage] = useState(1);
    const [limit, setLimit] = useState(25);
    const [isLoading, setIsLoading] = useState(true);
    const [historyError, setHistoryError] = useState("");
    const [historyReloadVersion, setHistoryReloadVersion] = useState(0);

    useEffect(() => {
        let isCurrentRequest = true;

        API.get("/ingredients?isActive=all")
            .then((response) => {
                if (!isCurrentRequest) {
                    return;
                }

                if (!Array.isArray(response.data?.data)) {
                    setIngredients([]);
                    setIngredientsError("The ingredient response was invalid.");
                    return;
                }

                const availableIngredients = response.data.data
                    .filter((ingredient) =>
                        ingredient &&
                        typeof ingredient._id === "string" &&
                        objectIdPattern.test(ingredient._id) &&
                        typeof ingredient.name === "string"
                    )
                    .map((ingredient) => ({
                        _id: ingredient._id,
                        name: ingredient.name,
                        isActive: ingredient.isActive === true,
                    }));

                setIngredients(availableIngredients);
                setIngredientsError("");
            })
            .catch((requestError) => {
                if (isCurrentRequest) {
                    setIngredientsError(
                        requestError.response?.data?.message ||
                        "Failed to load ingredients."
                    );
                }
            })
            .finally(() => {
                if (isCurrentRequest) {
                    setIngredientsLoading(false);
                }
            });

        return () => {
            isCurrentRequest = false;
        };
    }, [ingredientReloadVersion]);

    useEffect(() => {
        let isCurrentRequest = true;
        const params = { page, limit };

        if (movementTypes.includes(appliedFilters.type)) {
            params.type = appliedFilters.type;
        }
        if (appliedFilters.from) {
            params.from = appliedFilters.from;
        }
        if (appliedFilters.to) {
            params.to = appliedFilters.to;
        }

        const endpoint = appliedFilters.ingredientId
            ? `/ingredients/${encodeURIComponent(appliedFilters.ingredientId)}/movements`
            : "/inventory/movements";

        API.get(endpoint, { params })
            .then((response) => {
                if (!isCurrentRequest) {
                    return;
                }

                const responsePagination = response.data?.pagination;
                if (
                    response.data?.success !== true ||
                    !Array.isArray(response.data.data) ||
                    !hasValidPagination(responsePagination)
                ) {
                    setMovements([]);
                    setHistoryError("The movement history response was invalid.");
                    return;
                }

                setMovements(response.data.data);
                setPagination(responsePagination);
                setHistoryError("");
            })
            .catch((requestError) => {
                if (isCurrentRequest) {
                    setHistoryError(
                        requestError.response?.data?.message ||
                        "Failed to load movement history."
                    );
                }
            })
            .finally(() => {
                if (isCurrentRequest) {
                    setIsLoading(false);
                }
            });

        return () => {
            isCurrentRequest = false;
        };
    }, [appliedFilters, historyReloadVersion, limit, page]);

    const sortedIngredients = useMemo(
        () => ingredients.slice().sort((left, right) =>
            left.name.localeCompare(right.name)
        ),
        [ingredients]
    );

    const retryIngredients = () => {
        setIngredientsLoading(true);
        setIngredientsError("");
        setIngredientReloadVersion((version) => version + 1);
    };

    const refreshHistory = () => {
        setIsLoading(true);
        setHistoryError("");
        setHistoryReloadVersion((version) => version + 1);
    };

    const handleDraftChange = (event) => {
        const { name, value } = event.target;
        setDraftFilters((currentFilters) => ({
            ...currentFilters,
            [name]: value,
        }));
        setFilterError("");
    };

    const applyFilters = (event) => {
        event.preventDefault();

        if (
            draftFilters.type &&
            !movementTypes.includes(draftFilters.type)
        ) {
            setFilterError("Select a valid movement type.");
            return;
        }
        if (
            draftFilters.ingredientId &&
            !ingredients.some(
                (ingredient) => ingredient._id === draftFilters.ingredientId
            )
        ) {
            setFilterError("Select a valid ingredient.");
            return;
        }

        const dateRange = createAppliedDateRange(
            draftFilters.from,
            draftFilters.to
        );
        if (!dateRange.isValid) {
            setFilterError(dateRange.error);
            return;
        }

        setFilterError("");
        setHistoryError("");
        setIsLoading(true);
        setAppliedFilters({
            ingredientId: draftFilters.ingredientId,
            type: draftFilters.type,
            from: dateRange.from,
            to: dateRange.to,
        });
        setPage(1);
        setHistoryReloadVersion((version) => version + 1);
    };

    const clearFilters = () => {
        setDraftFilters(emptyFilters);
        setAppliedFilters(emptyFilters);
        setFilterError("");
        setHistoryError("");
        setIsLoading(true);
        setPage(1);
        setHistoryReloadVersion((version) => version + 1);
    };

    const changePageSize = (event) => {
        setLimit(Number(event.target.value));
        setPage(1);
        setHistoryError("");
        setIsLoading(true);
    };

    const goToPreviousPage = () => {
        if (isLoading || page <= 1) {
            return;
        }

        setPage((currentPage) => currentPage - 1);
        setHistoryError("");
        setIsLoading(true);
    };

    const canGoToNextPage =
        pagination.hasMore === true &&
        Number.isSafeInteger(pagination.nextPage) &&
        pagination.nextPage > page;

    const goToNextPage = () => {
        if (isLoading || !canGoToNextPage) {
            return;
        }

        setPage(pagination.nextPage);
        setHistoryError("");
        setIsLoading(true);
    };

    return (
        <section aria-labelledby="movement-history-heading">
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
                <div>
                    <h2
                        id="movement-history-heading"
                        className="text-xl font-semibold text-slate-800"
                    >
                        Movement History
                    </h2>
                    <p className="mt-1 text-sm text-gray-500">
                        Review stock movements across the bakery or for one ingredient.
                    </p>
                </div>
                <button
                    type="button"
                    onClick={refreshHistory}
                    disabled={isLoading}
                    className="rounded-lg border border-pink-200 px-4 py-2 font-semibold text-pink-700 hover:bg-pink-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 disabled:cursor-not-allowed disabled:opacity-60"
                >
                    Refresh
                </button>
            </div>

            {ingredientsError && (
                <div
                    role="alert"
                    className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-red-700"
                >
                    <p>{ingredientsError}</p>
                    <button
                        type="button"
                        onClick={retryIngredients}
                        disabled={ingredientsLoading}
                        className="rounded-md px-3 py-1 font-semibold underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 disabled:opacity-60"
                    >
                        Retry ingredients
                    </button>
                </div>
            )}

            <form
                onSubmit={applyFilters}
                className="mb-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4"
            >
                <div>
                    <label
                        htmlFor="movement-ingredient-filter"
                        className="mb-1 block text-sm font-medium text-slate-700"
                    >
                        Ingredient
                    </label>
                    <select
                        id="movement-ingredient-filter"
                        name="ingredientId"
                        value={draftFilters.ingredientId}
                        onChange={handleDraftChange}
                        disabled={ingredientsLoading || Boolean(ingredientsError)}
                        className="w-full rounded-lg border border-pink-100 bg-white px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300 disabled:bg-gray-100"
                    >
                        <option value="">
                            {ingredientsLoading ? "Loading ingredients..." : "All ingredients"}
                        </option>
                        {sortedIngredients.map((ingredient) => (
                            <option key={ingredient._id} value={ingredient._id}>
                                {ingredient.name}{ingredient.isActive ? "" : " (Inactive)"}
                            </option>
                        ))}
                    </select>
                </div>

                <div>
                    <label
                        htmlFor="movement-type-filter"
                        className="mb-1 block text-sm font-medium text-slate-700"
                    >
                        Movement Type
                    </label>
                    <select
                        id="movement-type-filter"
                        name="type"
                        value={draftFilters.type}
                        onChange={handleDraftChange}
                        className="w-full rounded-lg border border-pink-100 bg-white px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300"
                    >
                        <option value="">All types</option>
                        {movementTypes.map((type) => (
                            <option key={type} value={type}>
                                {type}
                            </option>
                        ))}
                    </select>
                </div>

                <div>
                    <label
                        htmlFor="movement-from-filter"
                        className="mb-1 block text-sm font-medium text-slate-700"
                    >
                        From (inclusive)
                    </label>
                    <input
                        id="movement-from-filter"
                        name="from"
                        type="datetime-local"
                        value={draftFilters.from}
                        onChange={handleDraftChange}
                        aria-describedby="movement-date-filter-help"
                        className="w-full min-w-0 rounded-lg border border-pink-100 bg-white px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300"
                    />
                </div>

                <div>
                    <label
                        htmlFor="movement-to-filter"
                        className="mb-1 block text-sm font-medium text-slate-700"
                    >
                        To (ending minute included)
                    </label>
                    <input
                        id="movement-to-filter"
                        name="to"
                        type="datetime-local"
                        value={draftFilters.to}
                        onChange={handleDraftChange}
                        aria-describedby="movement-date-filter-help"
                        className="w-full min-w-0 rounded-lg border border-pink-100 bg-white px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300"
                    />
                </div>

                <p
                    id="movement-date-filter-help"
                    className="text-xs text-gray-500 sm:col-span-2 lg:col-span-4"
                >
                    Enter both date and time boundaries. The selected To minute is included.
                </p>

                {filterError && (
                    <p
                        role="alert"
                        className="rounded-lg bg-red-50 p-3 text-red-700 sm:col-span-2 lg:col-span-4"
                    >
                        {filterError}
                    </p>
                )}

                <div className="flex flex-wrap items-end gap-2 sm:col-span-2 lg:col-span-4">
                    <button
                        type="submit"
                        disabled={
                            ingredientsLoading || isLoading
                        }
                        className="rounded-lg bg-pink-600 px-4 py-2 font-semibold text-white hover:bg-pink-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                        Apply Filters
                    </button>
                    <button
                        type="button"
                        onClick={clearFilters}
                        disabled={isLoading}
                        className="rounded-lg border border-pink-200 px-4 py-2 font-semibold text-pink-700 hover:bg-pink-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                        Clear Filters
                    </button>
                </div>
            </form>

            <div className="mb-4 flex flex-wrap items-end gap-3">
                <div>
                    <label
                        htmlFor="movement-page-size"
                        className="mb-1 block text-sm font-medium text-slate-700"
                    >
                        Results per page
                    </label>
                    <select
                        id="movement-page-size"
                        value={limit}
                        onChange={changePageSize}
                        disabled={isLoading}
                        className="rounded-lg border border-pink-100 bg-white px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300 disabled:bg-gray-100"
                    >
                        {pageSizes.map((size) => (
                            <option key={size} value={size}>
                                {size}
                            </option>
                        ))}
                    </select>
                </div>
            </div>

            {historyError && (
                <div
                    role="alert"
                    className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-red-700"
                >
                    <p>{historyError}</p>
                    <button
                        type="button"
                        onClick={refreshHistory}
                        disabled={isLoading}
                        className="rounded-md px-3 py-1 font-semibold underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 disabled:opacity-60"
                    >
                        Retry
                    </button>
                </div>
            )}

            {isLoading ? (
                <p role="status" className="py-8 text-center text-gray-600">
                    Loading movement history...
                </p>
            ) : historyError ? null : movements.length === 0 ? (
                <div className="rounded-xl border border-pink-100 bg-pink-50 p-8 text-center">
                    <p className="font-semibold text-slate-700">
                        No movement history found.
                    </p>
                </div>
            ) : (
                <div className="overflow-x-auto rounded-xl border border-pink-100">
                    <table className="w-full min-w-[1120px] divide-y divide-pink-100 text-left">
                        <caption className="sr-only">
                            Stock movement history
                        </caption>
                        <thead className="bg-pink-50 text-sm text-slate-700">
                            <tr>
                                <th scope="col" className="px-4 py-3 font-semibold">Date &amp; Time</th>
                                <th scope="col" className="px-4 py-3 font-semibold">Ingredient</th>
                                <th scope="col" className="px-4 py-3 font-semibold">Movement Type</th>
                                <th scope="col" className="px-4 py-3 font-semibold">Quantity</th>
                                <th scope="col" className="px-4 py-3 font-semibold">Previous Stock</th>
                                <th scope="col" className="px-4 py-3 font-semibold">New Stock</th>
                                <th scope="col" className="px-4 py-3 font-semibold">Reason</th>
                                <th scope="col" className="px-4 py-3 font-semibold">Performed By</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-pink-100 bg-white text-sm text-slate-700">
                            {movements.map((movement) => (
                                <tr key={movement._id}>
                                    <td className="whitespace-nowrap px-4 py-3">
                                        <time dateTime={movement.createdAt}>
                                            {formatDateTime(movement.createdAt)}
                                        </time>
                                    </td>
                                    <td className="px-4 py-3">
                                        {movement.ingredient?.name || "Deleted ingredient"}
                                    </td>
                                    <td className="whitespace-nowrap px-4 py-3">
                                        <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${
                                            movementTypeStyles[movement.type] ||
                                            "bg-gray-100 text-gray-700"
                                        }`}>
                                            {movement.type || "Unknown"}
                                        </span>
                                    </td>
                                    <td className="whitespace-nowrap px-4 py-3">
                                        {formatAmount(movement.quantity)} {movement.unit || ""}
                                    </td>
                                    <td className="whitespace-nowrap px-4 py-3">
                                        {formatAmount(movement.previousStock)} {movement.unit || ""}
                                    </td>
                                    <td className="whitespace-nowrap px-4 py-3">
                                        {formatAmount(movement.newStock)} {movement.unit || ""}
                                    </td>
                                    <td className="max-w-sm whitespace-pre-wrap px-4 py-3">
                                        {movement.reason || "—"}
                                    </td>
                                    <td className="px-4 py-3">
                                        {movement.performedBy?.name || "Deleted user"}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}

            {!isLoading && !historyError && (
                <nav
                    aria-label="Movement history pages"
                    className="mt-4 flex flex-wrap items-center justify-between gap-3"
                >
                    <p role="status" className="text-sm text-gray-600">
                        Page {pagination.page} · {pagination.limit} per page
                    </p>
                    <div className="flex gap-2">
                        <button
                            type="button"
                            onClick={goToPreviousPage}
                            disabled={page <= 1 || isLoading}
                            className="rounded-lg border border-pink-200 px-4 py-2 font-semibold text-pink-700 hover:bg-pink-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            Previous
                        </button>
                        <button
                            type="button"
                            onClick={goToNextPage}
                            disabled={!canGoToNextPage || isLoading}
                            className="rounded-lg border border-pink-200 px-4 py-2 font-semibold text-pink-700 hover:bg-pink-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            Next
                        </button>
                    </div>
                </nav>
            )}
        </section>
    );
}

export default MovementHistory;
