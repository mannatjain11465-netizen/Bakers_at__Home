import {
    createExpense as createExpenseRecord,
    getExpenseById as getExpenseRecord,
    getExpenseSummary as getExpenseSummaryData,
    ExpenseServiceError,
    listExpenses as listExpenseRecords,
    updateExpense as updateExpenseRecord,
    voidExpense as voidExpenseRecord,
} from "../services/expenseService.js";

const handleExpenseRequest = async (res, operation, request) => {
    try {
        const result = await request();
        return result;
    } catch (error) {
        if (error instanceof ExpenseServiceError) {
            return res.status(error.statusCode).json({
                success: false,
                message: error.message,
                code: error.code,
            });
        }

        if (
            error.name === "ValidationError" ||
            error.name === "CastError"
        ) {
            return res.status(400).json({
                success: false,
                message: error.message,
                code: "INVALID_EXPENSE",
            });
        }

        console.error(`${operation} failed:`, error);
        return res.status(500).json({
            success: false,
            message: "Internal server error.",
            code: "INTERNAL_SERVER_ERROR",
        });
    }
};

export const createExpense = (req, res) =>
    handleExpenseRequest(res, "Create expense", async () => {
        const expense = await createExpenseRecord({
            body: req.body,
            ownerId: req.user?._id,
        });
        return res.status(201).json({
            success: true,
            data: expense,
        });
    });

export const listExpenses = (req, res) =>
    handleExpenseRequest(res, "List expenses", async () => {
        const result = await listExpenseRecords({ query: req.query });
        return res.status(200).json({
            success: true,
            ...result,
        });
    });

export const getExpenseSummary = (req, res) =>
    handleExpenseRequest(res, "Get expense summary", async () => {
        const data = await getExpenseSummaryData({ query: req.query });
        return res.status(200).json({
            success: true,
            data,
        });
    });

export const getExpenseById = (req, res) =>
    handleExpenseRequest(res, "Get expense", async () => {
        const expense = await getExpenseRecord({ id: req.params.id });
        return res.status(200).json({
            success: true,
            data: expense,
        });
    });

export const updateExpense = (req, res) =>
    handleExpenseRequest(res, "Update expense", async () => {
        const expense = await updateExpenseRecord({
            id: req.params.id,
            body: req.body,
            ownerId: req.user?._id,
        });
        return res.status(200).json({
            success: true,
            data: expense,
        });
    });

export const voidExpense = (req, res) =>
    handleExpenseRequest(res, "Void expense", async () => {
        const expense = await voidExpenseRecord({
            id: req.params.id,
            body: req.body,
            ownerId: req.user?._id,
        });
        return res.status(200).json({
            success: true,
            data: expense,
        });
    });
