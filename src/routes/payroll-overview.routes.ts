// src/routes/payroll-overview.routes.ts
// Dec 2026 -- greytHR-style Payroll tab (HR portal): Payroll Overview + month switches + Stop Salary.
// Mounted under /company/payroll (company admin only, same as the rest of /company).
import { EmployeeProfileModel } from "../models/employee-profile.model.js";
import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../http/async-handler.js";
import { HttpError } from "../http/errors.js";
import { EmployeeModel } from "../models/employee.model.js";
import { PayrollRunModel } from "../models/payroll-run.model.js";
import { PayrollStatusModel } from "../models/payroll-status.model.js";
import { OnboardingModel } from "../models/onboarding.model.js";
import { PayrollMonthModel, payrollMonthOf, cutoffRange } from "../models/payroll-month.model.js";
import { adminActor } from "../utils/approval-trail.js";
import { LoanModel } from "../models/loan.model.js";
import { ArrearModel } from "../models/arrear.model.js";
import { SalaryStructureModel } from "../models/salary-structure.model.js";
import { ReimbursementModel } from "../models/reimbursement.model.js";
import { lopAutoMap, payrollNetOf, lwpDeductionOf, activeRuleOf, statutoryOf, applyStatutory, earnedOf } from "../utils/payroll-calc.js";
import { serializeDocument } from "../utils/serialize.js";
import { FinalSettlementModel } from "../models/final-settlement.model.js";
import { AttendanceModel } from "../models/attendance.model.js";
import { HolidayModel } from "../models/holiday.model.js";
import { LeaveApplicationModel } from "../models/leave-application.model.js";
import { audit } from "../utils/audit.js";
import { EmployeeCtcModel } from "../models/employee-ctc.model.js";
import { SalaryRevisionModel } from "../models/salary-revision.model.js";
import { saveEmployeeCtcFromForm } from "../utils/upload-tools.js";

export const payrollOverviewRouter = Router();

const MONTH = /^\d{4}-\d{2}$/;
const ym = (y: number, m: number) => `${y}-${String(m).padStart(2, "0")}`;
function shift(month: string, by: number) {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + by, 1));
  return ym(d.getUTCFullYear(), d.getUTCMonth() + 1);
}
const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const grossOf = (r: any) => n(r.grossEarnings) + n(r.arrears) + n(r.incentive) + n(r.otAmount);

payrollOverviewRouter.get(
  "/overview",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const now = new Date();
    const month = typeof req.query.month === "string" && MONTH.test(req.query.month) ? req.query.month : ym(now.getFullYear(), now.getMonth() + 1);
    const [y, m] = month.split("-").map(Number);
    const monStart = new Date(Date.UTC(y, m - 1, 1)); const monEnd = new Date(Date.UTC(y, m, 1));
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();

    // financial year strip Apr..Mar
    const fyStart = m >= 4 ? y : y - 1;
    const fyMonths = Array.from({ length: 12 }, (_, i) => ym(fyStart + (i >= 9 ? 1 : 0), ((3 + i) % 12) + 1));
    const [agg, monthDocs] = await Promise.all([
      PayrollRunModel.aggregate([
        { $match: { tenantSlug, month: { $in: fyMonths } } },
        { $group: { _id: "$month", rows: { $sum: 1 }, locked: { $sum: { $cond: [{ $eq: ["$status", "LOCKED"] }, 1, 0] } } } }
      ]),
      PayrollMonthModel.find({ tenantSlug, month: { $in: fyMonths } }).lean()
    ]);
    const aggBy = new Map(agg.map((a: any) => [a._id, a]));
    const docBy = new Map((monthDocs as any[]).map((d) => [d.month, d]));
    const strip = fyMonths.map((mm) => {
      const a: any = aggBy.get(mm); const d: any = docBy.get(mm);
      return { month: mm, rows: a?.rows ?? 0, locked: Boolean(d?.payrollLocked) || (a?.rows > 0 && a.rows === a.locked) };
    });

    const settings = await payrollMonthOf(tenantSlug, month);
    const cutDays = Math.round((cutoffRange(settings.cutoff).end.getTime() - cutoffRange(settings.cutoff).start.getTime()) / 86400000);
    const [runs, prevCount, emps, holds] = await Promise.all([
      PayrollRunModel.find({ tenantSlug, month }).lean(),
      PayrollRunModel.countDocuments({ tenantSlug, month: shift(month, -1) }),
      EmployeeModel.find({ tenantSlug }, { employeeCode: 1, name: 1, designation: 1, territory: 1, state: 1, status: 1, joinDate: 1, leftDate: 1, deactivatedAt: 1, codePending: 1 }).lean(),
      PayrollStatusModel.find({ tenantSlug, month, status: { $in: ["HOLD", "EXPLANATION_SUBMITTED"] } }).lean()
    ]);
    const byCode = new Map((emps as any[]).map((e) => [e.employeeCode, e]));
    const who = (code: string) => { const e: any = byCode.get(code); return { employeeCode: code, name: e?.name ?? code, designation: e?.designation ?? "", territory: e?.territory ?? "" }; };

    const gross = runs.reduce((s, r) => s + grossOf(r), 0);
    const net = runs.reduce((s, r) => s + n(r.netPay), 0);
    const active = (emps as any[]).filter((e) => e.status === "ACTIVE" && !e.codePending);
    const inMonth = (d: unknown) => { if (!d) return false; const t = new Date(d as any); return t >= monStart && t < monEnd; };
    const additions = active.filter((e) => inMonth(e.joinDate)).map((e) => who(e.employeeCode));
    const separations = (emps as any[]).filter((e) => e.status !== "ACTIVE" && inMonth(e.leftDate ?? e.deactivatedAt)).map((e) => who(e.employeeCode));

    // bank transfer vs cash = has a bank account in onboarding or not
    const codes = runs.map((r) => r.employeeCode);
    const ob = codes.length ? ((await OnboardingModel.find({ tenantSlug, employeeCode: { $in: codes } }, { employeeCode: 1, bank: 1 }).lean()) as any[]) : [];
    // bank from the Employee Profile (Pay & Benefits) first, else from onboarding
    const pb = codes.length ? ((await EmployeeProfileModel.find({ tenantSlug, employeeCode: { $in: codes } }, { employeeCode: 1, bank: 1 }).lean()) as any[]) : [];
    const hasBank = new Set([...ob, ...pb].filter((o) => String(o.bank?.accountNumber ?? "").trim()).map((o) => o.employeeCode));
    const unpaid = runs.filter((r: any) => !r.paidAt);

    const settledFfs = (await FinalSettlementModel.find({ tenantSlug, status: "SETTLED", settlementMonth: month }).lean()) as any[];
    const noPtState = [...new Set(active.filter((e) => !String(e.state ?? "").trim()).map((e) => String(e.territory || "—")))].sort();

    res.json({
      data: {
        month, daysInMonth, strip, settings,
        status: !runs.length ? "NOT_PROCESSED" : runs.every((r) => r.status === "LOCKED") ? "LOCKED" : runs.every((r) => r.status !== "DRAFT") ? "APPROVED" : "IN_PROGRESS",
        rows: runs.length,
        approved: runs.filter((r) => r.status !== "DRAFT").length,
        payout: { netPay: net, grossPay: gross, deductions: gross - net, workDays: cutDays },
        employees: {
          total: runs.length || active.length, previous: prevCount, activeEmployees: active.length,
          additions, separations, exclusions: settings.stopSalary.map((s) => ({ ...who(s.employeeCode), reason: s.reason ?? "" })), settlements: settledFfs.map((f) => ({ ...who(f.employeeCode), netPay: n(f.netPayable), reason: "FFS settled" }))
        },
        negativeSalary: runs.filter((r) => n(r.netPay) < 0).map((r) => ({ ...who(r.employeeCode), netPay: n(r.netPay) })),
        holdPayout: (holds as any[]).map((h) => ({ ...who(h.employeeCode), reason: h.holdReason ?? "" })),
        payoutPending: { bank: unpaid.filter((r) => hasBank.has(r.employeeCode)).length, cash: unpaid.filter((r) => !hasBank.has(r.employeeCode)).length },
        locationsWithoutPtState: noPtState
      }
    });
  })
);

