const decimalAmountPattern = /^\d+(?:\.\d{1,2})?$/;

const toMinorUnits = (amount) => {
    if (typeof amount !== "string" || !decimalAmountPattern.test(amount)) {
        return null;
    }

    const [whole, fraction = ""] = amount.split(".");
    return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0") || "0");
};

const getBarWidth = (amount, maximum) => {
    if (amount <= 0n || maximum <= 0n) {
        return "0%";
    }

    const hundredthsOfPercent = amount * 10000n / maximum;
    const width = hundredthsOfPercent === 0n ? 1n : hundredthsOfPercent;
    return `${width / 100n}.${String(width % 100n).padStart(2, "0")}%`;
};

const getCurrentUtcMonth = () => {
    const now = new Date();
    return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
};

const isMonthInDateRange = (month, filters) => {
    const [year, monthNumber] = month.split("-").map(Number);
    const monthEndDate = new Date(0);
    monthEndDate.setUTCHours(0, 0, 0, 0);
    monthEndDate.setUTCFullYear(year, monthNumber, 0);

    const monthStart = `${month}-01`;
    const monthEnd = `${month}-${String(monthEndDate.getUTCDate()).padStart(2, "0")}`;

    return (!filters.from || filters.from <= monthEnd) &&
        (!filters.to || filters.to >= monthStart);
};

const formatUtcMonth = (month) => {
    const match = /^(\d{4})-(\d{2})$/.exec(month);
    if (!match) return month;

    const year = Number(match[1]);
    const monthNumber = Number(match[2]);
    if (monthNumber < 1 || monthNumber > 12) return month;

    const date = new Date(0);
    date.setUTCHours(0, 0, 0, 0);
    date.setUTCFullYear(year, monthNumber - 1, 1);

    return date.toLocaleDateString("en-IN", {
        month: "short",
        year: "numeric",
        timeZone: "UTC",
    });
};

