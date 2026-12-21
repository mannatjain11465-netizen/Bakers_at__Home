import { useEffect, useRef, useState } from "react";
import API from "../services/api";

const pendingOperationStorageKey = "bakers-at-home.pending-stock-operation";
const pendingOperationConflictStorageKey =
    "bakers-at-home.pending-stock-operation-conflict";
const maximumMilliunits = BigInt(Number.MAX_SAFE_INTEGER);
const decimalQuantityPattern = /^(?:0|[1-9]\d*)(?:\.\d{1,3})?$/;
const wholeQuantityPattern = /^[1-9]\d*$/;
const retryableErrorCodes = new Set([
    "UNKNOWN_TRANSACTION_OUTCOME",
    "TRANSACTION_UNAVAILABLE",
    "TRANSACTION_RETRIES_EXHAUSTED",
    "CONCURRENT_STOCK_CHANGE",
]);
const idempotencyConflictCodes = new Set([
    "IDEMPOTENCY_KEY_REUSED",
    "IDEMPOTENCY_KEY_CONFLICT",
]);
const idempotencyConflictMessage =
    "This operation is blocked because its idempotency key conflicts with an existing operation. An owner must manually investigate the stock balance and movement history. Do not retry or start another operation.";

const isStoredOperation = (value) =>
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof value.ingredientId === "string" &&
    (value.operationType === "IN" || value.operationType === "OUT") &&
    typeof value.quantity === "string" &&
    typeof value.reason === "string" &&
    typeof value.idempotencyKey === "string" &&
    value.idempotencyKey.length > 0;

const readPendingOperation = () => {
    try {
        const conflictKey = window.sessionStorage.getItem(
            pendingOperationConflictStorageKey
        );
        const serializedOperation = window.sessionStorage.getItem(
            pendingOperationStorageKey
        );
        if (!serializedOperation) {
            return conflictKey
                ? {
                    operation: null,
                    error: idempotencyConflictMessage,
                    conflictMessage: idempotencyConflictMessage,
                }
                : { operation: null, error: "", conflictMessage: "" };
        }

        const operation = JSON.parse(serializedOperation);
        if (!isStoredOperation(operation)) {
            return {
                operation: null,
                error: "A saved stock operation could not be restored. Do not start a new operation because its outcome may be unknown.",
                conflictMessage: conflictKey ? idempotencyConflictMessage : "",
            };
        }

        const hasConflict =
            Boolean(conflictKey) ||
            typeof operation.conflictMessage === "string";

        return {
            operation,
            error: "",
            conflictMessage: hasConflict ? idempotencyConflictMessage : "",
        };
    } catch {
        return {
            operation: null,
            error: "The saved stock operation could not be read. Do not start a new operation because its outcome may be unknown.",
            conflictMessage: "",
        };
    }
};

const toMilliunits = (value) => {
    const decimal = typeof value === "number" && Number.isFinite(value)
        ? String(value)
        : value;

    if (typeof decimal !== "string" || !decimalQuantityPattern.test(decimal)) {
        return null;
    }

    const [whole, fraction = ""] = decimal.split(".");
    const milliunits =
        BigInt(whole) * 1000n +
        BigInt(fraction.padEnd(3, "0") || "0");

    return milliunits <= maximumMilliunits ? milliunits : null;
};

const parseQuantity = (quantity, unit) => {
    if (typeof quantity !== "string" || quantity.length > 32) {
        return null;
    }

    if (unit === "pcs") {
        if (!wholeQuantityPattern.test(quantity)) {
            return null;
        }

        const milliunits = BigInt(quantity) * 1000n;
        return milliunits <= maximumMilliunits ? milliunits : null;
    }

    if (!decimalQuantityPattern.test(quantity)) {
        return null;
    }

    const milliunits = toMilliunits(quantity);
    return milliunits !== null && milliunits > 0n ? milliunits : null;
};

const formatMilliunits = (milliunits) => {
    const whole = milliunits / 1000n;
    const fraction = (milliunits % 1000n)
        .toString()
        .padStart(3, "0")
        .replace(/0+$/, "");

    return fraction ? `${whole}.${fraction}` : whole.toString();
};

