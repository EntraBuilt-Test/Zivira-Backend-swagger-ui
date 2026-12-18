// src/models/final-settlement.model.ts
// Dec 2026 -- FFS (Full & Final Settlement) for an employee who left (Exit page > FFS).
// HR checks the proposed lines (pending salary, leave encashment, bonus, gratuity, loan recovery, notice
// recovery ...), edits them, saves a DRAFT and then SETTLES it in a payout month. Settled FFS show up in
// Payroll Overview > Settled Employees / Settlements for that month.
import mongoose, { Schema } from "mongoose";

const lineSchema = new Schema({ label: { type: String, required: true, trim: true }, amount: { type: Number, required: true }, note: { type: String, default: "" } }, { _id: false });

const finalSettlementSchema = new Schema(
  {
    tenantSlug: { type: String, required: true, lowercase: true, trim: true, index: true },
    employeeCode: { type: String, required: true, trim: true },
    lastWorkingDay: { type: Date, default: null },
    settlementMonth: { type: String, required: true, trim: true }, // YYYY-MM it is paid in
    earnings: { type: [lineSchema], default: [] },
    deductions: { type: [lineSchema], default: [] },
    totalEarnings: { type: Number, default: 0 },
    totalDeductions: { type: Number, default: 0 },
    netPayable: { type: Number, default: 0 },
    notes: { type: String, default: "" },
    status: { type: String, enum: ["DRAFT", "SETTLED"], default: "DRAFT", index: true },
    closeLoans: { type: Boolean, default: true },
    settledAt: { type: Date, default: null },
    settledBy: { type: String, default: null },
    updatedBy: { type: String, default: null }
  },
  { timestamps: true }
);
finalSettlementSchema.index({ tenantSlug: 1, employeeCode: 1 }, { unique: true });

export const FinalSettlementModel = mongoose.model("FinalSettlement", finalSettlementSchema, "final_settlements");
