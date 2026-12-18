// Dec 2026 -- Leave Entitlement rebuild (sanpharma "Leave Entitlement - Entry" + "Leave Status View").
// Stored in the SAME collection the Field / Manager apps already read (master "leaveEntitlementEntry",
// one row per employee + year, matched by name there) - now also carrying employeeCode, so HR works by code.
// Balance = Eligibility - APPROVED leave taken in that year (CL / PL / SL / LOP), as before.
import { EmployeeModel } from "../models/employee.model.js";
import { LeaveApplicationModel } from "../models/leave-application.model.js";
import { getMasterModel } from "../models/master-record.model.js";
import { getAllDescendants } from "./org-hierarchy.js";

export type Bucket = "cl" | "pl" | "sl" | "lop";
export const BUCKETS: Bucket[] = ["cl", "pl", "sl", "lop"];
type Q = Record<Bucket, number>;
const zero = (): Q => ({ cl: 0, pl: 0, sl: 0, lop: 0 });

export function leaveBucketOf(leaveType: string, isLWP: boolean): Bucket | null {
  if (isLWP) return "lop";
  const t = (leaveType || "").toLowerCase().trim();
  if (t.includes("loss of pay") || t === "lop" || t === "lwp" || t.includes("without pay")) return "lop";
  if (t.includes("casual") || t === "cl") return "cl";
  if (t.includes("sick") || t.includes("medical") || t === "sl") return "sl";
  if (t.includes("earned") || t.includes("privilege") || t === "pl" || t === "el") return "pl";
  return null;
}

const lc = (v: unknown) => String(v ?? "").trim().toLowerCase();
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

// Employees in scope: one person + everyone under them (sanpharma picks a manager and shows the team), or everybody.
export async function leaveScope(tenantSlug: string, root?: string | null) {
  if (root) {
    const me = (await EmployeeModel.findOne({ tenantSlug, employeeCode: { $in: [root, root.toUpperCase()] } }).lean()) as any;
    if (!me) return [];
    const team = (await getAllDescendants(tenantSlug, me.employeeCode)) as any[];
    return [me, ...team].filter((e) => e.status === "ACTIVE");
  }
  return (await EmployeeModel.find({ tenantSlug, status: "ACTIVE" }).sort({ name: 1 }).lean()) as any[];
}

async function eligibilityMap(tenantSlug: string, year: number, emps: any[]) {
  const rows = (await getMasterModel("leaveEntitlementEntry").find({ tenantSlug, year: { $in: [String(year), year] } }).lean()) as any[];
  const byCode = new Map<string, any>(); const byName = new Map<string, any>();
  for (const r of rows) { if (r.employeeCode) byCode.set(String(r.employeeCode).toUpperCase(), r); if (r.fieldForceName) byName.set(lc(r.fieldForceName), r); }
  const out = new Map<string, { q: Q; set: boolean; updatedAt?: Date | null }>();
  for (const e of emps) {
    const r = byCode.get(String(e.employeeCode).toUpperCase()) ?? byName.get(lc(e.name));
    out.set(e.employeeCode, r ? { q: { cl: num(r.cl), pl: num(r.pl), sl: num(r.sl), lop: num(r.lop) }, set: true, updatedAt: r.updatedAt ?? null } : { q: zero(), set: false });
  }
  return out;
}

async function takenMap(tenantSlug: string, codes: string[], from: Date, to: Date) {
  const out = new Map<string, Q>();
  if (!codes.length) return out;
  const leaves = (await LeaveApplicationModel.find({ tenantSlug, employeeCode: { $in: codes }, status: "APPROVED", fromDate: { $gte: from, $lt: to } }).lean()) as any[];
  for (const l of leaves) {
    const b = leaveBucketOf(String(l.leaveType ?? ""), Boolean(l.isLWP)); if (!b) continue;
    const q = out.get(l.employeeCode) ?? zero(); q[b] += num(l.days); out.set(l.employeeCode, q);
  }
  return out;
}

const base = (e: any) => ({
  employeeCode: e.employeeCode, name: e.name, territory: e.territory ?? "", designation: e.designation ?? "", role: e.role ?? "",
  joinDate: e.joinDate ?? null, reportingManager: e.reportingManager ?? null
});
const minus = (a: Q, b: Q): Q => ({ cl: a.cl - b.cl, pl: a.pl - b.pl, sl: a.sl - b.sl, lop: a.lop - b.lop });

