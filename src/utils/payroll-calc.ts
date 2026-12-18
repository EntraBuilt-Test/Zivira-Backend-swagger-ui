// src/utils/payroll-calc.ts
// Dec 2026 -- shared payroll maths for the greytHR-style Payroll tab.
import { AttendanceModel } from "../models/attendance.model.js";
import { LeaveApplicationModel } from "../models/leave-application.model.js";
import { overBalanceLwpMap } from "./leave-entitlement.js";
import { StatutoryRuleModel } from "../models/statutory-rule.model.js";

const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

// Net pay of a payroll row from all its parts (one formula everywhere).
export function payrollNetOf(r: any) {
  return n(r.grossEarnings) - n(r.lwpDeduction) - n(r.loanDeduction) + n(r.arrears) + n(r.incentive) - n(r.estimatedTax)
    - n(r.pfEmployee) - n(r.professionalTax) - n(r.esiEmployee) + n(r.otAmount) + n(r.reimbursement);
}
export function lwpDeductionOf(r: any, days: number) {
  return n(r.workingDays) ? Math.round((n(r.grossEarnings) / n(r.workingDays)) * days) : 0;
}

// Automatic LOP days for many employees: ABSENT attendance + approved Loss of Pay leave + paid leave beyond eligibility.
export async function lopAutoMap(tenantSlug: string, employees: { employeeCode: string; name?: string }[], month: string) {
  const [year, mon] = month.split("-").map((v) => parseInt(v, 10));
  const start = new Date(Date.UTC(year, mon - 1, 1)); const end = new Date(Date.UTC(year, mon, 1));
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
export function statutoryOf(rule: any, basic: number, grossEarnings: number, month?: string) {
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
  if (rule.esiEnabled && grossEarnings <= rule.esiWageCeiling) {
    esiEmployee = Math.round((grossEarnings * rule.esiEmployeeRate) / 100);
    esiEmployer = Math.round((grossEarnings * rule.esiEmployerRate) / 100);
  }
  return { pfEmployee, pfEmployer, professionalTax, esiEmployee, esiEmployer };
}
export function applyStatutory(row: any, st: ReturnType<typeof statutoryOf>) {
  if (!st) return false;
  let changed = false;
  for (const k of ["pfEmployee", "pfEmployer", "professionalTax", "esiEmployee", "esiEmployer"] as const) if (row[k] !== st[k]) { row[k] = st[k]; changed = true; }
  return changed;
}