// Month switches: Payroll Inputs lock, Employee View release/hold, Payroll lock.
payrollOverviewRouter.put(
  "/month/:month",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const month = String(req.params.month);
    if (!MONTH.test(month)) throw new HttpError(400, "Month must be YYYY-MM");
    const body = z.object({
      inputsLocked: z.boolean().optional(), employeeViewHeld: z.boolean().optional(), payrollLocked: z.boolean().optional(),
      // cutoff dates; null = back to 1st - last day of the month
      cutoffFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(), cutoffTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional()
    }).parse(req.body);
    const actor = await adminActor(req);
    if (body.cutoffFrom !== undefined || body.cutoffTo !== undefined) {
      const cur = await payrollMonthOf(tenantSlug, month);
      if (cur.payrollLocked || cur.inputsLocked) throw new HttpError(400, "Unlock the payroll / payroll inputs before changing the cutoff dates");
      if (body.cutoffFrom && body.cutoffTo) {
        const f = new Date(`${body.cutoffFrom}T00:00:00Z`), t = new Date(`${body.cutoffTo}T00:00:00Z`);
        const span = (t.getTime() - f.getTime()) / 86400000 + 1;
        if (span < 1) throw new HttpError(400, "The 'to' date must be on or after the 'from' date");
        if (span > 45) throw new HttpError(400, "The cutoff period can be at most 45 days");
        const [y, m] = month.split("-").map(Number);
        const mid = new Date(Date.UTC(y, m - 1, 15));
        if (f > mid || t < mid) throw new HttpError(400, `The cutoff period must include the 15th of ${month}`);
      } else if ((body.cutoffFrom === null) !== (body.cutoffTo === null)) {
        throw new HttpError(400, "Give both cutoff dates, or reset both");
      }
    }
    if (body.payrollLocked === true) {
      const rows = await PayrollRunModel.countDocuments({ tenantSlug, month });
      if (!rows) throw new HttpError(400, "Process the payroll for this month before locking it");
      await PayrollRunModel.updateMany({ tenantSlug, month, status: "DRAFT" }, { $set: { status: "HR_APPROVED", approvedBy: req.auth!.sub ?? null, approvedAt: new Date() } });
      await PayrollRunModel.updateMany({ tenantSlug, month, status: "HR_APPROVED" }, { $set: { status: "LOCKED" } });
      // Dec 2026 -- loans fully repaid by now are closed when the month is locked.
      await LoanModel.updateMany({ tenantSlug, status: "ACTIVE", remainingBalance: { $lte: 0 } }, { $set: { status: "CLOSED" } });
    } else if (body.payrollLocked === false) {
      await PayrollRunModel.updateMany({ tenantSlug, month, status: "LOCKED" }, { $set: { status: "HR_APPROVED" } });
    }
    const doc = await PayrollMonthModel.findOneAndUpdate({ tenantSlug, month }, { $set: { ...body, updatedBy: actor.name } }, { upsert: true, new: true }).lean();
    await audit("PAYROLL_MONTH_UPDATED", "PayrollMonth", undefined, { tenantSlug, month, ...body, by: actor.name });
    res.json({ data: doc });
  })
);

// Stop Salary Processing (Exclusion) for one month.
payrollOverviewRouter.post(
  "/month/:month/stop-salary",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const month = String(req.params.month);
    if (!MONTH.test(month)) throw new HttpError(400, "Month must be YYYY-MM");
    const { employeeCode, reason } = z.object({ employeeCode: z.string().min(1), reason: z.string().optional() }).parse(req.body);
    const emp = (await EmployeeModel.findOne({ tenantSlug, employeeCode: { $in: [employeeCode, employeeCode.toUpperCase()] } }).lean()) as any;
    if (!emp) throw new HttpError(404, "Employee not found");
    const row = await PayrollRunModel.findOne({ tenantSlug, month, employeeCode: emp.employeeCode }).lean();
    if (row && row.status !== "DRAFT") throw new HttpError(400, "This employee's payroll for the month is already approved / locked");
    if (row) await PayrollRunModel.deleteOne({ _id: row._id }); // a DRAFT row is re-made if the stop is removed
    const actor = await adminActor(req);
    await PayrollMonthModel.updateOne({ tenantSlug, month }, { $setOnInsert: { tenantSlug, month } }, { upsert: true });
    await PayrollMonthModel.updateOne({ tenantSlug, month }, { $pull: { stopSalary: { employeeCode: emp.employeeCode } } });
    await PayrollMonthModel.updateOne({ tenantSlug, month }, { $push: { stopSalary: { employeeCode: emp.employeeCode, reason: reason ?? "", by: actor.name, at: new Date() } } });
    await audit("PAYROLL_STOP_SALARY", "PayrollMonth", undefined, { tenantSlug, month, employeeCode: emp.employeeCode, by: actor.name });
    res.json({ data: await payrollMonthOf(tenantSlug, month) });
  })
);
payrollOverviewRouter.delete(
  "/month/:month/stop-salary/:code",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const month = String(req.params.month);
    await PayrollMonthModel.updateOne({ tenantSlug, month }, { $pull: { stopSalary: { employeeCode: String(req.params.code) } } });
    await audit("PAYROLL_STOP_SALARY_REMOVED", "PayrollMonth", undefined, { tenantSlug, month, employeeCode: req.params.code });
    res.json({ data: await payrollMonthOf(tenantSlug, month) });
  })
);

// ═════════ Dec 2026 -- Payroll Inputs / Verify / Payout pages ═════════
async function people(tenantSlug: string, onlyActive = false) {
  const rows = (await EmployeeModel.find({ tenantSlug, ...(onlyActive ? { status: "ACTIVE" } : {}) }, { employeeCode: 1, name: 1, designation: 1, territory: 1, state: 1, status: 1, joinDate: 1, codePending: 1 }).lean()) as any[];
  return rows;
}
const monthOk = (m: unknown) => typeof m === "string" && MONTH.test(m);
function needMonth(m: unknown) { if (!monthOk(m)) throw new HttpError(400, "month must be YYYY-MM"); return m as string; }
const who2 = (e: any, code: string) => ({ employeeCode: code, name: e?.name ?? code, designation: e?.designation ?? "", territory: e?.territory ?? "" });

// ---- Employee LOP Days ----
payrollOverviewRouter.get(
  "/lop-days",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const month = needMonth(req.query.month);
    const pm = await payrollMonthOf(tenantSlug, month);
    const stopped = new Set(pm.stopSalary.map((s) => s.employeeCode));
    const emps = (await people(tenantSlug, true)).filter((e) => !e.codePending);
    const runs = (await PayrollRunModel.find({ tenantSlug, month }, { employeeCode: 1, lwpDays: 1, lwpDeduction: 1, status: 1, workingDays: 1 }).lean()) as any[];
    const runBy = new Map(runs.map((r) => [r.employeeCode, r]));
    const auto = await lopAutoMap(tenantSlug, emps, month);
    const ov = new Map(pm.lopOverrides.map((o) => [o.employeeCode, o]));
    const rows = emps.sort((a, b) => String(a.name).localeCompare(String(b.name))).map((e) => {
      const a = auto.get(e.employeeCode)!; const o: any = ov.get(e.employeeCode); const r: any = runBy.get(e.employeeCode);
      return {
        ...who2(e, e.employeeCode), ...a,
        override: o ? { days: Number(o.days) || 0, reason: o.reason ?? "", by: o.by ?? "" } : null,
        final: o ? Number(o.days) || 0 : a.auto,
        stopped: stopped.has(e.employeeCode),
        run: r ? { lwpDays: r.lwpDays ?? 0, lwpDeduction: r.lwpDeduction ?? 0, status: r.status, workingDays: r.workingDays } : null
      };
    });
    res.json({ data: { month, locked: pm.payrollLocked || pm.inputsLocked, rows } });
  })
);
payrollOverviewRouter.put(
  "/lop-days/:month",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const month = needMonth(req.params.month);
    const body = z.object({ employeeCode: z.string().min(1), days: z.number().min(0).max(31).nullable(), reason: z.string().optional() }).parse(req.body);
    const pm = await payrollMonthOf(tenantSlug, month);
    if (pm.payrollLocked || pm.inputsLocked) throw new HttpError(400, "Payroll for this month is locked");
    const row = await PayrollRunModel.findOne({ tenantSlug, month, employeeCode: body.employeeCode });
    if (row && row.status !== "DRAFT") throw new HttpError(400, "This employee's payroll for the month is already approved / locked");
    const actor = await adminActor(req);
    await PayrollMonthModel.updateOne({ tenantSlug, month }, { $setOnInsert: { tenantSlug, month } }, { upsert: true });
    await PayrollMonthModel.updateOne({ tenantSlug, month }, { $pull: { lopOverrides: { employeeCode: body.employeeCode } } });
    if (body.days !== null) await PayrollMonthModel.updateOne({ tenantSlug, month }, { $push: { lopOverrides: { employeeCode: body.employeeCode, days: body.days, reason: body.reason ?? "", by: actor.name, at: new Date() } } });
    // update the draft row straight away
    if (row) {
      const emp = (await EmployeeModel.findOne({ tenantSlug, employeeCode: body.employeeCode }).lean()) as any;
      const days = body.days !== null ? body.days : (await lopAutoMap(tenantSlug, [emp ?? { employeeCode: body.employeeCode }], month)).get(body.employeeCode)?.auto ?? 0;
      row.lwpDays = days; row.lwpDeduction = lwpDeductionOf(row, days);
      { const e = earnedOf(row as any); applyStatutory(row, statutoryOf(await activeRuleOf(tenantSlug), e.basic, e.gross, month, row.grossEarnings, e.esiGross)); }
      row.netPay = payrollNetOf(row);
      await row.save();
    }
    await audit("PAYROLL_LOP_DAYS_SET", "PayrollMonth", undefined, { tenantSlug, month, employeeCode: body.employeeCode, days: body.days, by: actor.name });
    res.json({ data: { ok: true } });
  })
);

