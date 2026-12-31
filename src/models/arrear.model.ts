import mongoose, { Schema } from "mongoose";

// Zivira_HR_Client_Requirement_1A.docx Phase 1 MVP item "Arrears" — a one-off
// adjustment (positive or negative) applied to a specific employee's
// Payroll Run for a specific month, e.g. a backdated salary revision or a
// correction. Picked up automatically when that month's Payroll Run is
// generated (see company.routes.ts).
const arrearSchema = new Schema(
  {
    tenantSlug: { type: String, required: true, lowercase: true, trim: true, index: true },
    employeeCode: { type: String, required: true, index: true },
    month: { type: String, required: true }, // "YYYY-MM" — the payroll month this arrear applies to
    amount: { type: Number, required: true },
    reason: { type: String, trim: true, default: null },
    status: { type: String, enum: ["PENDING", "APPLIED"], default: "PENDING", index: true },
    // Dec 2026 -- LOP Reversal: pay back Loss of Pay days of an earlier month in this month's salary
    // (amount = that month's gross / its working days x days).
    type: { type: String, enum: ["ARREAR", "LOP_REVERSAL", "REVISION"], default: "ARREAR" },
    revisionId: { type: Schema.Types.ObjectId, default: null },
    // Dec 2026 (HR): the Basic part of the arrear - PF is also taken on it (12% of earned Basic + Basic arrears)
    basicAmount: { type: Number, default: 0 }, // REVISION: the salary revision these arrears belong to
    sourceMonth: { type: String, default: null }, // "YYYY-MM" the LOP days came from
    days: { type: Number, default: null },
    perDay: { type: Number, default: null }
  },
  { timestamps: true }
);

arrearSchema.index({ tenantSlug: 1, employeeCode: 1, month: 1 });

export const ArrearModel = mongoose.model("Arrear", arrearSchema, "arrears");
