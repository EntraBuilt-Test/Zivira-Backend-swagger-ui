// Employee CTC (salary breakup) loaded by HR from the master sheet's CTC tab.
// One row per employee per version: CURRENT and REVISION (e.g. the
// "Appraisal / Market Correction 2026" salary from 1st April 2026).
// Monthly amounts: basic ... grossMonthly. Annual amounts: grossAnnual,
// pf, bonusAnnual, gratuityAnnual, ltaAnnual, totalCtc.
import mongoose, { Schema } from "mongoose";

const employeeCtcSchema = new Schema(
  {
    tenantSlug: { type: String, required: true, lowercase: true, trim: true, index: true },
    employeeCode: { type: String, required: true, trim: true, index: true },
    version: { type: String, enum: ["CURRENT", "REVISION"], required: true },
    label: { type: String, trim: true, default: "" },          // e.g. "Current", "Appraisal / Market Correction 2026"
    effectiveFrom: { type: Date, default: null },
    region: { type: String, trim: true, default: "" },
    basic: { type: Number, default: 0 },
    hra: { type: Number, default: 0 },
    edu: { type: Number, default: 0 },
    medical: { type: Number, default: 0 },
    uniform: { type: Number, default: 0 },
    bonus: { type: Number, default: 0 },
    lta: { type: Number, default: 0 },
    supplementary: { type: Number, default: 0 },
    grossMonthly: { type: Number, default: 0 },
    grossAnnual: { type: Number, default: 0 },
    pf: { type: Number, default: 0 },
    bonusAnnual: { type: Number, default: 0 },
    gratuityAnnual: { type: Number, default: 0 },
    ltaAnnual: { type: Number, default: 0 },
    totalCtc: { type: Number, default: 0 }
  },
  { timestamps: true }
);
employeeCtcSchema.index({ tenantSlug: 1, employeeCode: 1, version: 1 }, { unique: true });

export const EmployeeCtcModel = mongoose.model("EmployeeCtc", employeeCtcSchema, "employee_ctc");