// ---- Loans (list with names / close / change EMI) ----
payrollOverviewRouter.get(
  "/loans",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const [loans, emps] = await Promise.all([LoanModel.find({ tenantSlug }).sort({ createdAt: -1 }).lean(), people(tenantSlug)]);
    const by = new Map(emps.map((e) => [e.employeeCode, e]));
    const paid = await PayrollRunModel.aggregate([{ $match: { tenantSlug, loanId: { $in: loans.map((l) => l._id) } } }, { $group: { _id: "$loanId", n: { $sum: 1 }, amt: { $sum: "$loanDeduction" } } }]);
    const paidBy = new Map(paid.map((p: any) => [String(p._id), p]));
    res.json({ data: loans.map((l: any) => ({ ...serializeDocument(l), ...who2(by.get(l.employeeCode), l.employeeCode), emisPaid: (paidBy.get(String(l._id)) as any)?.n ?? 0, amountPaid: (paidBy.get(String(l._id)) as any)?.amt ?? 0 })) });
  })
);
payrollOverviewRouter.patch(
  "/loans/:id",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const body = z.object({ emiAmount: z.number().positive().optional(), status: z.enum(["ACTIVE", "CLOSED"]).optional(), reason: z.string().optional() }).parse(req.body);
    const loan = await LoanModel.findOne({ _id: req.params.id, tenantSlug });
    if (!loan) throw new HttpError(404, "Loan not found");
    if (body.emiAmount !== undefined) loan.emiAmount = body.emiAmount;
    if (body.reason !== undefined) loan.reason = body.reason;
    if (body.status) loan.status = body.status;
    await loan.save();
    await audit("LOAN_UPDATED", "Loan", String(loan._id), { tenantSlug, ...body });
    res.json({ data: serializeDocument(loan) });
  })
);

// PF / ESI / PT of a draft row again (after its arrears change)
async function restatOf(tenantSlug: string, row: any) {
  const e = earnedOf(row as any);
  applyStatutory(row, statutoryOf(await activeRuleOf(tenantSlug), e.basic, e.gross, row.month, row.grossEarnings, e.esiGross));
}

