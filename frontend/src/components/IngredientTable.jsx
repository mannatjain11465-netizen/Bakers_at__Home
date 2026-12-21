import { useEffect, useMemo, useState } from "react";
import API from "../services/api";
import IngredientForm from "./IngredientForm";

const units = ["g", "ml", "pcs"];

function IngredientTable({ isOwner }) {
    const [ingredients, setIngredients] = useState([]);
    const [statusFilter, setStatusFilter] = useState("true");
    const [categoryFilter, setCategoryFilter] = useState("");
    const [unitFilter, setUnitFilter] = useState("");
    const [searchTerm, setSearchTerm] = useState("");
    const [isLoading, setIsLoading] = useState(true);
    const [error, setError] = useState("");
    const [reloadVersion, setReloadVersion] = useState(0);
    const [updatingIngredientId, setUpdatingIngredientId] = useState(null);
    const [isFormOpen, setIsFormOpen] = useState(false);
    const [editingIngredient, setEditingIngredient] = useState(null);

    useEffect(() => {
        let isCurrentRequest = true;

        API.get(`/ingredients?isActive=${statusFilter}`)
            .then((response) => {
                if (isCurrentRequest) {
                    setIngredients(response.data.data);
                }
            })
            .catch((requestError) => {
                if (isCurrentRequest) {
                    setError(
                        requestError.response?.data?.message ||
                        "Failed to load ingredients."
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
    }, [reloadVersion, statusFilter]);

    const categories = useMemo(
        () => [...new Set(ingredients.map((ingredient) => ingredient.category))]
            .sort((left, right) => left.localeCompare(right)),
        [ingredients]
    );

    const filteredIngredients = useMemo(() => {
        const search = searchTerm.trim().toLowerCase();

        return ingredients.filter((ingredient) => (
            ingredient.name.toLowerCase().includes(search) &&
            (!categoryFilter || ingredient.category === categoryFilter) &&
            (!unitFilter || ingredient.unit === unitFilter)
        ));
    }, [categoryFilter, ingredients, searchTerm, unitFilter]);

    const refresh = () => {
        setError("");
        setIsLoading(true);
        setReloadVersion((version) => version + 1);
    };

    const handleStatusFilterChange = (event) => {
        setError("");
        setIsLoading(true);
        setCategoryFilter("");
        setStatusFilter(event.target.value);
    };

    const handleToggleStatus = async (ingredient) => {
        const isActivating = !ingredient.isActive;

        if (
            !isActivating &&
            !window.confirm(`Deactivate "${ingredient.name}"?`)
        ) {
            return;
        }

        setUpdatingIngredientId(ingredient._id);
        setError("");

        try {
            const response = await API.patch(
                `/ingredients/${ingredient._id}/status`,
                { isActive: isActivating }
            );
            window.alert(response.data.message);
            refresh();
        } catch (requestError) {
            setError(
                requestError.response?.data?.message ||
                "Failed to update ingredient status."
            );
        } finally {
            setUpdatingIngredientId(null);
        }
    };

    const openCreateForm = () => {
        setEditingIngredient(null);
        setIsFormOpen(true);
    };

    const openEditForm = (ingredient) => {
        setEditingIngredient(ingredient);
        setIsFormOpen(true);
    };

    const closeForm = () => {
        setIsFormOpen(false);
        setEditingIngredient(null);
    };

    const handleFormSaved = () => {
        closeForm();
        refresh();
    };

    return (
        <section aria-labelledby="ingredients-list-heading">
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
                <div>
                    <h2
                        id="ingredients-list-heading"
                        className="text-xl font-semibold text-slate-800"
                    >
                        Ingredients
                    </h2>
                    <p className="mt-1 text-sm text-gray-500">
                        {filteredIngredients.length} ingredient{filteredIngredients.length === 1 ? "" : "s"}
                    </p>
                </div>

                <div className="flex flex-wrap gap-2">
                    <button
                        type="button"
                        onClick={refresh}
                        disabled={isLoading}
                        className="rounded-lg border border-pink-200 px-4 py-2 font-semibold text-pink-700 hover:bg-pink-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                        Refresh
                    </button>
                    {isOwner && (
                        <button
                            type="button"
                            onClick={openCreateForm}
                            className="rounded-lg bg-pink-600 px-4 py-2 font-semibold text-white hover:bg-pink-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 focus-visible:ring-offset-2"
                        >
                            Add Ingredient
                        </button>
                    )}
                </div>
            </div>

            {isOwner && isFormOpen && (
                <IngredientForm
                    key={editingIngredient?._id ?? "new-ingredient"}
                    ingredient={editingIngredient}
                    onCancel={closeForm}
                    onSaved={handleFormSaved}
                />
            )}

            <div className="mb-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <label className="sr-only" htmlFor="ingredient-search">
                    Search ingredients by name
                </label>
                <input
                    id="ingredient-search"
                    type="search"
                    value={searchTerm}
                    onChange={(event) => setSearchTerm(event.target.value)}
                    placeholder="Search by name"
                    className="min-w-0 rounded-lg border border-pink-100 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300"
                />

                <label className="sr-only" htmlFor="ingredient-status-filter">
                    Filter by status
                </label>
                <select
                    id="ingredient-status-filter"
                    value={statusFilter}
                    onChange={handleStatusFilterChange}
                    className="min-w-0 rounded-lg border border-pink-100 bg-white px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300"
                >
                    <option value="true">Active</option>
                    <option value="false">Inactive</option>
                    <option value="all">All</option>
                </select>

                <label className="sr-only" htmlFor="ingredient-category-filter">
                    Filter by category
                </label>
                <select
                    id="ingredient-category-filter"
                    value={categoryFilter}
                    onChange={(event) => setCategoryFilter(event.target.value)}
                    className="min-w-0 rounded-lg border border-pink-100 bg-white px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300"
                >
                    <option value="">All categories</option>
                    {categories.map((category) => (
                        <option key={category} value={category}>
                            {category}
                        </option>
                    ))}
                </select>

                <label className="sr-only" htmlFor="ingredient-unit-filter">
                    Filter by unit
                </label>
                <select
                    id="ingredient-unit-filter"
                    value={unitFilter}
                    onChange={(event) => setUnitFilter(event.target.value)}
                    className="min-w-0 rounded-lg border border-pink-100 bg-white px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300"
                >
                    <option value="">All units</option>
                    {units.map((unit) => (
                        <option key={unit} value={unit}>
                            {unit}
                        </option>
                    ))}
                </select>
            </div>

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
                    Loading ingredients...
                </p>
            ) : error ? null : filteredIngredients.length === 0 ? (
                <div className="rounded-xl border border-pink-100 bg-pink-50 p-8 text-center">
                    <p className="font-semibold text-slate-700">
                        {ingredients.length === 0
                            ? "No ingredients found for this status."
                            : "No ingredients match these filters."}
                    </p>
                    <p className="mt-1 text-sm text-gray-600">
                        {isOwner && ingredients.length === 0
                            ? "Add an ingredient to get started."
                            : "Try changing the search or filters."}
                    </p>
                </div>
            ) : (
                <div className="overflow-x-auto rounded-xl border border-pink-100">
                    <table className="min-w-[760px] w-full divide-y divide-pink-100 text-left">
                        <caption className="sr-only">
                            Ingredient stock and status
                        </caption>
                        <thead className="bg-pink-50 text-sm text-slate-700">
                            <tr>
                                <th scope="col" className="px-4 py-3 font-semibold">Name</th>
                                <th scope="col" className="px-4 py-3 font-semibold">Category</th>
                                <th scope="col" className="px-4 py-3 font-semibold">Unit</th>
                                <th scope="col" className="px-4 py-3 font-semibold">Current stock</th>
                                <th scope="col" className="px-4 py-3 font-semibold">Minimum stock</th>
                                <th scope="col" className="px-4 py-3 font-semibold">Status</th>
                                {isOwner && (
                                    <th scope="col" className="px-4 py-3 font-semibold">Cost per unit</th>
                                )}
                                {isOwner && (
                                    <th scope="col" className="px-4 py-3 font-semibold">Actions</th>
                                )}
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-pink-100 bg-white text-sm text-slate-700">
                            {filteredIngredients.map((ingredient) => (
                                <tr key={ingredient._id}>
                                    <td className="whitespace-nowrap px-4 py-3 font-medium">
                                        {ingredient.name}
                                    </td>
                                    <td className="px-4 py-3">{ingredient.category}</td>
                                    <td className="whitespace-nowrap px-4 py-3">{ingredient.unit}</td>
                                    <td className="whitespace-nowrap px-4 py-3">
                                        {String(ingredient.currentStock)}
                                    </td>
                                    <td className="whitespace-nowrap px-4 py-3">
                                        {String(ingredient.minimumStock)}
                                    </td>
                                    <td className="px-4 py-3">
                                        <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${
                                            ingredient.isActive
                                                ? "bg-green-100 text-green-800"
                                                : "bg-gray-100 text-gray-700"
                                        }`}>
                                            {ingredient.isActive ? "Active" : "Inactive"}
                                        </span>
                                    </td>
                                    {isOwner && (
                                        <td className="whitespace-nowrap px-4 py-3">
                                            {ingredient.costPerUnit}
                                        </td>
                                    )}
                                    {isOwner && (
                                        <td className="px-4 py-3">
                                            <div className="flex flex-wrap gap-2">
                                                <button
                                                    type="button"
                                                    onClick={() => openEditForm(ingredient)}
                                                    className="rounded-md border border-pink-200 px-3 py-1.5 font-semibold text-pink-700 hover:bg-pink-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500"
                                                >
                                                    Edit
                                                    <span className="sr-only"> {ingredient.name}</span>
                                                </button>
                                                <button
                                                    type="button"
                                                    onClick={() => handleToggleStatus(ingredient)}
                                                    disabled={updatingIngredientId === ingredient._id}
                                                    className="rounded-md border border-gray-200 px-3 py-1.5 font-semibold text-slate-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 disabled:cursor-not-allowed disabled:opacity-60"
                                                >
                                                    {ingredient.isActive ? "Deactivate" : "Activate"}
                                                    <span className="sr-only"> {ingredient.name}</span>
                                                </button>
                                            </div>
                                        </td>
                                    )}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </section>
    );
}

export default IngredientTable;