// Entry screen: eligibility (editable) + balance for the whole year.
export async function entitlementRows(tenantSlug: string, year: number, root?: string | null) {
  const emps = await leaveScope(tenantSlug, root);
  const elig = await eligibilityMap(tenantSlug, year, emps);
  const taken = await takenMap(tenantSlug, emps.map((e) => e.employeeCode), new Date(Date.UTC(year, 0, 1)), new Date(Date.UTC(year + 1, 0, 1)));
  return emps.map((e) => {
    const el = elig.get(e.employeeCode)!; const tk = taken.get(e.employeeCode) ?? zero();
    return { ...base(e), eligibility: el.q, eligibilitySet: el.set, taken: tk, balance: minus(el.q, tk), updatedAt: el.updatedAt ?? null };
  });
}

// Status View: eligibility, leave taken in From..To month, balance after To month.
export async function leaveStatusRows(tenantSlug: string, year: number, fromMonth: number, toMonth: number, root?: string | null) {
  const emps = await leaveScope(tenantSlug, root);
  const codes = emps.map((e) => e.employeeCode);
  const elig = await eligibilityMap(tenantSlug, year, emps);
  const inPeriod = await takenMap(tenantSlug, codes, new Date(Date.UTC(year, fromMonth - 1, 1)), new Date(Date.UTC(year, toMonth, 1)));
  const upTo = await takenMap(tenantSlug, codes, new Date(Date.UTC(year, 0, 1)), new Date(Date.UTC(year, toMonth, 1)));
  return emps.map((e) => {
    const el = elig.get(e.employeeCode)!;
    return { ...base(e), eligibility: el.q, eligibilitySet: el.set, taken: inPeriod.get(e.employeeCode) ?? zero(), balance: minus(el.q, upTo.get(e.employeeCode) ?? zero()) };
  });
}

// Save eligibility (screen or Excel). Writes the same leaveEntitlementEntry row the apps read (name + code + year).
export async function saveEntitlements(tenantSlug: string, year: number, rows: { employeeCode: string; cl?: number; pl?: number; sl?: number; lop?: number }[], by: string) {
  const M = getMasterModel("leaveEntitlementEntry");
  const codes = rows.map((r) => String(r.employeeCode).trim().toUpperCase());
  const emps = (await EmployeeModel.find({ tenantSlug, employeeCode: { $in: codes } }).lean()) as any[];
  const byCode = new Map(emps.map((e) => [String(e.employeeCode).toUpperCase(), e]));
  let saved = 0; const errors: { employeeCode: string; reason: string }[] = [];
  for (const r of rows) {
    const e = byCode.get(String(r.employeeCode).trim().toUpperCase());
    if (!e) { errors.push({ employeeCode: r.employeeCode, reason: "employee not found" }); continue; }
    const vals: any = {};
    for (const b of BUCKETS) { const v = (r as any)[b]; if (v === undefined || v === null || v === "") continue; const n = Number(v); if (!Number.isFinite(n) || n < 0) { errors.push({ employeeCode: r.employeeCode, reason: `${b.toUpperCase()} must be 0 or more` }); continue; } vals[b] = n; }
    const set = {
      tenantSlug, year: String(year), employeeCode: e.employeeCode, fieldForceName: e.name, hq: e.territory ?? "", designation: e.designation ?? "",
      dateOfJoining: e.joinDate ? new Date(e.joinDate).toISOString().slice(0, 10) : "", ...vals, updatedBy: by
    };
    const existing = (await M.findOne({ tenantSlug, year: { $in: [String(year), year] }, $or: [{ employeeCode: e.employeeCode }, { fieldForceName: e.name }] }).select("_id").lean()) as any;
    if (existing) await M.updateOne({ _id: existing._id }, { $set: set });
    else await M.create({ ...{ cl: 0, pl: 0, sl: 0, lop: 0 }, ...set });
    saved++;
  }
  return { saved, errors };
}

