// src/models/payroll-month.model.ts
// Dec 2026 -- greytHR-style Payroll Overview: one row per tenant + payroll month (YYYY-MM)
// holding the month's switches.
//  inputsLocked      Payroll Inputs Lock / Unlock - when locked, payroll rows of the month cannot be
//                    generated, refreshed or edited.
//  employeeViewHeld  Employee View Release / Hold - when held, employees do not see this month's payslip.
//  payrollLocked     Payroll Lock / Unlock - Lock = every row of the month is LOCKED (final).
//  stopSalary        "Stop Salary Processing" - employee codes left out of this month's payroll (Exclusion).
import mongoose, { Schema } from "mongoose";

const payrollMonthSchema = new Schema(
  {
    tenantSlug: { type: String, required: true, lowercase: true, trim: true, index: true },
    month: { type: String, required: true, trim: true }, // YYYY-MM
    inputsLocked: { type: Boolean, default: false },
    employeeViewHeld: { type: Boolean, default: false },
    payrollLocked: { type: Boolean, default: false },
    stopSalary: {
      type: [new Schema({ employeeCode: String, reason: String, by: String, at: Date }, { _id: false })],
      default: []
    },
    // Employee LOP Days: HR's corrected LOP days for the month (replaces the automatic count).
    lopOverrides: {
      type: [new Schema({ employeeCode: String, days: Number, reason: String, by: String, at: Date }, { _id: false })],
      default: []
    },
    // Cutoff dates (YYYY-MM-DD) - attendance / LOP period for this payroll month. null = 1st to last day of the month.
    cutoffFrom: { type: String, default: null },
    cutoffTo: { type: String, default: null },
    updatedBy: { type: String, default: null }
  },
  { timestamps: true }
);
payrollMonthSchema.index({ tenantSlug: 1, month: 1 }, { unique: true });

export const PayrollMonthModel = mongoose.model("PayrollMonth", payrollMonthSchema);

// Default cutoff = calendar month.
export function defaultCutoff(month: string) {
  const [y, m] = month.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, "0")}` };
}
// [start, endExclusive) as UTC dates for queries
export function cutoffRange(c: { from: string; to: string }) {
  const start = new Date(`${c.from}T00:00:00Z`); const end = new Date(new Date(`${c.to}T00:00:00Z`).getTime() + 86400000);
  return { start, end };
}

export async function payrollMonthOf(tenantSlug: string, month: string) {
  const row = (await PayrollMonthModel.findOne({ tenantSlug, month }).lean()) as any;
  const def = defaultCutoff(month);
  return {
    cutoff: { from: row?.cutoffFrom || def.from, to: row?.cutoffTo || def.to, custom: Boolean(row?.cutoffFrom || row?.cutoffTo) },
    inputsLocked: Boolean(row?.inputsLocked),
    employeeViewHeld: Boolean(row?.employeeViewHeld),
    payrollLocked: Boolean(row?.payrollLocked),
    stopSalary: (row?.stopSalary ?? []) as { employeeCode: string; reason?: string; by?: string; at?: Date }[],
    lopOverrides: (row?.lopOverrides ?? []) as { employeeCode: string; days: number; reason?: string; by?: string; at?: Date }[]
  };
}