// ---- Salary Revision (greytHR style, Dec 2026) ----
// GET /salary-revisions/:code   -> revisions (newest first) + the salary now in force
// POST /salary-revisions/:code  {id?, effectiveFrom YYYY-MM-DD, payoutMonth YYYY-MM, revised {basic..}, remarks, notes}
// DELETE /salary-revisions/:code/:id (latest only)
// Arrears: for every month from the effective month up to the month before the payout month: (new gross - old gross) x
// paid days / days. Old gross = that month's approved / locked payroll here, or the previous salary for months paid before
// payroll ran in this system. First month (and the joining month) pro-rated by days. Draft months are skipped (they get the
// new salary when processed again). Paid as one arrear in the payout month.
const REV_KEYS = ["basic", "hra", "edu", "medical", "uniform", "bonus", "lta", "supplementary", "grossMonthly", "grossAnnual", "pf", "bonusAnnual", "gratuityAnnual", "ltaAnnual", "totalCtc"] as const;
const REV_COLS: Record<string, string> = { basic: "Basic", hra: "HRA", edu: "Edu", medical: "Medical", uniform: "Uniform", bonus: "Bonus", lta: "LTA", supplementary: "Supplementary Allowance", grossMonthly: "Gross Monthly", grossAnnual: "Gross Annual", pf: "PF", bonusAnnual: "Bonus Calculation", gratuityAnnual: "Gratuity Calculation", ltaAnnual: "LTA Annual", totalCtc: "Total CTC" };
const MONTHLY_KEYS = ["basic", "hra", "edu", "medical", "uniform", "bonus", "lta", "supplementary"] as const;
// monthly gross is always the sum of the monthly parts (a stored total can be missing or stale)
const partsOf = (c: any) => {
  const o = Object.fromEntries(REV_KEYS.map((k) => [k, n(c?.[k])])) as Record<string, number>;
  const sum = MONTHLY_KEYS.reduce((t, k) => t + o[k], 0);
  if (sum > 0) { o.grossMonthly = Math.round(sum * 100) / 100; if (!o.grossAnnual) o.grossAnnual = o.grossMonthly * 12; }
  return o;
};
const ddmmyyyy = (d: Date | null | undefined) => (d ? `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${d.getUTCFullYear()}` : "");
const monthOfDate = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
async function revisionArrears(tenantSlug: string, code: string, effectiveFrom: Date, payoutMonth: string, revisedGross: number, previousGross: number, skipped: string[] = [], revisedBasic = 0, previousBasic = 0) {
  const out: { month: string; amount: number; basic?: number }[] = [];
  const first = monthOfDate(effectiveFrom);
  if (first >= payoutMonth) { skipped.push("the effective month is the payout month or later - no earlier months"); return out; }
  const months: string[] = []; for (let m = first; m < payoutMonth && months.length < 24; m = shift(m, 1)) months.push(m);
  const [runs, emp] = await Promise.all([
    PayrollRunModel.find({ tenantSlug, employeeCode: code, month: { $in: months } }).lean() as Promise<any[]>,
    EmployeeModel.findOne({ tenantSlug, employeeCode: code }, { joinDate: 1 }).lean() as Promise<any>
  ]);
  const byMonth = new Map(runs.map((r) => [r.month, r]));
  const join = emp?.joinDate ? new Date(emp.joinDate) : null;
  for (const m of months) {
    const r = byMonth.get(m);
    // a draft month gets the new salary itself when payroll is processed again - no arrear for it
    if (r && r.status === "DRAFT") { skipped.push(`${m}: payroll is a draft here (processing it again gives the new salary)`); continue; }
    const [yy, mm] = m.split("-").map(Number);
    const dim = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
    if (join && join > new Date(Date.UTC(yy, mm - 1, dim))) { skipped.push(`${m}: before the joining date`); continue; }   // not joined yet
    let ratio: number; let oldGross: number; let oldBasic: number;
    if (r) { const wd = n(r.workingDays) || 1; ratio = Math.max(0, (wd - n(r.lwpDays)) / wd); oldGross = n(r.grossEarnings); oldBasic = n(r.basic); }
    else { ratio = 1; oldGross = previousGross; oldBasic = previousBasic; }   // month paid before payroll ran here: paid at the previous salary
    if (m === first && effectiveFrom.getUTCDate() > 1) ratio *= (dim - effectiveFrom.getUTCDate() + 1) / dim;
    if (join && join.getUTCFullYear() === yy && join.getUTCMonth() === mm - 1 && join.getUTCDate() > 1 && !(m === first && effectiveFrom > join)) ratio *= (dim - join.getUTCDate() + 1) / dim;
    const amount = Math.round((revisedGross - oldGross) * ratio);
    if (amount) out.push({ month: m, amount, basic: Math.round((revisedBasic - oldBasic) * ratio) });
  }
  return out;
}
payrollOverviewRouter.get(
  "/salary-revisions/:code",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const code = String(req.params.code).trim();
    const [revs, ctcs, emp] = await Promise.all([
      SalaryRevisionModel.find({ tenantSlug, employeeCode: code }).sort({ effectiveFrom: -1, createdAt: -1 }).lean(),
      EmployeeCtcModel.find({ tenantSlug, employeeCode: { $in: [code, code.toUpperCase()] } }).lean(),
      EmployeeModel.findOne({ tenantSlug, employeeCode: code }, { name: 1, designation: 1, territory: 1, joinDate: 1 }).lean()
    ]);
    const arrearIds = (revs as any[]).map((r) => r.arrearId).filter(Boolean);
    const arrs = arrearIds.length ? ((await ArrearModel.find({ _id: { $in: arrearIds } }).lean()) as any[]) : [];
    const cur = (ctcs as any[]).find((c) => c.version === "CURRENT"), rev = (ctcs as any[]).find((c) => c.version === "REVISION");
    const list = (revs as any[]).map((r, i) => {
      const a = arrs.find((x) => String(x._id) === String(r.arrearId));
      return { id: String(r._id), createdAt: r.createdAt, updatedAt: r.updatedAt, updatedBy: r.updatedBy, effectiveFrom: r.effectiveFrom, payoutMonth: r.payoutMonth, previous: r.previous, revised: r.revised, remarks: r.remarks, notes: r.notes, arrearAmount: n(r.arrearAmount), arrearMonths: r.arrearMonths ?? [], arrearStatus: a?.status ?? null, latest: i === 0 };
    });
    // a revision loaded by Excel (no history row yet) is shown too, so it can be edited here
    if (!list.length && rev) list.push({ id: "upload", createdAt: rev.updatedAt, updatedAt: rev.updatedAt, updatedBy: "Excel upload", effectiveFrom: rev.effectiveFrom, payoutMonth: rev.effectiveFrom ? monthOfDate(new Date(rev.effectiveFrom)) : "", previous: partsOf(cur), revised: partsOf(rev), remarks: "", notes: "", arrearAmount: 0, arrearMonths: [], arrearStatus: null, latest: true });
    const inForce = rev && rev.effectiveFrom && new Date(rev.effectiveFrom) <= new Date() ? rev : cur;
    res.json({ data: { employee: emp ? { name: (emp as any).name, designation: (emp as any).designation, territory: (emp as any).territory, joinDate: (emp as any).joinDate } : null, current: inForce ? { ...partsOf(inForce), effectiveFrom: inForce.effectiveFrom ?? null } : null, revisions: list } });
  })
);
payrollOverviewRouter.post(
  "/salary-revisions/:code",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const code = String(req.params.code).trim();
    const body = z.object({
      id: z.string().optional(), effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), payoutMonth: z.string().regex(MONTH),
      revised: z.record(z.number()), remarks: z.string().optional(), notes: z.string().optional()
    }).parse(req.body);
    const eff = new Date(`${body.effectiveFrom}T00:00:00Z`);
    if (body.payoutMonth < monthOfDate(eff)) throw new HttpError(400, "Payout month cannot be before the effective month");
    const revised = partsOf(body.revised);
    if (!revised.grossMonthly) throw new HttpError(400, "Enter the revised salary");
    { const pr = (await PayrollRunModel.findOne({ tenantSlug, month: body.payoutMonth, employeeCode: code }).lean()) as any;
      if (pr && pr.status !== "DRAFT") throw new HttpError(400, `Payroll of ${body.payoutMonth} is already approved / locked - choose a later payout month`); }
    const actor = await adminActor(req);
    const ctcs = (await EmployeeCtcModel.find({ tenantSlug, employeeCode: { $in: [code, code.toUpperCase()] } }).lean()) as any[];
    const cur = ctcs.find((c) => c.version === "CURRENT"), rev = ctcs.find((c) => c.version === "REVISION");
    let doc: any = body.id && body.id !== "upload" ? await SalaryRevisionModel.findOne({ _id: body.id, tenantSlug, employeeCode: code }) : null;
    if (body.id && body.id !== "upload" && !doc) throw new HttpError(404, "Revision not found");
    if (doc) {
      const latest = (await SalaryRevisionModel.findOne({ tenantSlug, employeeCode: code }).sort({ effectiveFrom: -1, createdAt: -1 }).lean()) as any;
      if (String(latest?._id) !== String(doc._id)) throw new HttpError(400, "Only the latest revision can be changed");
    }
    // previous salary = the one in force just before this revision
    let previous: Record<string, number>; let previousFrom: Date | null;
    if (doc) { previous = partsOf(doc.previous); previousFrom = cur?.effectiveFrom ? new Date(cur.effectiveFrom) : null; }
    else if (body.id === "upload") { previous = partsOf(cur); previousFrom = cur?.effectiveFrom ? new Date(cur.effectiveFrom) : null; }
    else if (rev && rev.effectiveFrom && new Date(rev.effectiveFrom) < eff) { previous = partsOf(rev); previousFrom = new Date(rev.effectiveFrom); }
    else { previous = partsOf(cur); previousFrom = cur?.effectiveFrom ? new Date(cur.effectiveFrom) : null; }
    // save: CURRENT = previous, REVISION = revised (same checks + payroll structures as the CTC upload)
    const raw: Record<string, unknown> = { "Employee Code": code };
    if (previous.grossMonthly) {
      for (const k of REV_KEYS) { raw[REV_COLS[k]] = previous[k]; raw[`New ${REV_COLS[k]}`] = revised[k]; }
      raw["Salary From"] = ddmmyyyy(previousFrom); raw["Revision From"] = ddmmyyyy(eff);
    } else {   // first salary: it is the current one
      for (const k of REV_KEYS) raw[REV_COLS[k]] = revised[k];
      raw["Salary From"] = ddmmyyyy(eff);
    }
    const r = await saveEmployeeCtcFromForm(tenantSlug, raw);
    if (r.errors.length) throw new HttpError(400, r.errors.join("; "));
    // arrears for months already paid with the old salary
    const skipped: string[] = [];
    if (!previous.grossMonthly) skipped.push("no previous salary - this is the first salary, so there are no arrears");
    const months = previous.grossMonthly ? await revisionArrears(tenantSlug, code, eff, body.payoutMonth, revised.grossMonthly, previous.grossMonthly, skipped, revised.basic, previous.basic) : [];
    const total = months.reduce((t, m) => t + m.amount, 0);
    if (!doc) doc = new SalaryRevisionModel({ tenantSlug, employeeCode: code });
    let arrear: any = doc.arrearId ? await ArrearModel.findById(doc.arrearId) : null;
    const oldApplied = arrear && arrear.status === "APPLIED" ? n(arrear.amount) : 0;
    const oldAppliedBasic = arrear && arrear.status === "APPLIED" ? n(arrear.basicAmount) : 0;
    const oldMonth = arrear?.month ?? null;
    // the payout month's draft row is updated at once (the old payout month too, if it changed)
    const adjust = async (m: string, delta: number, deltaBasic = 0) => {
      if (!delta && !deltaBasic) return;
      const row = await PayrollRunModel.findOne({ tenantSlug, month: m, employeeCode: code });
      if (!row) return;
      if (row.status !== "DRAFT") throw new HttpError(400, `Payroll of ${m} is already approved / locked - the arrears there cannot change`);
      row.arrears = n(row.arrears) + delta; (row as any).arrearsBasic = n((row as any).arrearsBasic) + deltaBasic;
      await restatOf(tenantSlug, row); row.netPay = payrollNetOf(row); await row.save();
    };
    const payoutRow = await PayrollRunModel.findOne({ tenantSlug, month: body.payoutMonth, employeeCode: code }).lean() as any;
    if (payoutRow && payoutRow.status !== "DRAFT") throw new HttpError(400, `Payroll of ${body.payoutMonth} is already approved / locked - choose a later payout month`);
    if (oldMonth && oldMonth !== body.payoutMonth) { await adjust(oldMonth, -oldApplied, -oldAppliedBasic); }
    const sameMonthOld = oldMonth === body.payoutMonth ? oldApplied : 0;
    // Dec 2026 (HR): the arrears are NOT added by themselves - they stay pending until Payroll is processed "with arrears".
    // An amount already added to the payout month's draft row is taken back first.
    if (payoutRow && sameMonthOld) await adjust(body.payoutMonth, -sameMonthOld, -oldAppliedBasic);
    if (total) {
      if (!arrear) arrear = new ArrearModel({ tenantSlug, employeeCode: code, type: "REVISION", status: "PENDING" });
      Object.assign(arrear, { month: body.payoutMonth, amount: total, basicAmount: months.reduce((t, m) => t + n(m.basic), 0), status: "PENDING", reason: `Salary revision arrears ${months[0].month} to ${months[months.length - 1].month} (${months.length} month(s))` });
      await arrear.save();
    } else if (arrear) {
      await arrear.deleteOne(); arrear = null;
    }
    Object.assign(doc, { effectiveFrom: eff, payoutMonth: body.payoutMonth, previous, revised, remarks: body.remarks ?? "", notes: body.notes ?? "", arrearId: arrear?._id ?? null, arrearAmount: total, arrearMonths: months, updatedBy: actor.name });
    await doc.save();
    await audit("SALARY_REVISION_SAVED", "SalaryRevision", String(doc._id), { tenantSlug, employeeCode: code, effectiveFrom: body.effectiveFrom, payoutMonth: body.payoutMonth, arrears: total, by: actor.name });
    res.json({ data: { id: String(doc._id), arrearAmount: total, arrearMonths: months, skipped } });
  })
);
payrollOverviewRouter.delete(
  "/salary-revisions/:code/:id",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const code = String(req.params.code).trim();
    const actor = await adminActor(req);
    const doc: any = await SalaryRevisionModel.findOne({ _id: req.params.id, tenantSlug, employeeCode: code });
    if (!doc) throw new HttpError(404, "Revision not found");
    const latest = (await SalaryRevisionModel.findOne({ tenantSlug, employeeCode: code }).sort({ effectiveFrom: -1, createdAt: -1 }).lean()) as any;
    if (String(latest?._id) !== String(doc._id)) throw new HttpError(400, "Only the latest revision can be deleted");
    if (doc.arrearId) {
      const a: any = await ArrearModel.findById(doc.arrearId);
      if (a) {
        if (a.status === "APPLIED") {
          const row = await PayrollRunModel.findOne({ tenantSlug, month: a.month, employeeCode: code });
          if (row && row.status !== "DRAFT") throw new HttpError(400, `The arrears were paid in ${a.month} (approved / locked) - this revision cannot be deleted`);
          if (row) { row.arrears = n(row.arrears) - n(a.amount); (row as any).arrearsBasic = n((row as any).arrearsBasic) - n(a.basicAmount); await restatOf(tenantSlug, row); row.netPay = payrollNetOf(row); await row.save(); }
        }
        await a.deleteOne();
      }
    }
    // back to the previous salary: the revision in EmployeeCtc goes; the previous one stays as CURRENT
    const old = (await EmployeeCtcModel.findOne({ tenantSlug, employeeCode: { $in: [code, code.toUpperCase()] }, version: "REVISION" }).lean()) as any;
    if (old) {
      await EmployeeCtcModel.deleteOne({ _id: old._id });
      if (old.effectiveFrom) await SalaryStructureModel.deleteMany({ tenantSlug, employeeCode: old.employeeCode, effectiveFrom: old.effectiveFrom });
    }
    await doc.deleteOne();
    await audit("SALARY_REVISION_DELETED", "SalaryRevision", String(doc._id), { tenantSlug, employeeCode: code, by: actor.name });
    res.json({ data: { ok: true } });
  })
);

