// src/utils/payroll-calc.ts
// Dec 2026 -- shared payroll maths for the greytHR-style Payroll tab.
import { AttendanceModel } from "../models/attendance.model.js";
import { LeaveApplicationModel } from "../models/leave-application.model.js";
import { overBalanceLwpMap } from "./leave-entitlement.js";
import { StatutoryRuleModel } from "../models/statutory-rule.model.js";
import { HolidayModel } from "../models/holiday.model.js";
import { payrollMonthOf, cutoffRange } from "../models/payroll-month.model.js";

const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

// Net pay of a payroll row from all its parts (one formula everywhere).
export function payrollNetOf(r: any) {
  return n(r.grossEarnings) - n(r.lwpDeduction) - n(r.loanDeduction) + n(r.arrears) + n(r.incentive) - n(r.estimatedTax)
    - n(r.pfEmployee) - n(r.professionalTax) - n(r.esiEmployee) + n(r.otAmount) + n(r.reimbursement);
}
// Dec 2026 -- PF / ESI / PT are worked out on what is actually earned for the month (after Loss of Pay):
// earned Basic = Basic x paid days / standard days, earned Gross = Gross - LOP deduction.
export function earnedOf(r: { basic: number; grossEarnings: number; workingDays: number; lwpDays: number; lwpDeduction: number; arrearsBasic?: number; arrears?: number }) {
  const wd = n(r.workingDays);
  const ratio = wd > 0 ? Math.max(0, (wd - n(r.lwpDays)) / wd) : 1;
  // HR (Dec 2026): PF basic = earned Basic + the Basic part of arrears paid this month (e.g. revision arrears 4 x 1,500)
  // HR (Dec 2026): ESI is also taken on the arrears paid this month (esiGross); who is covered still goes by the monthly gross
  const gross = Math.max(0, n(r.grossEarnings) - n(r.lwpDeduction));
  return { basic: n(r.basic) * ratio + n(r.arrearsBasic), gross, esiGross: Math.max(0, gross + n(r.arrears)) };
}
export function lwpDeductionOf(r: any, days: number) {
  return n(r.workingDays) ? Math.round((n(r.grossEarnings) / n(r.workingDays)) * days) : 0;
}

// Automatic LOP days for many employees: ABSENT attendance + approved Loss of Pay leave + paid leave beyond eligibility.
// Uses the month's cutoff dates (Payroll Overview > Cutoff, default 1st - last day).
export async function lopAutoMap(tenantSlug: string, employees: { employeeCode: string; name?: string }[], month: string) {
  const { start, end } = cutoffRange((await payrollMonthOf(tenantSlug, month)).cutoff);
  const codes = employees.map((e) => e.employeeCode);
  const [absent, lwpLeaves, over] = await Promise.all([
    AttendanceModel.aggregate([
      { $match: { tenantSlug, employeeCode: { $in: codes }, attendanceDate: { $gte: start, $lt: end }, status: "ABSENT" } },
      { $group: { _id: "$employeeCode", n: { $sum: 1 } } }
    ]),
    LeaveApplicationModel.find({ tenantSlug, employeeCode: { $in: codes }, status: "APPROVED", isLWP: true, fromDate: { $lt: end }, toDate: { $gte: start } }).lean(),
    overBalanceLwpMap(tenantSlug, employees, month)
  ]);
  const abs = new Map(absent.map((a: any) => [a._id, a.n as number]));
  const lwp = new Map<string, number>();
  for (const l of lwpLeaves as any[]) lwp.set(l.employeeCode, (lwp.get(l.employeeCode) ?? 0) + n(l.days));
  const out = new Map<string, { absent: number; lwpLeave: number; overBalance: number; auto: number }>();
  for (const c of codes) {
    const a = abs.get(c) ?? 0, l = lwp.get(c) ?? 0, o = over.get(c) ?? 0;
    out.set(c, { absent: a, lwpLeave: l, overBalance: o, auto: a + l + o });
  }
  return out;
}

