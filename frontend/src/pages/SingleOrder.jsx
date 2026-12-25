import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import Layout from "../components/Layout";
import API from "../services/api";

import {
    FiArrowLeft,
    FiEdit,
    FiTrash2,
    FiUser,
    FiPhone,
    FiMapPin,
    FiGift,
    FiUsers,
    FiHeart
} from "react-icons/fi";

function SingleOrder() {

    const [order, setOrder] = useState(null);
    const [status, setStatus] = useState("");
    const [paymentHistory, setPaymentHistory] = useState(null);
    const [paymentLoading, setPaymentLoading] = useState(true);
    const [paymentError, setPaymentError] = useState("");
    const orderRequestRef = useRef(null);
    const paymentRequestRef = useRef(null);
    const receiptKeyRef = useRef(null);
    const receiptSubmissionLockRef = useRef(false);
    const refundKeyRef = useRef(null);
    const refundSubmissionLockRef = useRef(false);
    const reconciliationKeyRef = useRef(null);
    const reconciliationSubmissionLockRef = useRef(false);
    const [receiptAmount, setReceiptAmount] = useState("");
    const [receiptMethod, setReceiptMethod] = useState("Cash");
    const [receiptSubmitting, setReceiptSubmitting] = useState(false);
    const [receiptError, setReceiptError] = useState("");
    const [receiptSuccess, setReceiptSuccess] = useState("");
    const [refundAmount, setRefundAmount] = useState("");
    const [refundReason, setRefundReason] = useState("");
    const [refundSubmitting, setRefundSubmitting] = useState(false);
    const [refundError, setRefundError] = useState("");
    const [refundSuccess, setRefundSuccess] = useState("");
    const [reconciliationAmount, setReconciliationAmount] = useState("");
    const [reconciliationReason, setReconciliationReason] = useState("");
    const [reconciliationConfirmed, setReconciliationConfirmed] = useState(false);
    const [reconciliationSubmitting, setReconciliationSubmitting] = useState(false);
    const [reconciliationError, setReconciliationError] = useState("");
    const [reconciliationSuccess, setReconciliationSuccess] = useState("");

    const { orderId } = useParams();
    const navigate = useNavigate();

    const user = JSON.parse(localStorage.getItem("user"));
    const isOwner = user?.role === "owner";

    const handleStatusUpdate = async () => {

        try {

            const response = await API.put(
                `/orders/${orderId}/status`,
                { status }
            );

            setOrder(response.data.data);

            alert("Status updated successfully!");

        }

        catch {

            alert("Failed to update status.");

        }

    };

    const handleDelete = async () => {

        const confirmDelete = window.confirm(
            "Are you sure you want to delete this order?"
        );

        if (!confirmDelete) return;

        try {

            await API.delete(`/orders/${orderId}`);

            alert("Order deleted successfully!");

            navigate("/orders");

        }

        catch {

            alert("Failed to delete order.");

        }

    };

    const loadOrderDetails = useCallback(() => {
        orderRequestRef.current?.controller.abort();
        const controller = new AbortController();
        const requestId = Symbol("order-request");
        orderRequestRef.current = { controller, requestId };

        API.get(`/orders/${orderId}`, { signal: controller.signal })

            .then((response) => {

                if (orderRequestRef.current?.requestId === requestId) {
                    setOrder(response.data.data);
                    setStatus(response.data.data.status);
                }

            })

            .catch(() => {

                if (!controller.signal.aborted && orderRequestRef.current?.requestId === requestId) {
                    alert("Failed to load the order");
                }

            });

    }, [orderId]);

    useEffect(() => {
        loadOrderDetails();

        return () => {
            orderRequestRef.current?.controller.abort();
            orderRequestRef.current = null;
        };
    }, [loadOrderDetails]);

    const loadPaymentHistory = useCallback(() => {
        paymentRequestRef.current?.controller.abort();
        const controller = new AbortController();
        const requestId = Symbol("payment-history-request");
        paymentRequestRef.current = { controller, requestId };

        setPaymentHistory(null);
        setPaymentLoading(true);
        setPaymentError("");

        API.get(`/orders/${orderId}/payments`, { signal: controller.signal })
            .then((response) => {
                if (paymentRequestRef.current?.requestId === requestId) {
                    setPaymentHistory(response.data.data);
                }
            })
            .catch(() => {
                if (!controller.signal.aborted && paymentRequestRef.current?.requestId === requestId) {
                    setPaymentError("Failed to load payment history.");
                }
            })
            .finally(() => {
                if (paymentRequestRef.current?.requestId === requestId) {
                    setPaymentLoading(false);
                }
            });
    }, [orderId]);

    useEffect(() => {
        // The request is cancelled in cleanup when navigating or unmounting.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        loadPaymentHistory();

        return () => {
            paymentRequestRef.current?.controller.abort();
            paymentRequestRef.current = null;
        };
    }, [loadPaymentHistory]);

    const handleReceiptSubmit = async (event) => {
        if (receiptSubmissionLockRef.current) return;
        receiptSubmissionLockRef.current = true;
        event.preventDefault();
        setReceiptError("");
        setReceiptSuccess("");

        try {
            if (!/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/.test(receiptAmount) || /^0(?:\.0{1,2})?$/.test(receiptAmount)) {
                setReceiptError("Enter a positive amount with at most two decimal places.");
                return;
            }

            if (!receiptKeyRef.current) {
                receiptKeyRef.current = crypto.randomUUID();
            }

            setReceiptSubmitting(true);
            await API.post(
                `/orders/${orderId}/payments/receipts`,
                { amount: receiptAmount, paymentMethod: receiptMethod },
                { headers: { "Idempotency-Key": receiptKeyRef.current } }
            );
            setReceiptAmount("");
            setReceiptError("");
            setReceiptSuccess("Receipt recorded successfully.");
            receiptKeyRef.current = null;
            loadPaymentHistory();
        } catch (error) {
            const code = error.response?.data?.code;
            const messages = {
                PAYMENT_LEDGER_UNVERIFIED: "This order must be reconciled before recording a receipt.",
                PAYMENT_OVERPAYMENT: "This receipt would exceed the order balance.",
                IDEMPOTENCY_KEY_CONFLICT: "This submission conflicts with an existing payment request.",
            };
            setReceiptError(messages[code] || (error.response ? error.response.data?.message : "Network error. Check your connection and retry."));
        } finally {
            setReceiptSubmitting(false);
            receiptSubmissionLockRef.current = false;
        }
    };

    const handleRefundSubmit = async (event) => {
        if (refundSubmissionLockRef.current) return;
        refundSubmissionLockRef.current = true;
        event.preventDefault();
        setRefundError("");
        setRefundSuccess("");

        try {
            if (!/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/.test(refundAmount) || /^0(?:\.0{1,2})?$/.test(refundAmount)) {
                setRefundError("Enter a positive amount with at most two decimal places.");
                return;
            }
            if (!refundReason.trim()) {
                setRefundError("Enter a refund reason.");
                return;
            }

            if (!refundKeyRef.current) {
                refundKeyRef.current = crypto.randomUUID();
            }

            setRefundSubmitting(true);
            await API.post(
                `/orders/${orderId}/payments/refunds`,
                { amount: refundAmount, reason: refundReason },
                { headers: { "Idempotency-Key": refundKeyRef.current } }
            );
            setRefundAmount("");
            setRefundReason("");
            setRefundError("");
            setRefundSuccess("Refund recorded successfully.");
            refundKeyRef.current = null;
            loadPaymentHistory();
        } catch (error) {
            const code = error.response?.data?.code;
            const messages = {
                PAYMENT_LEDGER_UNVERIFIED: "This order must be reconciled before recording a refund.",
                PAYMENT_OVER_REFUND: "This refund exceeds the available paid balance.",
                REFUND_EXCEEDS_PAID_BALANCE: "This refund exceeds the available paid balance.",
                IDEMPOTENCY_KEY_CONFLICT: "This submission conflicts with an existing payment request.",
                INVALID_REFUND_REASON: "Enter a non-empty refund reason.",
                INVALID_AMOUNT: "Enter a positive amount with at most two decimal places.",
            };
            setRefundError(messages[code] || (error.response ? error.response.data?.message : "Network error. Check your connection and retry."));
        } finally {
            setRefundSubmitting(false);
            refundSubmissionLockRef.current = false;
        }
    };

    const handleReconciliationSubmit = async (event) => {
        if (reconciliationSubmissionLockRef.current) return;
        reconciliationSubmissionLockRef.current = true;
        event.preventDefault();
        setReconciliationError("");
        setReconciliationSuccess("");

        try {
            if (!/^(?:0|[1-9]\d{0,8})(?:\.\d{1,2})?$/.test(reconciliationAmount)) {
                setReconciliationError("Enter zero or a positive amount with at most two decimal places.");
                return;
            }
            if (!reconciliationReason.trim()) {
                setReconciliationError("Enter a reconciliation reason.");
                return;
            }
            if (!reconciliationConfirmed) {
                setReconciliationError("Confirm the legacy balance before submitting.");
                return;
            }
            if (!reconciliationKeyRef.current) reconciliationKeyRef.current = crypto.randomUUID();

            setReconciliationSubmitting(true);
            await API.post(
                `/orders/${orderId}/payments/reconciliation`,
                { openingBalance: reconciliationAmount, reason: reconciliationReason, idempotencyKey: reconciliationKeyRef.current }
            );
            setReconciliationAmount("");
            setReconciliationReason("");
            setReconciliationConfirmed(false);
            setReconciliationError("");
            setReconciliationSuccess("Legacy payment balance reconciled successfully.");
            reconciliationKeyRef.current = null;
            loadOrderDetails();
            loadPaymentHistory();
        } catch (error) {
            const code = error.response?.data?.code;
            const messages = {
                PAYMENT_LEDGER_ALREADY_VERIFIED: "This order has already been reconciled.",
                LEGACY_BALANCE_MISMATCH: "The submitted amount must exactly match the legacy advance paid.",
                INVALID_LEGACY_PAYMENT_DATA: "The legacy payment data is inconsistent and must be reviewed.",
                LEGACY_ADVANCE_EXCEEDS_TOTAL: "The legacy advance exceeds the order total.",
                IDEMPOTENCY_KEY_CONFLICT: "This reconciliation conflicts with an existing request.",
                RECONCILIATION_CONFLICT: "The reconciliation history conflicts with this request.",
            };
            setReconciliationError(messages[code] || (error.response ? error.response.data?.message : "Network error. Check your connection and retry."));
        } finally {
            setReconciliationSubmitting(false);
            reconciliationSubmissionLockRef.current = false;
        }
    };

    if (!order) {

        return (

            <Layout>

                <h1 className="text-3xl font-bold">
                    Loading...
                </h1>

            </Layout>

        );

    }

    const statusColors = {

        Inquiry: "bg-yellow-100 text-yellow-700",

        Confirmed: "bg-blue-100 text-blue-700",

        "In Progress": "bg-purple-100 text-purple-700",

        Ready: "bg-green-100 text-green-700",

        Delivered: "bg-emerald-100 text-emerald-700",

        Cancelled: "bg-red-100 text-red-700"

    };

    return (

        <Layout>
                        <button
                            onClick={() => navigate("/orders")}
                            className="
                                flex
                                items-center
                                gap-2
                                text-pink-600
                                hover:text-pink-700
                                font-medium
                                mb-6
                                cursor-pointer
                            "
                        >
                            <FiArrowLeft />
                            Back to Orders
                        </button>

                        <div className="flex justify-between items-start mb-10">

                            <div>

                                <h1 className="text-5xl font-bold text-slate-800">

                                    {
                                        order.items.length === 1
                                            ? order.items[0].name
                                            : `${order.items[0].name} +${order.items.length - 1} more`
                                    }

                                </h1>

                                <p className="text-gray-500 mt-3 text-lg">

                                    {order.customer?.name || "Unknown Customer"}

                                    {" • "}

                                    {order.occasion}

                                </p>

                            </div>

                            <div className="flex items-center gap-3">

                                <span
                                    className={`
                                        px-4
                                        py-2
                                        rounded-full
                                        text-sm
                                        font-semibold
                                        ${statusColors[order.status]}
                                    `}
                                >
                                    {order.status}
                                </span>

                                {isOwner && (

                                    <button
                                        onClick={() =>
                                            navigate(`/orders/${orderId}/edit`)
                                        }
                                        className="
                                            flex
                                            items-center
                                            gap-2
                                            bg-pink-600
                                            hover:bg-pink-700
                                            text-white
                                            px-5
                                            py-2.5
                                            rounded-xl
                                            font-semibold
                                            cursor-pointer
                                        "
                                    >

                                        <FiEdit />

                                        Edit

                                    </button>

                                )}

                                {isOwner && (

                                    <button
                                        onClick={handleDelete}
                                        className="
                                            flex
                                            items-center
                                            gap-2
                                            bg-red-500
                                            hover:bg-red-600
                                            text-white
                                            px-5
                                            py-2.5
                                            rounded-xl
                                            font-semibold
                                            cursor-pointer
                                        "
                                    >

                                        <FiTrash2 />

                                        Delete

                                    </button>

                                )}

                            </div>

                        </div>

                        <div className="grid grid-cols-2 gap-6">

                            {isOwner && order.payment?.ledgerState !== "VERIFIED" && (
                                <div className="bg-white rounded-2xl shadow-md border border-pink-100 p-6">
                                    <h2 className="text-2xl font-bold mb-3">Reconcile Legacy Payment</h2>
                                    <p className="text-sm text-gray-600 mb-4">
                                        Legacy advance paid: <strong>₹{order.payment?.advancePaid}</strong>. This value is unverified until you confirm it.
                                    </p>
                                    <form onSubmit={handleReconciliationSubmit} className="space-y-4">
                                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                                            <label className="space-y-2">
                                                <span className="text-sm font-semibold text-slate-700">Opening balance</span>
                                                <input type="text" inputMode="decimal" value={reconciliationAmount} onChange={(event) => setReconciliationAmount(event.target.value)} placeholder="0.00" disabled={reconciliationSubmitting} className="w-full px-4 py-3 rounded-xl border border-pink-100 focus:outline-none focus:ring-2 focus:ring-pink-300" />
                                            </label>
                                            <label className="space-y-2">
                                                <span className="text-sm font-semibold text-slate-700">Reason</span>
                                                <input type="text" value={reconciliationReason} onChange={(event) => setReconciliationReason(event.target.value)} placeholder="Verified against previous records" disabled={reconciliationSubmitting} className="w-full px-4 py-3 rounded-xl border border-pink-100 focus:outline-none focus:ring-2 focus:ring-pink-300" />
                                            </label>
                                        </div>
                                        <label className="flex items-start gap-3 text-sm text-gray-700">
                                            <input type="checkbox" checked={reconciliationConfirmed} onChange={(event) => setReconciliationConfirmed(event.target.checked)} disabled={reconciliationSubmitting} className="mt-1" />
                                            <span>I confirm this opening balance exactly matches the legacy advance paid.</span>
                                        </label>
                                        <button type="submit" disabled={reconciliationSubmitting} className="bg-pink-600 hover:bg-pink-700 disabled:opacity-50 text-white px-5 py-3 rounded-xl font-semibold">
                                            {reconciliationSubmitting ? "Reconciling..." : "Reconcile payment"}
                                        </button>
                                    </form>
                                    {reconciliationError && <p className="mt-3 text-sm text-red-500">{reconciliationError}</p>}
                                    {reconciliationSuccess && <p className="mt-3 text-sm text-green-600">{reconciliationSuccess}</p>}
                                </div>
                            )}

                            <div
                                className="
                                    bg-white
                                    rounded-2xl
                                    shadow-md
                                    border
                                    border-pink-100
                                    p-6
                                "
                            >

                                <h2 className="text-2xl font-bold mb-6">

                                    Customer

                                </h2>

                                <div className="space-y-5">

                                    <div className="flex items-center gap-3">

                                        <FiUser className="text-pink-500" />

                                        <span>

                                            {order.customer?.name || "-"}

                                        </span>

                                    </div>

                                    <div className="flex items-center gap-3">

                                        <FiPhone className="text-pink-500" />

                                        <span>

                                            {order.customer?.phone || "-"}

                                        </span>

                                    </div>

                                    {order.orderType === "Delivery" && (

                                        <div className="flex items-start gap-3">

                                            <FiMapPin className="text-pink-500 mt-1" />

                                            <div>

                                                <p className="font-medium">

                                                    Address

                                                </p>

                                                <p className="text-gray-600">

                                                    {order.address}

                                                </p>

                                            </div>

                                        </div>

                                    )}

                                </div>

                            </div>

                            {isOwner && (
                                <div className="bg-white rounded-2xl shadow-md border border-pink-100 p-6">
                                    <h2 className="text-2xl font-bold mb-6">Record Receipt</h2>
                                    <form onSubmit={handleReceiptSubmit} className="grid grid-cols-1 sm:grid-cols-[1fr_1fr_auto] gap-4 items-end">
                                        <label className="space-y-2">
                                            <span className="text-sm font-semibold text-slate-700">Amount</span>
                                            <input
                                                type="text"
                                                inputMode="decimal"
                                                value={receiptAmount}
                                                onChange={(event) => setReceiptAmount(event.target.value)}
                                                placeholder="25.00"
                                                disabled={receiptSubmitting}
                                                className="w-full px-4 py-3 rounded-xl border border-pink-100 focus:outline-none focus:ring-2 focus:ring-pink-300"
                                            />
                                        </label>
                                        <label className="space-y-2">
                                            <span className="text-sm font-semibold text-slate-700">Payment method</span>
                                            <select
                                                value={receiptMethod}
                                                onChange={(event) => setReceiptMethod(event.target.value)}
                                                disabled={receiptSubmitting}
                                                className="w-full px-4 py-3 rounded-xl border border-pink-100 focus:outline-none focus:ring-2 focus:ring-pink-300"
                                            >
                                                <option value="Cash">Cash</option>
                                                <option value="Google Pay">Google Pay</option>
                                            </select>
                                        </label>
                                        <button
                                            type="submit"
                                            disabled={receiptSubmitting}
                                            className="bg-pink-600 hover:bg-pink-700 disabled:opacity-50 text-white px-5 py-3 rounded-xl font-semibold"
                                        >
                                            {receiptSubmitting ? "Recording..." : "Record receipt"}
                                        </button>
                                    </form>
                                    {receiptError && <p className="mt-3 text-sm text-red-500">{receiptError}</p>}
                                    {receiptSuccess && <p className="mt-3 text-sm text-green-600">{receiptSuccess}</p>}
                                </div>
                            )}

                            {isOwner && (
                                <div className="bg-white rounded-2xl shadow-md border border-pink-100 p-6">
                                    <h2 className="text-2xl font-bold mb-6">Record Refund</h2>
                                    <form onSubmit={handleRefundSubmit} className="grid grid-cols-1 sm:grid-cols-[1fr_1fr_auto] gap-4 items-end">
                                        <label className="space-y-2">
                                            <span className="text-sm font-semibold text-slate-700">Amount</span>
                                            <input
                                                type="text"
                                                inputMode="decimal"
                                                value={refundAmount}
                                                onChange={(event) => setRefundAmount(event.target.value)}
                                                placeholder="10.00"
                                                disabled={refundSubmitting}
                                                className="w-full px-4 py-3 rounded-xl border border-pink-100 focus:outline-none focus:ring-2 focus:ring-pink-300"
                                            />
                                        </label>
                                        <label className="space-y-2">
                                            <span className="text-sm font-semibold text-slate-700">Reason</span>
                                            <input
                                                type="text"
                                                value={refundReason}
                                                onChange={(event) => setRefundReason(event.target.value)}
                                                placeholder="Customer refund"
                                                disabled={refundSubmitting}
                                                className="w-full px-4 py-3 rounded-xl border border-pink-100 focus:outline-none focus:ring-2 focus:ring-pink-300"
                                            />
                                        </label>
                                        <button
                                            type="submit"
                                            disabled={refundSubmitting}
                                            className="bg-pink-600 hover:bg-pink-700 disabled:opacity-50 text-white px-5 py-3 rounded-xl font-semibold"
                                        >
                                            {refundSubmitting ? "Recording..." : "Record refund"}
                                        </button>
                                    </form>
                                    {refundError && <p className="mt-3 text-sm text-red-500">{refundError}</p>}
                                    {refundSuccess && <p className="mt-3 text-sm text-green-600">{refundSuccess}</p>}
                                </div>
                            )}

                            <div
                                className="
                                    bg-white
                                    rounded-2xl
                                    shadow-md
                                    border
                                    border-pink-100
                                    p-6
                                "
                            >

                                <h2 className="text-2xl font-bold mb-6">
                                    Payment History
                                </h2>

                                {paymentLoading && (
                                    <p className="text-gray-500">
                                        Loading payment history...
                                    </p>
                                )}

                                {!paymentLoading && paymentError && (
                                    <div className="space-y-3">
                                        <p className="text-red-500">{paymentError}</p>
                                        <button
                                            type="button"
                                            onClick={loadPaymentHistory}
                                            className="text-pink-600 hover:text-pink-700 font-semibold"
                                        >
                                            Retry
                                        </button>
                                    </div>
                                )}

                                {!paymentLoading && !paymentError && paymentHistory && (
                                    <>
                                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-6">
                                            <div>
                                                <p className="text-xs uppercase text-gray-400">Total Amount</p>
                                                <p className="font-bold text-slate-700">₹{paymentHistory.totalAmount}</p>
                                            </div>
                                            <div>
                                                <p className="text-xs uppercase text-gray-400">Net Paid</p>
                                                <p className="font-bold text-green-600">₹{paymentHistory.netPaid}</p>
                                            </div>
                                            <div>
                                                <p className="text-xs uppercase text-gray-400">Outstanding</p>
                                                <p className="font-bold text-red-500">₹{paymentHistory.outstanding}</p>
                                            </div>
                                        </div>

                                        {paymentHistory.transactions?.length ? (
                                            <div className="overflow-x-auto">
                                                <table className="w-full min-w-[680px] text-left text-sm">
                                                    <thead className="border-b border-pink-100 text-xs uppercase text-gray-400">
                                                        <tr>
                                                            <th className="py-3 pr-4">Type</th>
                                                            <th className="py-3 pr-4">Amount</th>
                                                            <th className="py-3 pr-4">Reason</th>
                                                            <th className="py-3 pr-4">Performed by</th>
                                                            <th className="py-3 pr-4">Date</th>
                                                            <th className="py-3">Running net paid</th>
                                                        </tr>
                                                    </thead>
                                                    <tbody>
                                                        {paymentHistory.transactions.map((transaction) => (
                                                            <tr key={transaction._id} className="border-b border-gray-100 last:border-0">
                                                                <td className="py-3 pr-4 font-semibold">{transaction.type}</td>
                                                                <td className="py-3 pr-4">₹{transaction.amount}</td>
                                                                <td className="py-3 pr-4">{transaction.reason || "-"}</td>
                                                                <td className="py-3 pr-4">
                                                                    {transaction.performedBy?.name || transaction.performedBy?._id || transaction.performedBy || "-"}
                                                                </td>
                                                                <td className="py-3 pr-4 whitespace-nowrap">
                                                                    {transaction.occurredAt ? new Date(transaction.occurredAt).toLocaleString() : "-"}
                                                                </td>
                                                                <td className="py-3">₹{transaction.runningNetPaid}</td>
                                                            </tr>
                                                        ))}
                                                    </tbody>
                                                </table>
                                            </div>
                                        ) : (
                                            <p className="text-gray-500">
                                                No payment transactions recorded yet.
                                            </p>
                                        )}
                                    </>
                                )}

                            </div>

                            <div
                                className="
                                    bg-white
                                    rounded-2xl
                                    shadow-md
                                    border
                                    border-pink-100
                                    p-6
                                "
                            >

                                <h2 className="text-2xl font-bold mb-6">

                                    Celebration

                                </h2>

                                <div className="space-y-5">

                                    <div className="flex items-center gap-3">

                                        <FiGift className="text-pink-500" />

                                        <span>

                                            {order.occasion}

                                        </span>

                                    </div>

                                    <div className="flex items-center gap-3">

                                        <FiHeart className="text-pink-500" />

                                        <span>

                                            {order.celebrant?.name || "-"}

                                        </span>

                                    </div>

                                    {order.occasion === "Birthday" && (

                                        <>

                                            <div className="flex items-center gap-3">

                                                <FiUsers className="text-pink-500" />

                                                <span>

                                                    {order.celebrant?.age} Years

                                                </span>

                                            </div>

                                            <div className="flex items-center gap-3">

                                                <FiUser className="text-pink-500" />

                                                <span>

                                                    {order.celebrant?.gender}

                                                </span>

                                            </div>

                                        </>

                                    )}

                                </div>

                            </div>

                        </div>

                        <div className="grid grid-cols-2 gap-6 mt-6">

                        <div
                            className="
                                bg-white
                                rounded-2xl
                                shadow-md
                                border
                                border-pink-100
                                p-6
                            "
                        >

                            <h2 className="text-2xl font-bold mb-6">
                                Order Items
                            </h2>

                            <div className="space-y-5">

                                {order.items.map((item, index) => (

                                    <div
                                        key={index}
                                        className="
                                            border
                                            border-pink-100
                                            rounded-xl
                                            p-4
                                        "
                                    >

                                        <div className="flex justify-between items-start">

                                            <div>

                                                <h3 className="text-xl font-semibold text-slate-800">
                                                    {item.name}
                                                </h3>

                                                <p className="text-gray-500 mt-1">
                                                    {item.category}
                                                </p>

                                            </div>

                                            <span
                                                className="
                                                    bg-pink-50
                                                    text-pink-700
                                                    border
                                                    border-pink-200
                                                    px-3
                                                    py-1
                                                    rounded-full
                                                    text-sm
                                                "
                                            >
                                                {item.quantity} {item.unit}
                                            </span>

                                        </div>

                                        <div className="grid grid-cols-3 gap-4 mt-5">

                                            <div>

                                                <p className="text-xs uppercase text-gray-400">
                                                    Weight
                                                </p>

                                                <p className="font-medium">
                                                    {item.weight
                                                        ? `${item.weight} kg`
                                                        : "-"}
                                                </p>

                                            </div>

                                            <div>

                                                <p className="text-xs uppercase text-gray-400">
                                                    Flavour
                                                </p>

                                                <p className="font-medium">
                                                    {item.flavour || "-"}
                                                </p>

                                            </div>

                                            <div>

                                                <p className="text-xs uppercase text-gray-400">
                                                    Price
                                                </p>

                                                <p className="font-bold text-pink-600">
                                                    ₹{item.unitPrice}
                                                </p>

                                            </div>

                                        </div>

                                    </div>

                                ))}

                            </div>

                        </div>

                        <div className="space-y-6">

                            <div
                                className="
                                    bg-white
                                    rounded-2xl
                                    shadow-md
                                    border
                                    border-pink-100
                                    p-6
                                "
                            >

                                <h2 className="text-2xl font-bold mb-6">
                                    Payment Summary
                                </h2>

                                <div className="space-y-5">

                                    <div className="flex justify-between">
                                        <span>Total Amount</span>
                                        <span className="font-bold">
                                            ₹{order.payment?.totalAmount}
                                        </span>
                                    </div>

                                    <div className="flex justify-between">
                                        <span>Advance Paid</span>
                                        <span className="font-bold text-green-600">
                                            ₹{order.payment?.advancePaid}
                                        </span>
                                    </div>

                                    <div className="flex justify-between">
                                        <span>Remaining</span>
                                        <span className="font-bold text-red-500">
                                            ₹{order.payment?.remainingAmount}
                                        </span>
                                    </div>

                                    <div className="flex justify-between">
                                        <span>Method</span>
                                        <span>
                                            {order.payment?.paymentMethod}
                                        </span>
                                    </div>

                                    <div className="flex justify-between">

                                        <span>Status</span>

                                        <span
                                            className="
                                                bg-pink-50
                                                text-pink-700
                                                border
                                                border-pink-200
                                                rounded-full
                                                px-3
                                                py-1
                                                text-sm
                                            "
                                        >
                                            {order.payment?.paymentStatus}
                                        </span>

                                    </div>

                                </div>

                            </div>

                            <div
                                className="
                                    bg-white
                                    rounded-2xl
                                    shadow-md
                                    border
                                    border-pink-100
                                    p-6
                                "
                            >

                                <h2 className="text-2xl font-bold mb-6">
                                    Delivery Details
                                </h2>

                                <div className="space-y-5">

                                    <div className="flex justify-between">

                                        <span>Date</span>

                                        <span className="font-medium">
                                            {new Date(
                                                order.deliveryDate
                                            ).toLocaleDateString()}
                                        </span>

                                    </div>

                                    <div className="flex justify-between">

                                        <span>Time</span>

                                        <span className="font-medium">
                                            {order.deliveryTime}
                                        </span>

                                    </div>

                                    <div className="flex justify-between">

                                        <span>Type</span>

                                        <span
                                            className="
                                                bg-pink-50
                                                text-pink-700
                                                border
                                                border-pink-200
                                                rounded-full
                                                px-3
                                                py-1
                                                text-sm
                                            "
                                        >
                                            {order.orderType}
                                        </span>

                                    </div>

                                    <div>

                                        <p className="text-xs uppercase text-gray-400 mb-2">
                                            Address
                                        </p>

                                        <p className="text-gray-700">

                                            {order.orderType === "Delivery"
                                                ? order.address
                                                : "No delivery address (Pickup Order)"}

                                        </p>

                                    </div>

                                </div>

                            </div>

                        </div>

                    </div>

                    <div className="grid grid-cols-2 gap-6 mt-6">

                        <div
                            className="
                                bg-white
                                rounded-2xl
                                shadow-md
                                border
                                border-pink-100
                                p-6
                            "
                        >

                            <h2 className="text-2xl font-bold mb-6">
                                Discussion Notes
                            </h2>

                            <div
                                className="
                                    bg-pink-50
                                    rounded-xl
                                    p-5
                                    border
                                    border-pink-100
                                    min-h-28
                                "
                            >

                                <p className="text-gray-700 leading-7">

                                    {order.discussionNotes?.trim()
                                        ? order.discussionNotes
                                        : "No discussion notes available."}

                                </p>

                            </div>

                        </div>

                        <div className="space-y-6">

                            <div
                                className="
                                    bg-white
                                    rounded-2xl
                                    shadow-md
                                    border
                                    border-pink-100
                                    p-6
                                "
                            >

                                <h2 className="text-2xl font-bold mb-6">
                                    Update Status
                                </h2>

                                <select
                                    value={status}
                                    onChange={(e) => setStatus(e.target.value)}
                                    className="
                                        w-full
                                        border
                                        border-pink-100
                                        rounded-xl
                                        px-4
                                        py-3
                                        focus:outline-none
                                        focus:ring-2
                                        focus:ring-pink-300
                                    "
                                >
                                    <option value="Inquiry">
                                        Inquiry
                                    </option>

                                    <option value="Confirmed">
                                        Confirmed
                                    </option>

                                    <option value="In Progress">
                                        In Progress
                                    </option>

                                    <option value="Ready">
                                        Ready
                                    </option>

                                    <option value="Delivered">
                                        Delivered
                                    </option>

                                    <option value="Cancelled">
                                        Cancelled
                                    </option>

                                </select>

                                <button
                                    onClick={handleStatusUpdate}
                                    className="
                                        w-full
                                        mt-5
                                        bg-pink-600
                                        hover:bg-pink-700
                                        text-white
                                        py-3
                                        rounded-xl
                                        font-semibold
                                        transition-all
                                        cursor-pointer
                                    "
                                >

                                    Update Status

                                </button>

                            </div>

                            <div
                                className="
                                    bg-white
                                    rounded-2xl
                                    shadow-md
                                    border
                                    border-pink-100
                                    p-6
                                "
                            >

                                <h2 className="text-2xl font-bold mb-6">
                                    Reference Images
                                </h2>

                                {order.referenceImages?.length > 0 ? (

                                    <div className="grid grid-cols-2 gap-4">

                                        {order.referenceImages.map((image, index) => (

                                            <img
                                                key={index}
                                                src={image.url || image}
                                                alt={`Reference ${index + 1}`}
                                                className="
                                                    w-full
                                                    h-40
                                                    object-cover
                                                    rounded-xl
                                                    border
                                                "
                                            />

                                        ))}

                                    </div>

                                ) : (

                                    <div
                                        className="
                                            h-40
                                            rounded-xl
                                            border-2
                                            border-dashed
                                            border-pink-200
                                            flex
                                            items-center
                                            justify-center
                                            text-gray-400
                                        "
                                    >

                                        No Reference Images

                                    </div>

                                )}

                            </div>

                        </div>

                    </div>

                </Layout>

            );

        }

        export default SingleOrder;