// ---- LOP Reversal (Dec 2026) ----
// HR pays back Loss of Pay days of an earlier month in this month's salary, under ARREARS.
// GET: the employee's earlier months with LOP (last 6 payroll months), what is already reversed, and this month's reversals.
// PUT {employeeCode, sourceMonth, days, reason}: set / change / remove (days 0) the reversal; this month's DRAFT row updates at once.
payrollOverviewRouter.get(
  "/lop-reversal",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const month = needMonth(req.query.month);
    const code = String(req.query.employeeCode ?? "").trim();
    if (!code) throw new HttpError(400, "employeeCode is required");
    const months = Array.from({ length: 6 }, (_, i) => shift(month, -(i + 1)));
    const [runs, revs] = await Promise.all([
      PayrollRunModel.find({ tenantSlug, employeeCode: code, month: { $in: months }, lwpDays: { $gt: 0 } }).lean(),
      ArrearModel.find({ tenantSlug, employeeCode: code, type: "LOP_REVERSAL" }).lean()
    ]);
    const sources = (runs as any[]).sort((a, b) => b.month.localeCompare(a.month)).map((r) => {
      const perDay = n(r.workingDays) ? n(r.grossEarnings) / n(r.workingDays) : 0;
      const done = (revs as any[]).filter((v) => v.sourceMonth === r.month && v.month !== month).reduce((t, v) => t + n(v.days), 0);
      const here = (revs as any[]).find((v) => v.sourceMonth === r.month && v.month === month);
      return { month: r.month, lopDays: n(r.lwpDays), perDay: Math.round(perDay * 100) / 100, reversedEarlier: done, thisMonthDays: here ? n(here.days) : 0, available: Math.max(0, n(r.lwpDays) - done) };
    });
    const current = (revs as any[]).filter((v) => v.month === month).map((v) => ({ id: String(v._id), sourceMonth: v.sourceMonth, days: n(v.days), perDay: n(v.perDay), amount: n(v.amount), reason: v.reason ?? "", status: v.status }));
    res.json({ data: { month, sources, current } });
  })
);
payrollOverviewRouter.put(
  "/lop-reversal",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const month = needMonth(req.query.month ?? req.body?.month);
    const body = z.object({ employeeCode: z.string().min(1), sourceMonth: z.string().regex(MONTH), days: z.number().min(0).max(31), reason: z.string().optional() }).parse(req.body);
    if (body.sourceMonth >= month) throw new HttpError(400, "LOP can be reversed only from an earlier month");
    const pm = await payrollMonthOf(tenantSlug, month);
    if (pm.payrollLocked || pm.inputsLocked) throw new HttpError(400, "Payroll for this month is locked");
    const src = (await PayrollRunModel.findOne({ tenantSlug, employeeCode: body.employeeCode, month: body.sourceMonth }).lean()) as any;
    if (!src) throw new HttpError(400, `No payroll for ${body.employeeCode} in ${body.sourceMonth}`);
    const earlier = (await ArrearModel.find({ tenantSlug, employeeCode: body.employeeCode, type: "LOP_REVERSAL", sourceMonth: body.sourceMonth, month: { $ne: month } }).lean()) as any[];
    const maxDays = Math.max(0, n(src.lwpDays) - earlier.reduce((t, v) => t + n(v.days), 0));
    if (body.days > maxDays) throw new HttpError(400, `Only ${maxDays} LOP day(s) of ${body.sourceMonth} can still be reversed`);
    const row = await PayrollRunModel.findOne({ tenantSlug, month, employeeCode: body.employeeCode });
    if (row && row.status !== "DRAFT") throw new HttpError(400, "This employee's payroll for the month is already approved / locked");
    const perDay = n(src.workingDays) ? n(src.grossEarnings) / n(src.workingDays) : 0;
    const amount = Math.round(perDay * body.days);
    const basicAmount = n(src.workingDays) ? Math.round((n(src.basic) / n(src.workingDays)) * body.days) : 0;
    const old = await ArrearModel.findOne({ tenantSlug, employeeCode: body.employeeCode, month, type: "LOP_REVERSAL", sourceMonth: body.sourceMonth });
    const oldApplied = old && old.status === "APPLIED" ? n(old.amount) : 0;
    const oldAppliedBasic = old && old.status === "APPLIED" ? n((old as any).basicAmount) : 0;
    const actor = await adminActor(req);
    let saved: any = null;
    if (body.days === 0) { if (old) await old.deleteOne(); }
    else {
      const reason = body.reason?.trim() || `LOP reversal - ${body.days} day(s) of ${body.sourceMonth}`;
      saved = old
        ? Object.assign(old, { days: body.days, perDay: Math.round(perDay * 100) / 100, amount, basicAmount, reason })
        : new ArrearModel({ tenantSlug, employeeCode: body.employeeCode, month, type: "LOP_REVERSAL", sourceMonth: body.sourceMonth, days: body.days, perDay: Math.round(perDay * 100) / 100, amount, basicAmount, reason, status: "PENDING" });
    }
    // Dec 2026 (HR): stays pending until Payroll is processed "with arrears"; an amount already added to the draft row is taken back
    if (row && oldApplied) { row.arrears = n(row.arrears) - oldApplied; (row as any).arrearsBasic = n((row as any).arrearsBasic) - oldAppliedBasic; await restatOf(tenantSlug, row); row.netPay = payrollNetOf(row); await row.save(); }
    if (saved) saved.status = "PENDING";
    if (saved) await saved.save();
    await audit("PAYROLL_LOP_REVERSAL_SET", "Arrear", saved ? String(saved._id) : undefined, { tenantSlug, month, employeeCode: body.employeeCode, sourceMonth: body.sourceMonth, days: body.days, amount, by: actor.name });
    res.json({ data: { ok: true, amount, days: body.days } });
  })
);

// ---- Arrears (list with names / delete pending) ----
payrollOverviewRouter.get(
  "/arrears",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const q: Record<string, unknown> = { tenantSlug };
    if (monthOk(req.query.month)) q.month = req.query.month;
    const [rows, emps] = await Promise.all([ArrearModel.find(q).sort({ createdAt: -1 }).lean(), people(tenantSlug)]);
    const by = new Map(emps.map((e) => [e.employeeCode, e]));
    res.json({ data: rows.map((r: any) => ({ ...serializeDocument(r), ...who2(by.get(r.employeeCode), r.employeeCode) })) });
  })
);
payrollOverviewRouter.delete(
  "/arrears/:id",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const row = await ArrearModel.findOne({ _id: req.params.id, tenantSlug });
    if (!row) throw new HttpError(404, "Arrear not found");
    if (row.status !== "PENDING") throw new HttpError(400, "This arrear is already paid in payroll");
    await row.deleteOne();
    await audit("ARREAR_DELETED", "Arrear", String(req.params.id), { tenantSlug });
    res.json({ data: { ok: true } });
  })
);

// ---- Reimbursement ----
payrollOverviewRouter.get(
  "/reimbursements",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const q: Record<string, unknown> = { tenantSlug };
    if (monthOk(req.query.month)) q.month = req.query.month;
    const [rows, emps] = await Promise.all([ReimbursementModel.find(q).sort({ createdAt: -1 }).lean(), people(tenantSlug)]);
    const by = new Map(emps.map((e) => [e.employeeCode, e]));
    res.json({ data: rows.map((r: any) => ({ ...serializeDocument(r), ...who2(by.get(r.employeeCode), r.employeeCode) })) });
  })
);
payrollOverviewRouter.post(
  "/reimbursements",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const body = z.object({ employeeCode: z.string().min(1), month: z.string().regex(MONTH), category: z.string().min(1), amount: z.number().positive(), note: z.string().optional() }).parse(req.body);
    const emp = await EmployeeModel.findOne({ tenantSlug, employeeCode: body.employeeCode }).lean();
    if (!emp) throw new HttpError(404, "Employee not found");
    const actor = await adminActor(req);
    const row = await ReimbursementModel.create({ ...body, tenantSlug, status: "APPROVED", createdBy: actor.name });
    await audit("REIMBURSEMENT_CREATED", "Reimbursement", String(row._id), { tenantSlug, employeeCode: body.employeeCode, month: body.month, amount: body.amount });
    res.status(201).json({ data: serializeDocument(row) });
  })
);
payrollOverviewRouter.delete(
  "/reimbursements/:id",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const row = await ReimbursementModel.findOne({ _id: req.params.id, tenantSlug });
    if (!row) throw new HttpError(404, "Reimbursement not found");
    if (row.status !== "APPROVED") throw new HttpError(400, "Already paid in payroll");
    await row.deleteOne();
    res.json({ data: { ok: true } });
  })
);