// PF / ESI / PT with the tenant's ACTIVE Payroll Settings rules (same maths as payroll processing).
export async function activeRuleOf(tenantSlug: string) {
  return (await StatutoryRuleModel.findOne({ tenantSlug, status: "ACTIVE" }).sort({ createdAt: -1 }).lean()) as any;
}
// fullGross = monthly gross before Loss of Pay; ESI eligibility is checked on it.
export function statutoryOf(rule: any, basic: number, grossEarnings: number, month?: string, fullGross?: number, esiGross?: number) {
  if (!rule) return null;
  const pfWage = Number(rule.pfWageCeiling) > 0 ? Math.min(basic, rule.pfWageCeiling) : basic;
  const pfEmployee = rule.pfEnabled ? Math.round((pfWage * rule.pfEmployeeRate) / 100) : 0;
  const pfEmployer = rule.pfEnabled ? Math.round((pfWage * rule.pfEmployerRate) / 100) : 0;
  let professionalTax = 0;
  if (rule.ptEnabled) {
    const slab = (rule.ptSlabs as any[] ?? []).find((s) => grossEarnings >= s.minGross && (s.maxGross === null || s.maxGross === undefined || grossEarnings <= s.maxGross));
    const isFeb = typeof month === "string" && month.slice(5, 7) === "02";
    professionalTax = slab ? (isFeb && slab.februaryAmount !== null && slab.februaryAmount !== undefined ? slab.februaryAmount : slab.amount) : 0;
  }
  let esiEmployee = 0, esiEmployer = 0;
  if (rule.esiEnabled && (fullGross ?? grossEarnings) <= rule.esiWageCeiling) {
    esiEmployee = Math.round(((esiGross ?? grossEarnings) * rule.esiEmployeeRate) / 100);
    esiEmployer = Math.round(((esiGross ?? grossEarnings) * rule.esiEmployerRate) / 100);
  }
  return { pfEmployee, pfEmployer, professionalTax, esiEmployee, esiEmployer };
}
export function applyStatutory(row: any, st: ReturnType<typeof statutoryOf>) {
  if (!st) return false;
  let changed = false;
  for (const k of ["pfEmployee", "pfEmployer", "professionalTax", "esiEmployee", "esiEmployer"] as const) if (row[k] !== st[k]) { row[k] = st[k]; changed = true; }
  return changed;
}

// Dec 2026 -- standard days of a payroll month = ALL calendar days in the cutoff period (HR's rule:
// 26 Nov - 25 Dec = 30 days; Sundays and holidays are paid days, not taken out). One day's pay = Gross / this.
export async function workingDaysFor(tenantSlug: string, month: string, state: string | null | undefined, cutoff?: { from: string; to: string }) {
  const c = cutoff ?? (await payrollMonthOf(tenantSlug, month)).cutoff;
  const { start, end } = cutoffRange(c);
  return Math.max(1, Math.round((end.getTime() - start.getTime()) / 86400000));
}
// (old rule, kept for reference: days in the cutoff period - Sundays - the state's holidays in it)
export async function workingDaysExclSundaysFor(tenantSlug: string, month: string, state: string | null | undefined, cutoff?: { from: string; to: string }) {
  const c = cutoff ?? (await payrollMonthOf(tenantSlug, month)).cutoff;
  const { start, end } = cutoffRange(c);
  let days = 0;
  const sundays = new Set<string>();
  for (let d = new Date(start); d < end; d = new Date(d.getTime() + 86400000)) { days++; if (d.getUTCDay() === 0) sundays.add(d.toISOString().slice(0, 10)); }
  const hol = new Set<string>();
  if (state) {
    const rows = (await HolidayModel.find({ tenantSlug, stateName: state, status: "ACTIVE", otherHolidayDate: { $gte: start, $lt: end } }).lean()) as any[];
    for (const h of rows) { const k = new Date(h.otherHolidayDate).toISOString().slice(0, 10); if (!sundays.has(k)) hol.add(k); }
  }
  return Math.max(1, days - sundays.size - hol.size);
}
