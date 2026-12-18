// src/models/reimbursement.model.ts
// Dec 2026 -- Payroll Inputs > Reimbursement (greytHR style). HR enters an approved claim
// (fuel, mobile, medical, travel ...) for an employee and payroll month. When that month's payroll
// is processed the amount is added to net pay (not part of gross, no PF / ESI / PT on it) and the
// claim becomes APPLIED.
import mongoose, { Schema } from "mongoose";

const reimbursementSchema = new Schema(
  {
    tenantSlug: { type: String, required: true, lowercase: true, trim: true, index: true },
    employeeCode: { type: String, required: true, trim: true, index: true },
    month: { type: String, required: true, trim: true }, // YYYY-MM payroll month it is paid in
    category: { type: String, required: true, trim: true },
    amount: { type: Number, required: true },
    note: { type: String, trim: true, default: null },
    status: { type: String, enum: ["APPROVED", "APPLIED"], default: "APPROVED", index: true },
    createdBy: { type: String, default: null }
  },
  { timestamps: true }
);
reimbursementSchema.index({ tenantSlug: 1, employeeCode: 1, month: 1 });

export const ReimbursementModel = mongoose.model("Reimbursement", reimbursementSchema, "reimbursements");