const calculatePreview = (ingredient, quantity, operationType) => {
    if (!ingredient) {
        return { value: null, error: "" };
    }

    const currentStock = toMilliunits(ingredient.currentStock);
    if (currentStock === null) {
        return {
            value: null,
            error: "Current stock cannot be represented safely for a preview.",
        };
    }

    const quantityMilliunits = parseQuantity(quantity, ingredient.unit);
    if (quantityMilliunits === null) {
        return { value: null, error: "" };
    }

    const expectedStock = operationType === "IN"
        ? currentStock + quantityMilliunits
        : currentStock - quantityMilliunits;

    if (expectedStock < 0n) {
        return { value: null, error: "Insufficient stock for this Stock Out." };
    }
    if (expectedStock > maximumMilliunits) {
        return {
            value: null,
            error: "The resulting stock would exceed the supported range.",
        };
    }

    return { value: formatMilliunits(expectedStock), error: "" };
};

const getOperationErrorMessage = (requestError) => {
    const code = requestError.response?.data?.code;
    if (code === "INSUFFICIENT_STOCK") {
        return "Insufficient stock. The ingredient list is being refreshed; review the current stock and quantity before trying again.";
    }
    if (code === "INGREDIENT_INACTIVE") {
        return "This ingredient is no longer active. The ingredient list is being refreshed; select an active ingredient before starting another operation.";
    }

    return requestError.response?.data?.message ||
        requestError.message ||
        "The stock operation could not be completed.";
};

const isUncertainOutcome = (requestError) => {
    const status = requestError.response?.status;
    const code = requestError.response?.data?.code;

    return (
        !requestError.response ||
        status === 408 ||
        status >= 500 ||
        retryableErrorCodes.has(code) ||
        requestError.code === "ECONNABORTED" ||
        requestError.code === "ETIMEDOUT" ||
        requestError.code === "ERR_NETWORK"
    );
};

const isMovementResponse = (movement, operation) =>
    movement !== null &&
    typeof movement === "object" &&
    !Array.isArray(movement) &&
    movement.ingredient === operation.ingredientId &&
    movement.type === operation.operationType &&
    typeof movement.quantity === "string" &&
    typeof movement.unit === "string" &&
    typeof movement.previousStock === "string" &&
    typeof movement.newStock === "string" &&
    typeof movement.reason === "string";