function ExpenseAnalytics({ summary, filters, isLoading, error, onRetry }) {
    if (isLoading) {
        return (
            <section
                aria-labelledby="expense-analytics-heading"
                className="mb-6 rounded-xl border border-pink-100 bg-white p-6 text-center text-gray-600 shadow-sm"
                role="status"
            >
                <h2 id="expense-analytics-heading" className="sr-only">
                    Expense analytics
                </h2>
                Loading expense analytics...
            </section>
        );
    }

    if (error) {
        return (
            <section
                aria-labelledby="expense-analytics-heading"
                className="mb-6 rounded-xl border border-red-200 bg-red-50 p-5 text-red-700"
            >
                <h2 id="expense-analytics-heading" className="font-semibold">
                    Expense analytics unavailable
                </h2>
                <p className="mt-1 text-sm">{error}</p>
                <button
                    type="button"
                    onClick={onRetry}
                    className="mt-3 min-h-11 rounded-lg px-3 font-semibold underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
                >
                    Retry analytics
                </button>
            </section>
        );
    }

    if (
        !summary ||
        !Array.isArray(summary.categoryBreakdown) ||
        !Array.isArray(summary.monthlyBreakdown)
    ) {
        return (
            <section
                aria-labelledby="expense-analytics-heading"
                className="mb-6 rounded-xl border border-red-200 bg-red-50 p-5 text-red-700"
                role="alert"
            >
                <h2 id="expense-analytics-heading" className="font-semibold">
                    Expense analytics unavailable
                </h2>
                <p className="mt-1 text-sm">
                    The summary response was invalid.
                </p>
            </section>
        );
    }

    const totalAmount = toMinorUnits(summary.totalAmount);
    const categoryRows = summary.categoryBreakdown.map((item) => ({
        ...item,
        amountInMinorUnits: toMinorUnits(item.totalAmount),
    }));
    const monthlyRows = summary.monthlyBreakdown
        .map((item) => ({
            ...item,
            amountInMinorUnits: toMinorUnits(item.totalAmount),
        }))
        .sort((left, right) => left.month.localeCompare(right.month));

    if (
        totalAmount === null ||
        categoryRows.some((item) => item.amountInMinorUnits === null) ||
        monthlyRows.some((item) => item.amountInMinorUnits === null)
    ) {
        return (
            <section
                aria-labelledby="expense-analytics-heading"
                className="mb-6 rounded-xl border border-red-200 bg-red-50 p-5 text-red-700"
                role="alert"
            >
                <h2 id="expense-analytics-heading" className="font-semibold">
                    Expense analytics unavailable
                </h2>
                <p className="mt-1 text-sm">
                    The summary contained an invalid monetary value.
                </p>
            </section>
        );
    }

    const currentMonth = getCurrentUtcMonth();
    const currentMonthIsInRange = isMonthInDateRange(currentMonth, filters);
    const currentMonthAmount = monthlyRows.find(
        (item) => item.month === currentMonth
    )?.totalAmount ?? "0.00";
    const maxCategoryAmount = categoryRows.reduce(
        (maximum, item) => item.amountInMinorUnits > maximum
            ? item.amountInMinorUnits
            : maximum,
        0n
    );
    const maxMonthlyAmount = monthlyRows.reduce(
        (maximum, item) => item.amountInMinorUnits > maximum
            ? item.amountInMinorUnits
            : maximum,
        0n
    );

    return (
        <section
            aria-labelledby="expense-analytics-heading"
            className="mb-6 space-y-5"
        >
            <div>
                <h2
                    id="expense-analytics-heading"
                    className="text-2xl font-bold text-slate-800"
                >
                    Expense analytics
                </h2>
                <p className="mt-1 text-sm text-gray-600">
                    Analytics exclude voided expenses. The same applied filters are used for the list and summary.
                </p>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <SummaryCard
                    label="Total expenses"
                    value={`₹${summary.totalAmount}`}
                    detail="For the applied filters"
                />
                <SummaryCard
                    label="Recorded entries"
                    value={summary.expenseCount.toLocaleString("en-IN")}
                    detail="Voided entries are excluded"
                />
                <SummaryCard
                    label="Current-month expenses"
                    value={currentMonthIsInRange
                        ? `₹${currentMonthAmount}`
                        : "—"}
                    detail={currentMonthIsInRange
                        ? `${formatUtcMonth(currentMonth)} within the applied filters`
                        : "Outside the selected date range"}
                />
            </div>

            <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
                <section
                    aria-labelledby="expense-category-breakdown-heading"
                    className="min-w-0 rounded-xl border border-pink-100 bg-white p-4 shadow-sm sm:p-6"
                >
                    <h3
                        id="expense-category-breakdown-heading"
                        className="text-lg font-semibold text-slate-800"
                    >
                        Spending by category
                    </h3>
                    {categoryRows.length === 0 ? (
                        <p className="mt-4 text-sm text-gray-600">
                            No recorded expenses match these filters.
                        </p>
                    ) : (
                        <ul className="mt-4 space-y-4">
                            {categoryRows.map((item) => (
                                <li key={item.category} className="min-w-0">
                                    <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                                        <span className="min-w-0 break-words font-medium text-slate-800">
                                            {item.category}
                                        </span>
                                        <span className="min-w-0 break-all text-right font-semibold tabular-nums text-slate-800">
                                            ₹{item.totalAmount}
                                        </span>
                                    </div>
                                    <p className="mt-1 text-xs text-gray-500">
                                        {item.expenseCount.toLocaleString("en-IN")}{" "}
                                        {item.expenseCount === 1 ? "expense" : "expenses"}
                                    </p>
                                    <div
                                        aria-hidden="true"
                                        className="mt-2 h-2.5 overflow-hidden rounded-full bg-pink-100"
                                    >
                                        <div
                                            className={`h-full rounded-full bg-pink-500 ${
                                                item.amountInMinorUnits > 0n ? "min-w-px" : ""
                                            }`}
                                            style={{
                                                width: getBarWidth(
                                                    item.amountInMinorUnits,
                                                    maxCategoryAmount
                                                ),
                                            }}
                                        />
                                    </div>
                                </li>
                            ))}
                        </ul>
                    )}
                </section>

                <section
                    aria-labelledby="expense-monthly-trend-heading"
                    className="min-w-0 rounded-xl border border-pink-100 bg-white p-4 shadow-sm sm:p-6"
                >
                    <h3
                        id="expense-monthly-trend-heading"
                        className="text-lg font-semibold text-slate-800"
                    >
                        Monthly spending
                    </h3>
                    {monthlyRows.length === 0 ? (
                        <p className="mt-4 text-sm text-gray-600">
                            No monthly totals are available for these filters.
                        </p>
                    ) : (
                        <ul className="mt-4 space-y-4">
                            {monthlyRows.map((item) => (
                                <li key={item.month} className="min-w-0">
                                    <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                                        <span className="font-medium text-slate-800">
                                            {formatUtcMonth(item.month)}
                                        </span>
                                        <span className="min-w-0 break-all text-right font-semibold tabular-nums text-slate-800">
                                            ₹{item.totalAmount}
                                        </span>
                                    </div>
                                    <div
                                        aria-hidden="true"
                                        className="mt-2 h-3 overflow-hidden rounded-full bg-pink-100"
                                    >
                                        <div
                                            className={`h-full rounded-full bg-pink-500 ${
                                                item.amountInMinorUnits > 0n ? "min-w-px" : ""
                                            }`}
                                            style={{
                                                width: getBarWidth(
                                                    item.amountInMinorUnits,
                                                    maxMonthlyAmount
                                                ),
                                            }}
                                        />
                                    </div>
                                    <p className="mt-1 text-xs text-gray-500">
                                        {item.expenseCount.toLocaleString("en-IN")}{" "}
                                        {item.expenseCount === 1 ? "expense" : "expenses"}
                                    </p>
                                </li>
                            ))}
                        </ul>
                    )}
                </section>
            </div>
        </section>
    );
}

function SummaryCard({ label, value, detail }) {
    return (
        <article className="min-w-0 rounded-xl border border-pink-100 bg-white p-4 shadow-sm sm:p-5">
            <h3 className="text-sm font-semibold text-gray-600">{label}</h3>
            <p className="mt-2 break-words text-2xl font-bold tabular-nums text-slate-800">
                {value}
            </p>
            <p className="mt-1 text-xs text-gray-500">{detail}</p>
        </article>
    );
}

export default ExpenseAnalytics;
