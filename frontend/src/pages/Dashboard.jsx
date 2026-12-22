import { useEffect, useState } from "react";
import Layout from "../components/Layout";
import API from "../services/api";
import DashboardCards from "../components/DashboardCards";
import RevenueCards from "../components/RevenueCards";
import PendingActions from "../components/PendingActions";
import UpcomingOrders from "../components/UpcomingOrders";
import Heatmap from "../components/Heatmap";

const getStoredUserRole = () => {
    try {
        return JSON.parse(localStorage.getItem("user"))?.role ?? null;
    } catch {
        return null;
    }
};

function Dashboard() {
    const isOwner = getStoredUserRole() === "owner";
    const [dashboardData, setDashboardData] = useState(null);
    const [employeeUpcomingOrders, setEmployeeUpcomingOrders] = useState([]);
    const [heatmapData, setHeatmapData] = useState(null);
    const [heatmapUnavailable, setHeatmapUnavailable] = useState(false);
    const [dashboardError, setDashboardError] = useState("");
    const [isLoading, setIsLoading] = useState(true);
    const [reloadVersion, setReloadVersion] = useState(0);

    useEffect(() => {
        let isCurrentRequest = true;

        if (isOwner) {
            API.get("/dashboard")
                .then((response) => {
                    if (!isCurrentRequest) return;

                    if (
                        response.data?.success !== true ||
                        !response.data.data
                    ) {
                        setDashboardError("Failed to load dashboard.");
                        return;
                    }

                    setDashboardData(response.data.data);
                })
                .catch(() => {
                    if (isCurrentRequest) {
                        setDashboardError("Failed to load dashboard.");
                    }
                })
                .finally(() => {
                    if (isCurrentRequest) setIsLoading(false);
                });

            API.get("/heatmap")
                .then((response) => {
                    if (!isCurrentRequest) return;

                    if (!Array.isArray(response.data?.data)) {
                        setHeatmapUnavailable(true);
                        return;
                    }

                    setHeatmapData(response.data.data);
                })
                .catch(() => {
                    if (isCurrentRequest) setHeatmapUnavailable(true);
                });
        } else {
            API.get("/calendar")
                .then((response) => {
                    if (!isCurrentRequest) return;

                    if (!Array.isArray(response.data?.orders)) {
                        setDashboardError("Failed to load upcoming orders.");
                        return;
                    }

                    setEmployeeUpcomingOrders(response.data.orders.slice(0, 5));
                })
                .catch(() => {
                    if (isCurrentRequest) {
                        setDashboardError("Failed to load upcoming orders.");
                    }
                })
                .finally(() => {
                    if (isCurrentRequest) setIsLoading(false);
                });
        }

        return () => {
            isCurrentRequest = false;
        };
    }, [isOwner, reloadVersion]);

    const retryDashboard = () => {
        setDashboardError("");
        setHeatmapUnavailable(false);
        setHeatmapData(null);
        setIsLoading(true);
        setReloadVersion((version) => version + 1);
    };

    if (isLoading) {
        return (
            <Layout>
                <h2>Loading...</h2>
            </Layout>
        );
    }

    if (dashboardError || (isOwner && !dashboardData)) {
        return (
            <Layout>
                <div
                    role="alert"
                    className="rounded-xl border border-red-200 bg-red-50 p-5 text-red-700"
                >
                    <p>{dashboardError || "Failed to load dashboard."}</p>
                    <button
                        type="button"
                        onClick={retryDashboard}
                        className="mt-3 min-h-11 rounded-lg px-3 font-semibold underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
                    >
                        Try again
                    </button>
                </div>
            </Layout>
        );
    }

    if (!isOwner) {
        return (
            <Layout>
                <div className="mb-8">
                    <h1 className="text-5xl font-bold text-gray-800">
                        Dashboard
                    </h1>
                    <p className="mt-2 text-gray-500">
                        Welcome back! Here are your upcoming bakery orders.
                    </p>
                </div>

                <div className="grid grid-cols-1 gap-6">
                    <UpcomingOrders orders={employeeUpcomingOrders} />
                </div>
            </Layout>
        );
    }

    return (

        <Layout>

            <div className="mb-8">
                <h1 className="text-5xl font-bold text-gray-800">
                    Dashboard
                </h1>

                <p className="text-gray-500 mt-2">
                    Welcome back! Here's what's happening in your bakery today.
                </p>

            </div>

            <div className="grid grid-cols-2 gap-6">

                <DashboardCards
                    totalCustomers={dashboardData.totalCustomers}
                    totalOrders={dashboardData.totalOrders}
                    activeOrders={dashboardData.activeOrders}
                    completedOrders={dashboardData.completedOrders}
                />

                <RevenueCards
                    totalRevenue={dashboardData.totalRevenue}
                    revenueReceived={dashboardData.revenueReceived}
                    pendingPayments={dashboardData.pendingPayments}
                />

            </div>

            <div className="grid grid-cols-2 gap-6 mt-6">

                <UpcomingOrders
                    orders={dashboardData.upcomingOrders}
                />

                <PendingActions
                    inquiryOrders={dashboardData.inquiryOrders}
                    pendingPayments={dashboardData.pendingPayments}
                    todayOrders={dashboardData.todayOrders}
                    tomorrowOrders={dashboardData.tomorrowOrders}
                />

            </div>

            <div className="mt-6">
                {heatmapUnavailable ? (
                    <p
                        role="status"
                        className="rounded-xl border border-pink-100 bg-white p-5 text-gray-600"
                    >
                        The order heatmap is temporarily unavailable.
                    </p>
                ) : heatmapData ? (
                    <Heatmap heatmapData={heatmapData} />
                ) : null}
            </div>

        </Layout>

    );

}

export default Dashboard;