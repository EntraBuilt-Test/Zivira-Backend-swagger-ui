// Dec 2026 -- greytHR-style Salary Revision history (HR > employee > Update Salary).
// One row per revision: previous and revised salary (CTC parts), effective date, payout month (when the
// arrears for the months between are paid), remarks for the employee and private notes.
// The salary payroll uses still lives in EmployeeCtc (CURRENT = before the latest revision, REVISION = latest).
import mongoose, { Schema } from "mongoose";

const salaryRevisionSchema = new Schema(
  {
    tenantSlug: { type: String, required: true, lowercase: true, trim: true, index: true },
    employeeCode: { type: String, required: true, trim: true, index: true },
    effectiveFrom: { type: Date, required: true },
    payoutMonth: { type: String, required: true },            // YYYY-MM
    previous: { type: Schema.Types.Mixed, default: {} },       // { basic, hra, ..., totalCtc }
    revised: { type: Schema.Types.Mixed, default: {} },
    remarks: { type: String, default: "" },                    // visible to the employee
    notes: { type: String, default: "" },                      // HR only
    arrearId: { type: Schema.Types.ObjectId, default: null },
    arrearAmount: { type: Number, default: 0 },
    arrearMonths: { type: [new Schema({ month: String, amount: Number }, { _id: false })], default: [] },
    updatedBy: { type: String, default: null }
  },
  { timestamps: true }
);
salaryRevisionSchema.index({ tenantSlug: 1, employeeCode: 1, effectiveFrom: -1 });

export const SalaryRevisionModel = mongoose.model("SalaryRevision", salaryRevisionSchema, "salary_revisions");
