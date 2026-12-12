
import express from "express";

import {
    createCustomer,
    getAllCustomers,
    getCustomerById,
    updateCustomer,
    deleteCustomer,
    getCustomerProfile,
} from "../controllers/customerController.js";

import { protect } from "../middleware/authMiddleware.js";
import { authorize } from "../middleware/authorize.js";

const router = express.Router();

// Create customer — Owner and Employee
router.post("/", protect, authorize("owner", "employee"), createCustomer);

// View customers — Owner and Employee
router.get("/", protect, authorize("owner", "employee"), getAllCustomers);
router.get("/:id", protect, authorize("owner", "employee"), getCustomerById);
router.get("/:id/profile", protect, authorize("owner", "employee"), getCustomerProfile);

// Update customer — Owner and Employee
router.put("/:id", protect, authorize("owner", "employee"), updateCustomer);

// Delete customer — Owner only
router.delete("/:id", protect, authorize("owner"), deleteCustomer);

export default router;
