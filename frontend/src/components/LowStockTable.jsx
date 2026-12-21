import { useEffect, useMemo, useState } from "react";
import API from "../services/api";

const units = ["g", "ml", "pcs"];
const pageSizes = [10, 25, 50, 100];

function LowStockTable() {
    const [ingredients, setIngredients] = useState([]);
    const [draftUnit, setDraftUnit] = useState("");
    const [draftCategory, setDraftCategory] = useState("");
    const [appliedUnit, setAppliedUnit] = useState("");
    const [appliedCategory, setAppliedCategory] = useState("");
    const [page, setPage] = useState(1);
    const [limit, setLimit] = useState(25);
    const [pagination, setPagination] = useState({
        hasMore: false,
        nextPage: null,
    });
    const [isLoading, setIsLoading] = useState(true);
    const [error, setError] = useState("");
    const [reloadVersion, setReloadVersion] = useState(0);

    useEffect(() => {
        let isCurrentRequest = true;
        const params = { page, limit };

        if (units.includes(appliedUnit)) {
            params.unit = appliedUnit;
        }

        const category = appliedCategory.trim();
        if (category) {
            params.category = category;
        }

        API.get("/inventory/low-stock", { params })
            .then((response) => {
                if (!isCurrentRequest) {
                    return;
                }

                if (!Array.isArray(response.data?.data)) {
                    setIngredients([]);
                    setPagination({ hasMore: false, nextPage: null });
                    setError("The low-stock response was invalid.");
                    return;
                }

                const responsePagination = response.data.pagination;
                setIngredients(response.data.data);
                setPagination({
                    hasMore: responsePagination?.hasMore === true,
                    nextPage: responsePagination?.nextPage ?? null,
                });
            })
            .catch((requestError) => {
                if (isCurrentRequest) {
                    setError(
                        requestError.response?.data?.message ||
                        "Failed to load low-stock ingredients."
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
    }, [appliedCategory, appliedUnit, limit, page, reloadVersion]);

    const categories = useMemo(() => {
        const availableCategories = ingredients
            .map((ingredient) => ingredient?.category)
            .filter((category) => typeof category === "string" && category);

        return [...new Set([
            ...availableCategories,
            draftCategory,
            appliedCategory,
        ].filter(Boolean))].sort((left, right) => left.localeCompare(right));
    }, [appliedCategory, draftCategory, ingredients]);

    const refresh = () => {
        setIsLoading(true);
        setError("");
        setReloadVersion((version) => version + 1);
    };

    const applyFilters = (event) => {
        event.preventDefault();
        setIsLoading(true);
        setError("");
        setAppliedUnit(units.includes(draftUnit) ? draftUnit : "");
        setAppliedCategory(draftCategory.trim());
        setPage(1);
        setReloadVersion((version) => version + 1);
    };

    const clearFilters = () => {
        setIsLoading(true);
        setError("");
        setDraftUnit("");
        setDraftCategory("");
        setAppliedUnit("");
        setAppliedCategory("");
        setPage(1);
        setReloadVersion((version) => version + 1);
    };

    const changePageSize = (event) => {
        setIsLoading(true);
        setError("");
        setLimit(Number(event.target.value));
        setPage(1);
    };

    const goToNextPage = () => {
        if (!pagination.hasMore) {
            return;
        }

        setIsLoading(true);
        setError("");
        const nextPage = Number.isSafeInteger(pagination.nextPage) &&
            pagination.nextPage > page
            ? pagination.nextPage
            : page + 1;
        setPage(nextPage);
    };

    const goToPreviousPage = () => {
        if (page <= 1) {
            return;
        }

        setIsLoading(true);
        setError("");
        setPage((currentPage) => currentPage - 1);
    };

    return (
        <section aria-labelledby="low-stock-heading">
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
                <div>
                    <h2
                        id="low-stock-heading"
                        className="text-xl font-semibold text-slate-800"
                    >
                        Low Stock
                    </h2>
                    <p className="mt-1 text-sm text-gray-500">
                        Ingredients currently at or below their minimum stock.
                    </p>
                </div>
                <button
                    type="button"
                    onClick={refresh}
                    disabled={isLoading}
                    className="rounded-lg border border-pink-200 px-4 py-2 font-semibold text-pink-700 hover:bg-pink-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 disabled:cursor-not-allowed disabled:opacity-60"
                >
                    Refresh
                </button>
            </div>

            <form
                onSubmit={applyFilters}
                className="mb-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4"
            >
                <div>
                    <label
                        htmlFor="low-stock-unit-filter"
                        className="mb-1 block text-sm font-medium text-slate-700"
                    >
                        Unit
                    </label>
                    <select
                        id="low-stock-unit-filter"
                        value={draftUnit}
                        onChange={(event) => setDraftUnit(event.target.value)}
                        className="w-full rounded-lg border border-pink-100 bg-white px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300"
                    >
                        <option value="">All units</option>
                        {units.map((unit) => (
                            <option key={unit} value={unit}>
                                {unit}
                            </option>
                        ))}
                    </select>
                </div>

                <div>
                    <label
                        htmlFor="low-stock-category-filter"
                        className="mb-1 block text-sm font-medium text-slate-700"
                    >
                        Category
                    </label>
                    <select
                        id="low-stock-category-filter"
                        value={draftCategory}
                        onChange={(event) => setDraftCategory(event.target.value)}
                        className="w-full rounded-lg border border-pink-100 bg-white px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300"
                    >
                        <option value="">All categories</option>
                        {categories.map((category) => (
                            <option key={category} value={category}>
                                {category}
                            </option>
                        ))}
                    </select>
                </div>

                <div className="flex items-end gap-2">
                    <button
                        type="submit"
                        className="rounded-lg bg-pink-600 px-4 py-2 font-semibold text-white hover:bg-pink-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 focus-visible:ring-offset-2"
                    >
                        Apply
                    </button>
                    <button
                        type="button"
                        onClick={clearFilters}
                        className="rounded-lg border border-pink-200 px-4 py-2 font-semibold text-pink-700 hover:bg-pink-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500"
                    >
                        Clear
                    </button>
                </div>

                <div>
                    <label
                        htmlFor="low-stock-page-size"
                        className="mb-1 block text-sm font-medium text-slate-700"
                    >
                        Results per page
                    </label>
                    <select
                        id="low-stock-page-size"
                        value={limit}
                        onChange={changePageSize}
                        className="w-full rounded-lg border border-pink-100 bg-white px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300"
                    >
                        {pageSizes.map((size) => (
                            <option key={size} value={size}>
                                {size}
                            </option>
                        ))}
                    </select>
                </div>
            </form>

            {error && (
                <div
                    role="alert"
                    className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-red-700"
                >
                    <p>{error}</p>
                    <button
                        type="button"
                        onClick={refresh}
                        disabled={isLoading}
                        className="rounded-md px-3 py-1 font-semibold underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 disabled:opacity-60"
                    >
                        Try again
                    </button>
                </div>
            )}

            {isLoading ? (
                <p role="status" className="py-8 text-center text-gray-600">
                    Loading low-stock ingredients...
                </p>
            ) : error ? null : ingredients.length === 0 ? (
                <div className="rounded-xl border border-pink-100 bg-pink-50 p-8 text-center">
                    <p className="font-semibold text-slate-700">
                        No low-stock ingredients found.
                    </p>
                </div>
            ) : (
                <div className="overflow-x-auto rounded-xl border border-pink-100">
                    <table className="w-full min-w-[720px] divide-y divide-pink-100 text-left">
                        <caption className="sr-only">
                            Ingredients at or below minimum stock
                        </caption>
                        <thead className="bg-pink-50 text-sm text-slate-700">
                            <tr>
                                <th scope="col" className="px-4 py-3 font-semibold">Ingredient</th>
                                <th scope="col" className="px-4 py-3 font-semibold">Category</th>
                                <th scope="col" className="px-4 py-3 font-semibold">Unit</th>
                                <th scope="col" className="px-4 py-3 font-semibold">Current Stock</th>
                                <th scope="col" className="px-4 py-3 font-semibold">Minimum Stock</th>
                                <th scope="col" className="px-4 py-3 font-semibold">Shortage</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-pink-100 bg-white text-sm text-slate-700">
                            {ingredients.map((ingredient) => (
                                <tr key={ingredient._id}>
                                    <td className="whitespace-nowrap px-4 py-3 font-medium">
                                        {ingredient.name}
                                    </td>
                                    <td className="px-4 py-3">{ingredient.category}</td>
                                    <td className="whitespace-nowrap px-4 py-3">{ingredient.unit}</td>
                                    <td className="whitespace-nowrap px-4 py-3">
                                        {typeof ingredient.currentStock === "string"
                                            ? ingredient.currentStock
                                            : "—"}
                                    </td>
                                    <td className="whitespace-nowrap px-4 py-3">
                                        {typeof ingredient.minimumStock === "string"
                                            ? ingredient.minimumStock
                                            : "—"}
                                    </td>
                                    <td className="whitespace-nowrap px-4 py-3 font-semibold text-pink-700">
                                        {typeof ingredient.shortage === "string"
                                            ? ingredient.shortage
                                            : "—"}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}

            {!isLoading && !error && (
                <nav
                    aria-label="Low-stock results pages"
                    className="mt-4 flex flex-wrap items-center justify-between gap-3"
                >
                    <p role="status" className="text-sm text-gray-600">
                        Page {page}
                    </p>
                    <div className="flex gap-2">
                        <button
                            type="button"
                            onClick={goToPreviousPage}
                            disabled={page === 1 || isLoading}
                            className="rounded-lg border border-pink-200 px-4 py-2 font-semibold text-pink-700 hover:bg-pink-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                            Previous
                        </button>
                        <button
                            type="button"
                            onClick={goToNextPage}
                            disabled={!pagination.hasMore || isLoading}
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

export default LowStockTable;