// Dec 2026 -- one employee's own CL / PL / SL / LOP for the year (ESS "Apply for Leave" page).
// pending = leave still waiting for the reporting manager (not yet taken off the balance).
export async function myLeaveSummary(tenantSlug: string, employeeCode: string, year: number) {
  const me = (await EmployeeModel.findOne({ tenantSlug, employeeCode }).lean()) as any;
  if (!me) return null;
  const elig = (await eligibilityMap(tenantSlug, year, [me])).get(me.employeeCode)!;
  const from = new Date(Date.UTC(year, 0, 1)); const to = new Date(Date.UTC(year + 1, 0, 1));
  const taken = (await takenMap(tenantSlug, [me.employeeCode], from, to)).get(me.employeeCode) ?? zero();
  const pending = zero();
  const waiting = (await LeaveApplicationModel.find({ tenantSlug, employeeCode: me.employeeCode, status: "PENDING", fromDate: { $gte: from, $lt: to } }).lean()) as any[];
  for (const l of waiting) { const b = leaveBucketOf(String(l.leaveType ?? ""), Boolean(l.isLWP)); if (b) pending[b] += num(l.days); }
  return { year, eligibility: elig.q, eligibilitySet: elig.set, taken, pending, balance: minus(elig.q, taken) };
}

// Dec 2026 -- payroll: paid leave (CL / PL / SL) taken MORE than the employee's eligibility
// for the year is unpaid. Returns the extra days that fall in this payroll month (YYYY-MM).
// Only when HR has set the eligibility for that year (no row = rules not entered yet = 0, nothing cut).
// Comp-Off leave and leave already marked Loss of Pay are not counted here.
export async function overBalanceLwpDays(tenantSlug: string, employee: { employeeCode: string; name?: string }, month: string) {
  const [year, mon] = month.split("-").map((v) => parseInt(v, 10));
  const el = (await eligibilityMap(tenantSlug, year, [employee])).get(employee.employeeCode);
  if (!el || !el.set) return 0;
  const yearStart = new Date(Date.UTC(year, 0, 1)); const monStart = new Date(Date.UTC(year, mon - 1, 1)); const monEnd = new Date(Date.UTC(year, mon, 1));
  const leaves = (await LeaveApplicationModel.find({
    tenantSlug, employeeCode: employee.employeeCode, status: "APPROVED", isLWP: { $ne: true }, compOffId: null,
    fromDate: { $gte: yearStart, $lt: monEnd }
  }).lean()) as any[];
  const before = zero(); const through = zero();
  for (const l of leaves) {
    const b = leaveBucketOf(String(l.leaveType ?? ""), false); if (!b || b === "lop") continue;
    through[b] += num(l.days); if (new Date(l.fromDate) < monStart) before[b] += num(l.days);
  }
  let extra = 0;
  for (const b of ["cl", "pl", "sl"] as const) extra += Math.max(0, through[b] - el.q[b]) - Math.max(0, before[b] - el.q[b]);
  return Math.max(0, extra);
}

// Same as overBalanceLwpDays, for many employees at once (Employee LOP Days page).
export async function overBalanceLwpMap(tenantSlug: string, employees: { employeeCode: string; name?: string }[], month: string) {
  const out = new Map<string, number>();
  if (!employees.length) return out;
  const [year, mon] = month.split("-").map((v) => parseInt(v, 10));
  const elig = await eligibilityMap(tenantSlug, year, employees);
  const codes = employees.filter((e) => elig.get(e.employeeCode)?.set).map((e) => e.employeeCode);
  if (!codes.length) return out;
  const yearStart = new Date(Date.UTC(year, 0, 1)); const monStart = new Date(Date.UTC(year, mon - 1, 1)); const monEnd = new Date(Date.UTC(year, mon, 1));
  const leaves = (await LeaveApplicationModel.find({
    tenantSlug, employeeCode: { $in: codes }, status: "APPROVED", isLWP: { $ne: true }, compOffId: null,
    fromDate: { $gte: yearStart, $lt: monEnd }
  }).lean()) as any[];
  const before = new Map<string, Q>(); const through = new Map<string, Q>();
  for (const l of leaves) {
    const b = leaveBucketOf(String(l.leaveType ?? ""), false); if (!b || b === "lop") continue;
    const t = through.get(l.employeeCode) ?? zero(); t[b] += num(l.days); through.set(l.employeeCode, t);
    if (new Date(l.fromDate) < monStart) { const bf = before.get(l.employeeCode) ?? zero(); bf[b] += num(l.days); before.set(l.employeeCode, bf); }
  }
  for (const c of codes) {
    const el = elig.get(c)!.q; const t = through.get(c) ?? zero(); const bf = before.get(c) ?? zero();
    let extra = 0;
    for (const b of ["cl", "pl", "sl"] as const) extra += Math.max(0, t[b] - el[b]) - Math.max(0, bf[b] - el[b]);
    if (extra > 0) out.set(c, extra);
  }
  return out;
}