// ---- Salary Revisions ----
payrollOverviewRouter.get(
  "/revisions",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const [structs, emps] = await Promise.all([SalaryStructureModel.find({ tenantSlug, status: "ACTIVE" }).sort({ effectiveFrom: -1, createdAt: -1 }).lean(), people(tenantSlug, true)]);
    const byCode = new Map<string, any[]>();
    for (const s of structs as any[]) byCode.set(s.employeeCode, [...(byCode.get(s.employeeCode) ?? []), s]);
    const now = new Date();
    const rows = emps.filter((e) => !e.codePending).sort((a, b) => String(a.name).localeCompare(String(b.name))).map((e) => {
      const list = (byCode.get(e.employeeCode) ?? []).map((s: any) => ({ id: String(s._id), ctc: s.ctc, basicPercent: s.basicPercent, hraPercent: s.hraPercent, allowancePercent: s.allowancePercent, effectiveFrom: s.effectiveFrom }));
      const current = list.find((s) => new Date(s.effectiveFrom) <= now) ?? null;
      const upcoming = list.filter((s) => new Date(s.effectiveFrom) > now);
      const previous = current ? list.filter((s) => new Date(s.effectiveFrom) < new Date(current.effectiveFrom))[0] ?? null : null;
      return { ...who2(e, e.employeeCode), joinDate: e.joinDate ?? null, current, previous, upcoming, history: list };
    });
    res.json({ data: rows });
  })
);

// ---- Income Tax (TDS) - month + financial-year-to-date ----
payrollOverviewRouter.get(
  "/income-tax",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const month = needMonth(req.query.month);
    const [y, m] = month.split("-").map(Number);
    const fyStart = ym(m >= 4 ? y : y - 1, 4);
    const [runs, emps] = await Promise.all([PayrollRunModel.find({ tenantSlug, month: { $gte: fyStart, $lte: month } }).lean(), people(tenantSlug)]);
    const by = new Map(emps.map((e) => [e.employeeCode, e]));
    const ytd = new Map<string, { gross: number; tax: number; months: number }>();
    for (const r of runs as any[]) { const c = ytd.get(r.employeeCode) ?? { gross: 0, tax: 0, months: 0 }; c.gross += grossOf(r); c.tax += n(r.estimatedTax); c.months++; ytd.set(r.employeeCode, c); }
    const rows = (runs as any[]).filter((r) => r.month === month).map((r) => ({
      id: String(r._id), status: r.status, ...who2(by.get(r.employeeCode), r.employeeCode),
      monthGross: grossOf(r), monthTax: n(r.estimatedTax), ytdGross: ytd.get(r.employeeCode)!.gross, ytdTax: ytd.get(r.employeeCode)!.tax, months: ytd.get(r.employeeCode)!.months
    })).sort((a, b) => a.name.localeCompare(b.name));
    res.json({ data: { month, fyStart, rows } });
  })
);

// ---- Release Salary: every Stop Salary entry, all months ----
payrollOverviewRouter.get(
  "/stopped",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const [docs, emps] = await Promise.all([PayrollMonthModel.find({ tenantSlug, "stopSalary.0": { $exists: true } }).sort({ month: -1 }).lean(), people(tenantSlug)]);
    const by = new Map(emps.map((e) => [e.employeeCode, e]));
    const rows = (docs as any[]).flatMap((d) => (d.stopSalary ?? []).map((s: any) => ({ month: d.month, monthLocked: Boolean(d.payrollLocked || d.inputsLocked), ...who2(by.get(s.employeeCode), s.employeeCode), reason: s.reason ?? "", by: s.by ?? "", at: s.at ?? null })));
    res.json({ data: rows });
  })
);

// ---- Verify: Salary Register (+ previous month's net for the difference view) ----
payrollOverviewRouter.get(
  "/register",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const month = needMonth(req.query.month);
    const [runs, prev, emps] = await Promise.all([PayrollRunModel.find({ tenantSlug, month }).lean(), PayrollRunModel.find({ tenantSlug, month: shift(month, -1) }, { employeeCode: 1, netPay: 1, grossEarnings: 1, arrears: 1, incentive: 1, otAmount: 1, lwpDays: 1 }).lean(), people(tenantSlug)]);
    const by = new Map(emps.map((e) => [e.employeeCode, e]));
    const prevBy = new Map((prev as any[]).map((p) => [p.employeeCode, p]));
    const rows = (runs as any[]).map((r) => {
      const p: any = prevBy.get(r.employeeCode);
      return { ...serializeDocument(r), ...who2(by.get(r.employeeCode), r.employeeCode), state: by.get(r.employeeCode)?.state ?? "", gross: grossOf(r), prevNet: p ? n(p.netPay) : null, prevGross: p ? grossOf(p) : null, prevLwp: p ? n(p.lwpDays) : null };
    }).sort((a: any, b: any) => a.name.localeCompare(b.name));
    const curCodes = new Set(rows.map((r: any) => r.employeeCode));
    const droppedOut = (prev as any[]).filter((p) => !curCodes.has(p.employeeCode)).map((p) => ({ ...who2(by.get(p.employeeCode), p.employeeCode), prevNet: n(p.netPay) }));
    res.json({ data: { month, previousMonth: shift(month, -1), rows, droppedOut } });
  })
);

// ---- Verify: Salary Statement (greytHR "Quick Statement", Dec 2026) ----
// One row per employee for the month with every earning / deduction column. Basic and HRA come from the
// payroll row; the rest of the allowance is split across the CTC components (Education, Medical, Uniform,
// Bonus, LTA, Supplementary) in the CTC's proportions, after Loss of Pay. Summary = this month vs previous.
payrollOverviewRouter.get(
  "/statement",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const month = needMonth(req.query.month);
    const prevMonth = shift(month, -1);
    const [runs, prev, emps, ctcs] = await Promise.all([
      PayrollRunModel.find({ tenantSlug, month }).lean(),
      PayrollRunModel.find({ tenantSlug, month: prevMonth }).lean(),
      EmployeeModel.find({ tenantSlug }, { employeeCode: 1, name: 1, designation: 1, territory: 1, division: 1, joinDate: 1, employmentStatus: 1, officeStaff: 1, status: 1 }).lean(),
      EmployeeCtcModel.find({ tenantSlug, version: "CURRENT" }).lean()
    ]);
    const by = new Map((emps as any[]).map((e) => [e.employeeCode, e]));
    const ctcBy = new Map((ctcs as any[]).map((c) => [c.employeeCode, c]));
    const prevBy = new Map((prev as any[]).map((p) => [p.employeeCode, p]));
    const PARTS = ["edu", "medical", "uniform", "bonus", "lta", "supplementary"] as const;
    const r2 = (x: number) => Math.round(x * 100) / 100;
    const deductionsOf = (r: any) => n(r.pfEmployee) + n(r.esiEmployee) + n(r.professionalTax) + n(r.estimatedTax) + n(r.loanDeduction);
    const grossPaidOf = (r: any) => n(r.grossEarnings) - n(r.lwpDeduction) + n(r.arrears) + n(r.incentive) + n(r.otAmount);
    const rows = (runs as any[]).map((r) => {
      const e: any = by.get(r.employeeCode) || {};
      const g = n(r.grossEarnings);
      const ratio = g > 0 ? Math.max(0, (g - n(r.lwpDeduction)) / g) : 1;
      const allowance = n(r.allowance) * ratio;
      const c: any = ctcBy.get(r.employeeCode);
      const partTotal = c ? PARTS.reduce((s, k) => s + n(c[k]), 0) : 0;
      const parts: Record<string, number> = {};
      let used = 0;
      PARTS.forEach((k, i) => {
        const v = partTotal > 0 ? (i === PARTS.length - 1 ? allowance - used : r2(allowance * (n(c[k]) / partTotal))) : 0;
        parts[k] = r2(v); used += parts[k];
      });
      const otherAllowance = partTotal > 0 ? 0 : r2(allowance);
      const p: any = prevBy.get(r.employeeCode);
      return {
        employeeCode: r.employeeCode, name: e.name ?? r.employeeCode, designation: e.designation ?? "", territory: e.territory ?? "",
        division: e.officeStaff ? "HO" : (e.division ?? ""), employmentStatus: e.employmentStatus ?? "", joinDate: e.joinDate ?? null,
        workingDays: n(r.workingDays), lopDays: n(r.lwpDays), effectiveDays: Math.max(0, n(r.workingDays) - n(r.lwpDays)),
        basic: r2(n(r.basic) * ratio), hra: r2(n(r.hra) * ratio), ...parts, otherAllowance,
        arrears: n(r.arrears), incentive: n(r.incentive), ot: n(r.otAmount), lopAmount: n(r.lwpDeduction),
        gross: r2(grossPaidOf(r)),
        pf: n(r.pfEmployee), esi: n(r.esiEmployee), profTax: n(r.professionalTax), incomeTax: n(r.estimatedTax), loan: n(r.loanDeduction),
        totalDeductions: r2(deductionsOf(r)), reimbursement: n(r.reimbursement), netPay: n(r.netPay), status: r.status,
        prevNetPay: p ? n(p.netPay) : null
      };
    }).sort((a, b) => String(a.employeeCode).localeCompare(String(b.employeeCode), undefined, { numeric: true }));
    const sum = (list: any[], f: (r: any) => number) => r2(list.reduce((s, r) => s + f(r), 0));
    const summary = {
      month, previousMonth: prevMonth,
      current: { employees: runs.length, gross: sum(runs as any[], grossPaidOf), deductions: sum(runs as any[], deductionsOf), net: sum(runs as any[], (r) => n(r.netPay)) },
      previous: { employees: prev.length, gross: sum(prev as any[], grossPaidOf), deductions: sum(prev as any[], deductionsOf), net: sum(prev as any[], (r) => n(r.netPay)) }
    };
    res.json({ data: { summary, rows } });
  })
);