function StockOperations() {
    const [savedOperation, setSavedOperation] = useState(readPendingOperation);
    const pendingOperation = savedOperation.operation;
    const [ingredients, setIngredients] = useState([]);
    const [ingredientsLoading, setIngredientsLoading] = useState(true);
    const [ingredientsError, setIngredientsError] = useState("");
    const [ingredientRefreshVersion, setIngredientRefreshVersion] = useState(0);
    const [operationType, setOperationType] = useState(
        pendingOperation?.operationType ?? "IN"
    );
    const [ingredientId, setIngredientId] = useState(
        pendingOperation?.ingredientId ?? ""
    );
    const [quantity, setQuantity] = useState(pendingOperation?.quantity ?? "");
    const [reason, setReason] = useState(pendingOperation?.reason ?? "");
    const [operationError, setOperationError] = useState("");
    const [successMovement, setSuccessMovement] = useState(null);
    const [confirmation, setConfirmation] = useState(null);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const submissionInProgress = useRef(false);
    const submitButtonRef = useRef(null);
    const dialogRef = useRef(null);
    const dialogConfirmRef = useRef(null);

    useEffect(() => {
        let isCurrentRequest = true;

        API.get("/ingredients?isActive=true")
            .then((response) => {
                if (!isCurrentRequest) {
                    return;
                }

                if (!Array.isArray(response.data?.data)) {
                    setIngredients([]);
                    setIngredientsError("The active ingredient response was invalid.");
                    return;
                }

                setIngredients(response.data.data);
                setIngredientsError("");
            })
            .catch((requestError) => {
                if (isCurrentRequest) {
                    setIngredientsError(
                        requestError.response?.data?.message ||
                        "Failed to load active ingredients."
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
    }, [ingredientRefreshVersion]);

    useEffect(() => {
        if (!confirmation) {
            return undefined;
        }

        dialogConfirmRef.current?.focus();
        const submitButton = submitButtonRef.current;

        const handleDialogKeyDown = (event) => {
            if (event.key === "Escape" && !isSubmitting) {
                event.preventDefault();
                setConfirmation(null);
                return;
            }

            if (event.key !== "Tab" || !dialogRef.current) {
                return;
            }

            const focusableElements = dialogRef.current.querySelectorAll(
                "button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])"
            );
            if (focusableElements.length === 0) {
                return;
            }

            const firstElement = focusableElements[0];
            const lastElement = focusableElements[focusableElements.length - 1];
            if (event.shiftKey && document.activeElement === firstElement) {
                event.preventDefault();
                lastElement.focus();
            } else if (!event.shiftKey && document.activeElement === lastElement) {
                event.preventDefault();
                firstElement.focus();
            }
        };

        window.addEventListener("keydown", handleDialogKeyDown);
        return () => {
            window.removeEventListener("keydown", handleDialogKeyDown);
            submitButton?.focus();
        };
    }, [confirmation, isSubmitting]);

    const selectedIngredient = ingredients.find(
        (ingredient) => ingredient._id === ingredientId
    );
    const successIngredient = successMovement
        ? ingredients.find((ingredient) => ingredient._id === successMovement.ingredient)
        : null;
    const preview = calculatePreview(selectedIngredient, quantity, operationType);
    const operationBlocked = Boolean(
        pendingOperation || savedOperation.error || savedOperation.conflictMessage
    );
    const pendingConflictMessage = savedOperation.conflictMessage || "";
    const isIngredientSelectDisabled =
        ingredientsLoading || isSubmitting || operationBlocked;
    const isFormDisabled =
        isIngredientSelectDisabled || !selectedIngredient;

    const refreshIngredients = () => {
        setIngredientsLoading(true);
        setIngredientsError("");
        setIngredientRefreshVersion((version) => version + 1);
    };

    const handleFormChange = (setter) => (event) => {
        setter(event.target.value);
        setOperationError("");
        setSuccessMovement(null);
    };

    const handleSubmit = (event) => {
        event.preventDefault();
        setOperationError("");

        if (savedOperation.error) {
            setOperationError(savedOperation.error);
            return;
        }
        if (pendingOperation) {
            setOperationError("Retry or resolve the pending operation before starting another one.");
            return;
        }
        if (!selectedIngredient) {
            setOperationError("Select an active ingredient.");
            return;
        }

        const normalizedReason = reason.trim();
        if (!normalizedReason) {
            setOperationError("Reason is required.");
            return;
        }

        const quantityMilliunits = parseQuantity(
            quantity,
            selectedIngredient.unit
        );
        if (quantityMilliunits === null) {
            setOperationError(
                selectedIngredient.unit === "pcs"
                    ? "Quantity must be a positive whole number for pcs."
                    : "Quantity must be a positive decimal with at most three decimal places."
            );
            return;
        }

        const currentStock = toMilliunits(selectedIngredient.currentStock);
        if (currentStock === null) {
            setOperationError("Current stock cannot be represented safely.");
            return;
        }

        const expectedStock = operationType === "IN"
            ? currentStock + quantityMilliunits
            : currentStock - quantityMilliunits;
        if (expectedStock < 0n) {
            setOperationError("Insufficient stock for this Stock Out.");
            return;
        }
        if (expectedStock > maximumMilliunits) {
            setOperationError("The resulting stock would exceed the supported range.");
            return;
        }

        setConfirmation({
            ingredientId: selectedIngredient._id,
            ingredientName: selectedIngredient.name,
            unit: selectedIngredient.unit,
            operationType,
            quantity,
            reason: normalizedReason,
            expectedStock: formatMilliunits(expectedStock),
        });
    };

    const clearSavedOperation = () => {
        try {
            window.sessionStorage.removeItem(pendingOperationStorageKey);
            window.sessionStorage.removeItem(pendingOperationConflictStorageKey);
            setSavedOperation({
                operation: null,
                error: "",
                conflictMessage: "",
            });
            return true;
        } catch {
            return false;
        }
    };

    const executeOperation = async (operation) => {
        if (submissionInProgress.current) {
            return;
        }

        submissionInProgress.current = true;
        setIsSubmitting(true);
        setOperationError("");
        setSuccessMovement(null);

        try {
            let response;
            try {
                const endpoint = operation.operationType === "IN"
                    ? "stock-in"
                    : "stock-out";
                response = await API.post(
                    `/ingredients/${operation.ingredientId}/${endpoint}`,
                    {
                        quantity: operation.quantity,
                        reason: operation.reason,
                    },
                    {
                        headers: {
                            "Idempotency-Key": operation.idempotencyKey,
                        },
                    }
                );
            } catch (requestError) {
                const message = getOperationErrorMessage(requestError);
                const errorCode = requestError.response?.data?.code;
                if (idempotencyConflictCodes.has(errorCode)) {
                    try {
                        window.sessionStorage.setItem(
                            pendingOperationConflictStorageKey,
                            operation.idempotencyKey
                        );
                        setSavedOperation({
                            operation,
                            error: "",
                            conflictMessage: idempotencyConflictMessage,
                        });
                        setOperationError("");
                    } catch {
                        try {
                            const serializedOperation =
                                window.sessionStorage.getItem(pendingOperationStorageKey);
                            const storedOperation = serializedOperation
                                ? JSON.parse(serializedOperation)
                                : null;

                            if (
                                !isStoredOperation(storedOperation) ||
                                storedOperation.ingredientId !== operation.ingredientId ||
                                storedOperation.operationType !== operation.operationType ||
                                storedOperation.quantity !== operation.quantity ||
                                storedOperation.reason !== operation.reason ||
                                storedOperation.idempotencyKey !== operation.idempotencyKey
                            ) {
                                throw new Error("The saved request does not match the pending operation.");
                            }

                            window.sessionStorage.setItem(
                                pendingOperationStorageKey,
                                JSON.stringify({
                                    ...storedOperation,
                                    conflictMessage: idempotencyConflictMessage,
                                })
                            );
                            setSavedOperation({
                                operation,
                                error: "",
                                conflictMessage: idempotencyConflictMessage,
                            });
                            setOperationError("");
                        } catch {
                            setSavedOperation({
                                operation,
                                error: "",
                                conflictMessage: idempotencyConflictMessage,
                            });
                            setOperationError(
                                "The idempotency conflict could not be persisted in session storage. The operation is blocked in this page only; do not reload or close it."
                            );
                        }
                    }
                } else if (isUncertainOutcome(requestError)) {
                    setOperationError(
                        `${message} The outcome may be unknown. Retry using the same request; do not start a different operation.`
                    );
                } else {
                    const wasCleared = clearSavedOperation();
                    setOperationError(wasCleared
                        ? message
                        : `${message} The saved request could not be cleared, so a different operation remains blocked.`);
                    if (
                        requestError.response?.data?.code === "INSUFFICIENT_STOCK" ||
                        requestError.response?.data?.code === "INGREDIENT_INACTIVE"
                    ) {
                        refreshIngredients();
                    }
                }
                return;
            }

            const movement = response.data?.data;
            if (
                response.data?.success !== true ||
                !isMovementResponse(movement, operation)
            ) {
                setOperationError(
                    "The server response did not confirm the stock operation. Retry using the same request."
                );
                return;
            }

            setSuccessMovement(movement);
            setIngredients((currentIngredients) =>
                currentIngredients.map((ingredient) =>
                    ingredient._id === movement.ingredient
                        ? { ...ingredient, currentStock: movement.newStock }
                        : ingredient
                )
            );
            setQuantity("");
            setReason("");

            const wasCleared = clearSavedOperation();
            if (!wasCleared) {
                setOperationError(
                    "The operation succeeded, but its saved retry key could not be cleared. Retry Same Request is safe."
                );
            }

            refreshIngredients();
        } finally {
            submissionInProgress.current = false;
            setIsSubmitting(false);
        }
    };

    const confirmOperation = () => {
        if (submissionInProgress.current || !confirmation) {
            return;
        }

        let idempotencyKey;
        try {
            if (typeof globalThis.crypto?.randomUUID !== "function") {
                throw new Error("Secure UUID generation is unavailable.");
            }
            idempotencyKey = globalThis.crypto.randomUUID();
        } catch {
            setOperationError(
                "A secure operation key could not be generated. This operation was not sent."
            );
            return;
        }

        const operation = {
            ingredientId: confirmation.ingredientId,
            operationType: confirmation.operationType,
            quantity: confirmation.quantity,
            reason: confirmation.reason,
            idempotencyKey,
        };

        try {
            window.sessionStorage.setItem(
                pendingOperationStorageKey,
                JSON.stringify(operation)
            );
        } catch {
            setOperationError(
                "The pending operation could not be saved securely, so it was not sent."
            );
            return;
        }

        setSavedOperation({ operation, error: "" });
        setConfirmation(null);
        void executeOperation(operation);
    };

    const retryPendingOperation = () => {
        if (pendingOperation && !pendingConflictMessage) {
            void executeOperation(pendingOperation);
        }
    };

    const pendingIngredient = pendingOperation
        ? ingredients.find((ingredient) => ingredient._id === pendingOperation.ingredientId)
        : null;

    return (
        <section aria-labelledby="stock-operations-heading">
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
                <div>
                    <h2
                        id="stock-operations-heading"
                        className="text-xl font-semibold text-slate-800"
                    >
                        Stock Operations
                    </h2>
                    <p className="mt-1 text-sm text-gray-500">
                        Record stock received or used by the bakery.
                    </p>
                </div>
                <button
                    type="button"
                    onClick={refreshIngredients}
                    disabled={ingredientsLoading || isSubmitting}
                    className="rounded-lg border border-pink-200 px-4 py-2 font-semibold text-pink-700 hover:bg-pink-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 disabled:cursor-not-allowed disabled:opacity-60"
                >
                    Refresh ingredients
                </button>
            </div>

            {savedOperation.error && (
                <p role="alert" className="mb-4 rounded-lg bg-red-50 p-3 text-red-700">
                    {savedOperation.error}
                </p>
            )}

            {ingredientsError && (
                <div
                    role="alert"
                    className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 p-4 text-red-700"
                >
                    <p>{ingredientsError}</p>
                    <button
                        type="button"
                        onClick={refreshIngredients}
                        disabled={ingredientsLoading}
                        className="rounded-md px-3 py-1 font-semibold underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 disabled:opacity-60"
                    >
                        Try again
                    </button>
                </div>
            )}

            {operationError && (
                <p role="alert" className="mb-4 rounded-lg bg-red-50 p-3 text-red-700">
                    {operationError}
                </p>
            )}

            {successMovement && (
                <section
                    aria-labelledby="stock-operation-success-heading"
                    className="mb-5 rounded-xl border border-green-200 bg-green-50 p-4 text-green-900"
                >
                    <h3
                        id="stock-operation-success-heading"
                        className="font-semibold"
                    >
                        Stock operation completed
                    </h3>
                    <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-2">
                        <div>
                            <dt className="font-medium">Ingredient</dt>
                            <dd>{successIngredient?.name || successMovement.ingredient}</dd>
                        </div>
                        <div>
                            <dt className="font-medium">Operation</dt>
                            <dd>{successMovement.type === "IN" ? "Stock In" : "Stock Out"}</dd>
                        </div>
                        <div>
                            <dt className="font-medium">Quantity</dt>
                            <dd>{successMovement.quantity} {successMovement.unit}</dd>
                        </div>
                        <div>
                            <dt className="font-medium">Previous stock</dt>
                            <dd>{successMovement.previousStock} {successMovement.unit}</dd>
                        </div>
                        <div>
                            <dt className="font-medium">Updated stock</dt>
                            <dd>{successMovement.newStock} {successMovement.unit}</dd>
                        </div>
                        <div className="sm:col-span-2">
                            <dt className="font-medium">Reason</dt>
                            <dd>{successMovement.reason}</dd>
                        </div>
                    </dl>
                </section>
            )}

            {pendingOperation && (
                <section
                    aria-labelledby="pending-operation-heading"
                    className="mb-5 rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-950"
                >
                    <h3 id="pending-operation-heading" className="font-semibold">
                        {pendingConflictMessage
                            ? "Idempotency conflict requires reconciliation"
                            : "An operation is awaiting confirmation"}
                    </h3>
                    <p className="mt-2 text-sm">
                        {pendingOperation.operationType === "IN" ? "Stock In" : "Stock Out"}{" "}
                        {pendingOperation.quantity}
                        {pendingIngredient?.unit ? ` ${pendingIngredient.unit}` : ""} for{" "}
                        {pendingIngredient?.name || `ingredient ${pendingOperation.ingredientId}`}
                    </p>
                    <p className="mt-1 text-sm">Reason: {pendingOperation.reason}</p>
                    {pendingConflictMessage ? (
                        <>
                            <p role="alert" className="mt-2 text-sm font-semibold">
                                {pendingConflictMessage}
                            </p>
                            <p className="mt-2 text-sm">
                                Do not retry this request or start another operation. An owner must manually investigate the stock balance and movement history. The pending request and its original key will remain saved and blocked.
                            </p>
                        </>
                    ) : (
                        <>
                            <p className="mt-2 text-sm">
                                Retry this exact request to safely confirm its outcome. Do not start a different operation until it is resolved.
                            </p>
                            <button
                                type="button"
                                onClick={retryPendingOperation}
                                disabled={isSubmitting}
                                className="mt-3 rounded-lg bg-amber-800 px-4 py-2 font-semibold text-white hover:bg-amber-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-700 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
                            >
                                {isSubmitting ? "Retrying..." : "Retry Same Request"}
                            </button>
                        </>
                    )}
                </section>
            )}

            {ingredientsLoading && (
                <p role="status" className="mb-4 text-gray-600">
                    Loading active ingredients...
                </p>
            )}

            {!ingredientsLoading && ingredients.length === 0 && !pendingOperation ? (
                <div className="rounded-xl border border-pink-100 bg-pink-50 p-8 text-center">
                    <p className="font-semibold text-slate-700">
                        No active ingredients are available for stock operations.
                    </p>
                </div>
            ) : (
                <form
                    onSubmit={handleSubmit}
                    className="grid gap-4 rounded-xl border border-pink-100 bg-white p-5 sm:grid-cols-2"
                >
                    <fieldset
                        disabled={operationBlocked || isSubmitting}
                        className="sm:col-span-2"
                    >
                        <legend className="mb-2 text-sm font-semibold text-slate-700">
                            Operation
                        </legend>
                        <div className="flex flex-wrap gap-4">
                            <label className="flex items-center gap-2 rounded-lg border border-pink-100 px-3 py-2 focus-within:ring-2 focus-within:ring-pink-300">
                                <input
                                    type="radio"
                                    name="stock-operation-type"
                                    value="IN"
                                    checked={operationType === "IN"}
                                    onChange={() => {
                                        setOperationType("IN");
                                        setOperationError("");
                                        setSuccessMovement(null);
                                    }}
                                    className="accent-pink-600"
                                />
                                <span>Stock In</span>
                            </label>
                            <label className="flex items-center gap-2 rounded-lg border border-pink-100 px-3 py-2 focus-within:ring-2 focus-within:ring-pink-300">
                                <input
                                    type="radio"
                                    name="stock-operation-type"
                                    value="OUT"
                                    checked={operationType === "OUT"}
                                    onChange={() => {
                                        setOperationType("OUT");
                                        setOperationError("");
                                        setSuccessMovement(null);
                                    }}
                                    className="accent-pink-600"
                                />
                                <span>Stock Out</span>
                            </label>
                        </div>
                    </fieldset>

                    <div>
                        <label
                            htmlFor="stock-operation-ingredient"
                            className="mb-1 block text-sm font-semibold text-slate-700"
                        >
                            Ingredient
                        </label>
                        <select
                            id="stock-operation-ingredient"
                            value={ingredientId}
                            onChange={handleFormChange(setIngredientId)}
                            disabled={isIngredientSelectDisabled}
                            required
                            className="w-full rounded-lg border border-pink-100 bg-white px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300 disabled:bg-gray-100"
                        >
                            <option value="">Select an active ingredient</option>
                            {pendingOperation && !ingredients.some(
                                (ingredient) => ingredient._id === pendingOperation.ingredientId
                            ) && (
                                <option value={pendingOperation.ingredientId}>
                                    Unavailable ingredient ({pendingOperation.ingredientId})
                                </option>
                            )}
                            {ingredients.map((ingredient) => (
                                <option key={ingredient._id} value={ingredient._id}>
                                    {ingredient.name}
                                </option>
                            ))}
                        </select>
                    </div>

                    <div>
                        <p
                            id="stock-operation-current-stock-label"
                            className="mb-1 block text-sm font-semibold text-slate-700"
                        >
                            Current stock
                        </p>
                        <output
                            aria-labelledby="stock-operation-current-stock-label"
                            aria-live="polite"
                            className="rounded-lg border border-pink-100 bg-pink-50 px-3 py-2 text-slate-800"
                        >
                            {selectedIngredient
                                ? `${String(selectedIngredient.currentStock ?? "—")} ${selectedIngredient.unit}`
                                : "Select an ingredient"}
                        </output>
                    </div>

                    <div>
                        <label
                            htmlFor="stock-operation-quantity"
                            className="mb-1 block text-sm font-semibold text-slate-700"
                        >
                            Quantity{selectedIngredient ? ` (${selectedIngredient.unit})` : ""}
                        </label>
                        <input
                            id="stock-operation-quantity"
                            type="text"
                            inputMode={selectedIngredient?.unit === "pcs" ? "numeric" : "decimal"}
                            value={quantity}
                            onChange={handleFormChange(setQuantity)}
                            disabled={isFormDisabled}
                            required
                            aria-describedby="stock-operation-quantity-help"
                            className="w-full rounded-lg border border-pink-100 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300 disabled:bg-gray-100"
                        />
                        <p
                            id="stock-operation-quantity-help"
                            className="mt-1 text-xs text-gray-500"
                        >
                            {selectedIngredient?.unit === "pcs"
                                ? "Enter a positive whole number."
                                : "Enter a positive decimal with no more than three decimal places."}
                        </p>
                    </div>

                    <div>
                        <label
                            htmlFor="stock-operation-reason"
                            className="mb-1 block text-sm font-semibold text-slate-700"
                        >
                            Reason
                        </label>
                        <textarea
                            id="stock-operation-reason"
                            value={reason}
                            onChange={handleFormChange(setReason)}
                            disabled={isFormDisabled}
                            required
                            rows="3"
                            className="w-full rounded-lg border border-pink-100 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-pink-300 disabled:bg-gray-100"
                        />
                    </div>

                    {selectedIngredient && !pendingOperation && (
                        <p
                            className={`rounded-lg p-3 text-sm sm:col-span-2 ${
                                preview.error
                                    ? "bg-amber-50 text-amber-900"
                                    : "bg-pink-50 text-slate-700"
                            }`}
                            aria-live="polite"
                        >
                            Expected resulting stock:{" "}
                            <strong>
                                {preview.value === null
                                    ? preview.error || "Enter a valid quantity to preview."
                                    : `${preview.value} ${selectedIngredient.unit}`}
                            </strong>
                        </p>
                    )}

                    <div className="flex justify-end sm:col-span-2">
                        <button
                            ref={submitButtonRef}
                            type="submit"
                            disabled={isFormDisabled || !quantity || !reason.trim()}
                            className="rounded-lg bg-pink-600 px-4 py-2 font-semibold text-white hover:bg-pink-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
                        >
                            Review {operationType === "IN" ? "Stock In" : "Stock Out"}
                        </button>
                    </div>
                </form>
            )}

            {confirmation && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
                    <div
                        ref={dialogRef}
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="stock-operation-confirmation-heading"
                        aria-describedby="stock-operation-confirmation-details"
                        tabIndex="-1"
                        className="w-full max-w-md rounded-xl bg-white p-6 shadow-xl focus:outline-none"
                    >
                        <h3
                            id="stock-operation-confirmation-heading"
                            className="text-lg font-semibold text-slate-800"
                        >
                            Confirm {confirmation.operationType === "IN" ? "Stock In" : "Stock Out"}
                        </h3>
                        <dl
                            id="stock-operation-confirmation-details"
                            className="mt-4 space-y-2 text-sm text-slate-700"
                        >
                            <div>
                                <dt className="font-semibold">Ingredient</dt>
                                <dd>{confirmation.ingredientName}</dd>
                            </div>
                            <div>
                                <dt className="font-semibold">Quantity</dt>
                                <dd>{confirmation.quantity} {confirmation.unit}</dd>
                            </div>
                            <div>
                                <dt className="font-semibold">
                                    {confirmation.operationType === "OUT"
                                        ? "Expected remaining stock"
                                        : "Expected resulting stock"}
                                </dt>
                                <dd>{confirmation.expectedStock} {confirmation.unit}</dd>
                            </div>
                            <div>
                                <dt className="font-semibold">Reason</dt>
                                <dd>{confirmation.reason}</dd>
                            </div>
                        </dl>
                        {operationError && (
                            <p role="alert" className="mt-4 rounded-lg bg-red-50 p-3 text-red-700">
                                {operationError}
                            </p>
                        )}
                        <div className="mt-6 flex justify-end gap-3">
                            <button
                                type="button"
                                onClick={() => {
                                    setConfirmation(null);
                                    setOperationError("");
                                }}
                                disabled={isSubmitting}
                                className="rounded-lg border border-gray-300 px-4 py-2 font-semibold text-slate-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 disabled:opacity-60"
                            >
                                Cancel
                            </button>
                            <button
                                ref={dialogConfirmRef}
                                type="button"
                                onClick={confirmOperation}
                                disabled={isSubmitting}
                                className="rounded-lg bg-pink-600 px-4 py-2 font-semibold text-white hover:bg-pink-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
                            >
                                {isSubmitting ? "Submitting..." : "Confirm and Submit"}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </section>
    );
}

export default StockOperations;
