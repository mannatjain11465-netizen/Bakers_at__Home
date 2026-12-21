import { useEffect, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import IngredientTable from "../components/IngredientTable";
import LowStockTable from "../components/LowStockTable";
import MovementHistory from "../components/MovementHistory";
import StockOperations from "../components/StockOperations";
import Layout from "../components/Layout";

const tabs = [
    {
        id: "ingredients",
        label: "Ingredients",
        placeholder: "Ingredient management will be available in the next phase.",
    },
    {
        id: "low-stock",
        label: "Low Stock",
        placeholder: "Low-stock alerts will be available in the next phase.",
    },
    {
        id: "stock-operations",
        label: "Stock Operations",
        placeholder: "Stock operations will be available in the next phase.",
    },
    {
        id: "movement-history",
        label: "Movement History",
        placeholder: "Global movement history will be available in the next phase.",
    },
];

const getStoredUser = () => {
    try {
        const storedUser = localStorage.getItem("user");
        if (!storedUser) {
            return null;
        }

        const user = JSON.parse(storedUser);
        return user && typeof user === "object" && !Array.isArray(user)
            ? user
            : null;
    } catch {
        return null;
    }
};

function Inventory() {
    const [searchParams, setSearchParams] = useSearchParams();
    const tabRefs = useRef({});
    const user = getStoredUser();
    const isOwner = user?.role === "owner";
    const tabValues = searchParams.getAll("tab");
    const requestedTab = tabValues.length === 1 ? tabValues[0] : null;
    const activeTab = tabs.some((tab) => tab.id === requestedTab)
        ? requestedTab
        : "ingredients";

    useEffect(() => {
        if (tabValues.length !== 1 || requestedTab !== activeTab) {
            setSearchParams({ tab: "ingredients" }, { replace: true });
        }
    }, [activeTab, requestedTab, setSearchParams, tabValues.length]);

    useEffect(() => {
        if (document.activeElement?.getAttribute("role") === "tab") {
            tabRefs.current[activeTab]?.focus();
        }
    }, [activeTab]);

    const selectTab = (tabId) => {
        if (tabId === activeTab) {
            return;
        }

        setSearchParams({ tab: tabId });
    };

    const handleTabKeyDown = (event) => {
        const currentIndex = tabs.findIndex((tab) => tab.id === activeTab);
        let nextIndex;

        if (event.key === "ArrowRight") {
            nextIndex = (currentIndex + 1) % tabs.length;
        } else if (event.key === "ArrowLeft") {
            nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
        } else if (event.key === "Home") {
            nextIndex = 0;
        } else if (event.key === "End") {
            nextIndex = tabs.length - 1;
        } else {
            return;
        }

        event.preventDefault();
        const nextTab = tabs[nextIndex];
        tabRefs.current[nextTab.id]?.focus();
        selectTab(nextTab.id);
    };

    return (
        <Layout>
            <section aria-labelledby="inventory-heading">
                <h1
                    id="inventory-heading"
                    className="mb-2 text-3xl font-bold text-slate-800 md:text-4xl"
                >
                    Inventory
                </h1>
                <p className="mb-6 text-gray-600">
                    Manage ingredients, stock, and movement history.
                </p>

                <div
                    role="tablist"
                    aria-label="Inventory sections"
                    className="flex flex-wrap gap-2 border-b border-pink-200"
                    onKeyDown={handleTabKeyDown}
                >
                    {tabs.map((tab) => (
                        <button
                            key={tab.id}
                            ref={(element) => {
                                tabRefs.current[tab.id] = element;
                            }}
                            id={`inventory-tab-${tab.id}`}
                            type="button"
                            role="tab"
                            aria-selected={activeTab === tab.id}
                            aria-controls={`inventory-panel-${tab.id}`}
                            tabIndex={activeTab === tab.id ? 0 : -1}
                            onClick={() => selectTab(tab.id)}
                            className={`rounded-t-lg px-4 py-3 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500 focus-visible:ring-offset-2 ${
                                activeTab === tab.id
                                    ? "border-b-2 border-pink-600 bg-pink-50 text-pink-700"
                                    : "text-gray-600 hover:bg-pink-50 hover:text-pink-700"
                            }`}
                        >
                            {tab.label}
                        </button>
                    ))}
                </div>

                {tabs.map((tab) => (
                    <div
                        key={tab.id}
                        id={`inventory-panel-${tab.id}`}
                        role="tabpanel"
                        aria-labelledby={`inventory-tab-${tab.id}`}
                        tabIndex={activeTab === tab.id ? 0 : -1}
                        hidden={activeTab !== tab.id}
                        className="mt-6 rounded-xl border border-pink-100 bg-white p-6 shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-pink-500"
                    >
                        {tab.id === "ingredients" ? (
                            activeTab === tab.id ? (
                                <IngredientTable isOwner={isOwner} />
                            ) : null
                        ) : tab.id === "low-stock" ? (
                            activeTab === tab.id ? <LowStockTable /> : null
                        ) : tab.id === "stock-operations" ? (
                            activeTab === tab.id ? <StockOperations /> : null
                        ) : tab.id === "movement-history" ? (
                            activeTab === tab.id ? <MovementHistory /> : null
                        ) : (
                            <>
                                <h2 className="mb-2 text-xl font-semibold text-slate-800">
                                    {tab.label}
                                </h2>
                                <p className="text-gray-600">{tab.placeholder}</p>
                            </>
                        )}
                    </div>
                ))}
            </section>
        </Layout>
    );
}

export default Inventory;