// ---- Payout: bank details + mark paid ----
payrollOverviewRouter.get(
  "/payout",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const month = needMonth(req.query.month);
    const runs = (await PayrollRunModel.find({ tenantSlug, month }).lean()) as any[];
    const codes = runs.map((r) => r.employeeCode);
    const [emps, ob] = await Promise.all([people(tenantSlug), OnboardingModel.find({ tenantSlug, employeeCode: { $in: codes } }, { employeeCode: 1, bank: 1 }).lean()]);
    const by = new Map(emps.map((e) => [e.employeeCode, e]));
    const bankBy = new Map((ob as any[]).map((o) => [o.employeeCode, o.bank ?? null]));
    // Employee Profile (Pay & Benefits) bank wins when it has an account number
    for (const pr of (await EmployeeProfileModel.find({ tenantSlug, employeeCode: { $in: codes } }, { employeeCode: 1, bank: 1 }).lean()) as any[]) {
      if (String(pr.bank?.accountNumber ?? "").trim()) bankBy.set(pr.employeeCode, pr.bank);
    }
    const rows = runs.map((r) => {
      const b: any = bankBy.get(r.employeeCode);
      const acct = String(b?.accountNumber ?? "").trim();
      return {
        id: String(r._id), ...who2(by.get(r.employeeCode), r.employeeCode), netPay: n(r.netPay), status: r.status,
        paidAt: r.paidAt ?? null, payMode: r.payMode ?? null,
        bank: acct ? { accountHolderName: b?.accountHolderName ?? "", accountNumber: acct, ifsc: b?.ifsc ?? "", bankName: b?.bankName ?? "" } : null
      };
    }).sort((a, b) => a.name.localeCompare(b.name));
    res.json({ data: { month, rows } });
  })
);
payrollOverviewRouter.post(
  "/payout/:month/mark",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const month = needMonth(req.params.month);
    const body = z.object({ ids: z.array(z.string()).min(1).max(2000), paid: z.boolean(), mode: z.enum(["BANK", "CASH"]).optional() }).parse(req.body);
    const q = { tenantSlug, month, _id: { $in: body.ids } };
    if (body.paid) {
      const notLocked = await PayrollRunModel.countDocuments({ ...q, status: { $ne: "LOCKED" } });
      if (notLocked) throw new HttpError(400, `${notLocked} row(s) are not locked yet. Lock the payroll in Payroll Overview before marking it paid.`);
      await PayrollRunModel.updateMany(q, { $set: { paidAt: new Date(), payMode: body.mode ?? "BANK" } });
    } else {
      await PayrollRunModel.updateMany(q, { $set: { paidAt: null, payMode: null } });
    }
    const actor = await adminActor(req);
    await audit("PAYROLL_PAYOUT_MARKED", "PayrollRun", undefined, { tenantSlug, month, count: body.ids.length, paid: body.paid, mode: body.mode, by: actor.name });
    res.json({ data: { ok: true } });
  })
);

// ---- FFS (Full & Final Settlement) ----
const ffsLine = z.object({ label: z.string().min(1).max(120), amount: z.number(), note: z.string().max(300).optional() });
payrollOverviewRouter.get(
  "/ffs",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const rows = (await FinalSettlementModel.find({ tenantSlug }, { employeeCode: 1, status: 1, netPayable: 1, settlementMonth: 1, settledAt: 1 }).lean()) as any[];
    res.json({ data: rows.map((r) => ({ employeeCode: r.employeeCode, status: r.status, netPayable: n(r.netPayable), settlementMonth: r.settlementMonth, settledAt: r.settledAt ?? null })) });
  })
);
payrollOverviewRouter.get(
  "/ffs/:code",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const row = await FinalSettlementModel.findOne({ tenantSlug, employeeCode: String(req.params.code) }).lean();
    res.json({ data: row ? serializeDocument(row) : null });
  })
);
payrollOverviewRouter.put(
  "/ffs/:code",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const code = String(req.params.code);
    const body = z.object({
      settlementMonth: z.string().regex(MONTH), earnings: z.array(ffsLine).max(40), deductions: z.array(ffsLine).max(40),
      notes: z.string().max(2000).optional(), closeLoans: z.boolean().optional()
    }).parse(req.body);
    const emp = (await EmployeeModel.findOne({ tenantSlug, employeeCode: code }).lean()) as any;
    if (!emp) throw new HttpError(404, "Employee not found");
    if (emp.status === "ACTIVE") throw new HttpError(400, "FFS is only for employees who have left. Mark the resignation first.");
    const existing = await FinalSettlementModel.findOne({ tenantSlug, employeeCode: code }).lean();
    if ((existing as any)?.status === "SETTLED") throw new HttpError(400, "This FFS is already settled. Re-open it first.");
    const te = body.earnings.reduce((s, l) => s + l.amount, 0), td = body.deductions.reduce((s, l) => s + l.amount, 0);
    const actor = await adminActor(req);
    const row = await FinalSettlementModel.findOneAndUpdate({ tenantSlug, employeeCode: code }, {
      $set: { ...body, lastWorkingDay: emp.leftDate ?? emp.deactivatedAt ?? null, totalEarnings: te, totalDeductions: td, netPayable: te - td, updatedBy: actor.name },
      $setOnInsert: { tenantSlug, employeeCode: code, status: "DRAFT" }
    }, { upsert: true, new: true }).lean();
    await audit("FFS_SAVED", "FinalSettlement", String((row as any)?._id), { tenantSlug, employeeCode: code, net: te - td, by: actor.name });
    res.json({ data: serializeDocument(row as any) });
  })
);
payrollOverviewRouter.post(
  "/ffs/:code/settle",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const code = String(req.params.code);
    const { settle } = z.object({ settle: z.boolean() }).parse(req.body);
    const row = await FinalSettlementModel.findOne({ tenantSlug, employeeCode: code });
    if (!row) throw new HttpError(404, "Save the FFS first");
    const actor = await adminActor(req);
    if (settle) {
      row.status = "SETTLED"; row.settledAt = new Date(); row.settledBy = actor.name;
      // loan recovered in the FFS -> close the loan(s)
      const loanLine = row.deductions.find((l: any) => /loan/i.test(l.label) && l.amount > 0);
      if (row.closeLoans && loanLine) await LoanModel.updateMany({ tenantSlug, employeeCode: code, status: "ACTIVE" }, { $set: { status: "CLOSED", remainingBalance: 0 } });
    } else {
      row.status = "DRAFT"; row.settledAt = null; row.settledBy = null;
    }
    await row.save();
    await audit(settle ? "FFS_SETTLED" : "FFS_REOPENED", "FinalSettlement", String(row._id), { tenantSlug, employeeCode: code, net: row.netPayable, by: actor.name });
    res.json({ data: serializeDocument(row) });
  })
);

// ═════════ Dec 2026 -- PAYROLL TEST DATA (temporary, for HR testing) ═════════
// Creates one month of realistic attendance for 10 office staff (Mon-Sat, Sunday + state holidays off,
// approved leave = LEAVE, a few ABSENT days, punch in ~09:30 / out ~18:30 IST) marked testBatch = TEST-<month>.
// Days that already have a real attendance row are left alone. "Remove" deletes only the marked rows and
// puts the LOP of their DRAFT payroll rows back.
const TEST_ABSENCES = [0, 1, 2, 0, 3, 1, 0, 2, 1, 0]; // absent days per person (10 people)
const batchOf = (month: string) => `TEST-${month}`;

async function refreshDraftLop(tenantSlug: string, month: string, codes: string[]) {
  const rows = await PayrollRunModel.find({ tenantSlug, month, employeeCode: { $in: codes }, status: "DRAFT" });
  if (!rows.length) return 0;
  const pm = await payrollMonthOf(tenantSlug, month);
  const ov = new Map(pm.lopOverrides.map((o) => [o.employeeCode, Number(o.days) || 0]));
  const emps = (await EmployeeModel.find({ tenantSlug, employeeCode: { $in: rows.map((r) => r.employeeCode) } }, { employeeCode: 1, name: 1 }).lean()) as any[];
  const auto = await lopAutoMap(tenantSlug, emps, month);
  const rule = await activeRuleOf(tenantSlug);
  let n = 0;
  for (const r of rows) {
    const days = ov.has(r.employeeCode) ? ov.get(r.employeeCode)! : auto.get(r.employeeCode)?.auto ?? 0;
    let changed = false;
    if (days !== r.lwpDays) { r.lwpDays = days; r.lwpDeduction = lwpDeductionOf(r, days); changed = true; }
    { const e = earnedOf(r as any); if (applyStatutory(r, statutoryOf(rule, e.basic, e.gross, month, r.grossEarnings, e.esiGross))) changed = true; }
    if (changed) { r.netPay = payrollNetOf(r); await r.save(); n++; }
  }
  return n;
}

payrollOverviewRouter.get(
  "/test-attendance",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const month = needMonth(req.query.month);
    const agg = await AttendanceModel.aggregate([
      { $match: { tenantSlug, testBatch: batchOf(month) } },
      { $group: { _id: "$employeeCode", days: { $sum: 1 }, absent: { $sum: { $cond: [{ $eq: ["$status", "ABSENT"] }, 1, 0] } }, leave: { $sum: { $cond: [{ $eq: ["$status", "LEAVE"] }, 1, 0] } } } }
    ]);
    const emps = (await EmployeeModel.find({ tenantSlug, employeeCode: { $in: agg.map((a: any) => a._id) } }, { employeeCode: 1, name: 1, designation: 1, territory: 1 }).lean()) as any[];
    const by = new Map(emps.map((e) => [e.employeeCode, e]));
    res.json({ data: { month, batch: batchOf(month), people: agg.map((a: any) => ({ ...who2(by.get(a._id), a._id), days: a.days, absent: a.absent, leave: a.leave })).sort((x, y) => x.name.localeCompare(y.name)) } });
  })
);

payrollOverviewRouter.post(
  "/test-attendance",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const { month, employeeCodes } = z.object({ month: z.string().regex(MONTH), employeeCodes: z.array(z.string()).max(10).optional() }).parse(req.body);
    const batch = batchOf(month);
    if (await AttendanceModel.exists({ tenantSlug, testBatch: batch })) throw new HttpError(400, `Test attendance for ${month} already exists. Remove it first.`);
    const pm = await payrollMonthOf(tenantSlug, month);
    if (pm.payrollLocked) throw new HttpError(400, "Payroll for this month is locked");

    // the 10 people: given codes, else office staff (Pandiya Raja E0273 first) who are active and have a salary
    let emps: any[];
    if (employeeCodes?.length) {
      emps = (await EmployeeModel.find({ tenantSlug, employeeCode: { $in: employeeCodes }, status: "ACTIVE" }).lean()) as any[];
    } else {
      const office = (await EmployeeModel.find({ tenantSlug, officeStaff: true, status: "ACTIVE" }).lean()) as any[];
      const withSalary = new Set((await SalaryStructureModel.find({ tenantSlug, status: "ACTIVE", employeeCode: { $in: office.map((e) => e.employeeCode) } }, { employeeCode: 1 }).lean()).map((s: any) => s.employeeCode));
      emps = office.filter((e) => withSalary.has(e.employeeCode)).sort((a, b) => (a.employeeCode === "E0273" ? -1 : b.employeeCode === "E0273" ? 1 : String(a.employeeCode).localeCompare(String(b.employeeCode)))).slice(0, 10);
    }
    if (!emps.length) throw new HttpError(400, "No active office staff with a salary found");

    // the month's cutoff period (default 1st - last day)
    const { start, end } = cutoffRange(pm.cutoff);
    const iso = (d: Date) => d.toISOString().slice(0, 10);
    const codes = emps.map((e) => e.employeeCode);
    const [existing, leaves, holidays] = await Promise.all([
      AttendanceModel.find({ tenantSlug, employeeCode: { $in: codes }, attendanceDate: { $gte: start, $lt: end } }, { employeeCode: 1, attendanceDate: 1 }).lean(),
      LeaveApplicationModel.find({ tenantSlug, employeeCode: { $in: codes }, status: "APPROVED", fromDate: { $lt: end }, toDate: { $gte: start } }).lean(),
      HolidayModel.find({ tenantSlug, status: "ACTIVE", otherHolidayDate: { $gte: start, $lt: end } }).lean()
    ]);
    const taken = new Set((existing as any[]).map((a) => `${a.employeeCode}|${iso(new Date(a.attendanceDate))}`));
    const docs: any[] = [];
    emps.forEach((e, i) => {
      const hol = new Set((holidays as any[]).filter((h) => e.state && String(h.stateName).toLowerCase() === String(e.state).toLowerCase()).map((h) => iso(new Date(h.otherHolidayDate))));
      const leaveDays = new Set<string>();
      for (const l of leaves as any[]) {
        if (l.employeeCode !== e.employeeCode) continue;
        for (let d = new Date(l.fromDate); d <= new Date(l.toDate); d = new Date(d.getTime() + 86400000)) if (d >= start && d < end) leaveDays.add(iso(d));
      }
      const workDays: Date[] = [];
      for (let d = new Date(start); d < end; d = new Date(d.getTime() + 86400000)) if (d.getUTCDay() !== 0 && !hol.has(iso(d))) workDays.push(d);
      // absent days spread through the period, never on a leave day
      const want = TEST_ABSENCES[i % TEST_ABSENCES.length];
      const absent = new Set<string>();
      for (let k = 0; k < want; k++) { let idx = Math.floor(((k + 1) * workDays.length) / (want + 1)) + (i % 3); while (idx < workDays.length && leaveDays.has(iso(workDays[idx]))) idx++; if (idx < workDays.length) absent.add(iso(workDays[idx])); }
      for (const day of workDays) {
        const key = iso(day);
        if (taken.has(`${e.employeeCode}|${key}`)) continue;
        const base = { tenantSlug, employeeCode: e.employeeCode, attendanceDate: new Date(day), testBatch: batchOf(month) };
        if (leaveDays.has(key)) { docs.push({ ...base, status: "LEAVE" }); continue; }
        if (absent.has(key)) { docs.push({ ...base, status: "ABSENT" }); continue; }
        // punch in 09:10-09:50 IST (03:40-04:20 UTC), out 18:15-18:55 IST - same every run for the same person/day
        const d = day.getUTCDate();
        const inAt = new Date(day.getTime() + (3 * 60 + 40 + ((d * 7 + i * 13) % 40)) * 60000);
        const outAt = new Date(day.getTime() + (12 * 60 + 45 + ((d * 11 + i * 5) % 40)) * 60000);
        docs.push({ ...base, status: "PRESENT", checkInAt: inAt, checkOutAt: outAt });
      }
    });
    if (docs.length) await AttendanceModel.insertMany(docs, { ordered: false });
    const refreshed = await refreshDraftLop(tenantSlug, month, codes);
    const actor = await adminActor(req);
    await audit("PAYROLL_TEST_ATTENDANCE_CREATED", "Attendance", undefined, { tenantSlug, month, people: codes.length, rows: docs.length, by: actor.name });
    res.status(201).json({ data: { month, people: codes, rows: docs.length, refreshedDraftRows: refreshed } });
  })
);

payrollOverviewRouter.delete(
  "/test-attendance/:month",
  asyncHandler(async (req, res) => {
    const tenantSlug = req.auth!.tenantSlug!;
    const month = needMonth(req.params.month);
    const codes = (await AttendanceModel.distinct("employeeCode", { tenantSlug, testBatch: batchOf(month) })) as string[];
    const del = await AttendanceModel.deleteMany({ tenantSlug, testBatch: batchOf(month) });
    const refreshed = await refreshDraftLop(tenantSlug, month, codes);
    const actor = await adminActor(req);
    await audit("PAYROLL_TEST_ATTENDANCE_REMOVED", "Attendance", undefined, { tenantSlug, month, rows: del.deletedCount, by: actor.name });
    res.json({ data: { month, removed: del.deletedCount, people: codes.length, refreshedDraftRows: refreshed } });
  })
);
