// src/routes/payroll-overview.routes.ts
// Dec 2026 -- greytHR-style Payroll tab (HR portal): Payroll Overview + month switches + Stop Salary.
// Mounted under /company/payroll (company admin only, same as the rest of /company).
import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../http/async-handler.js";
import { HttpError } from "../http/errors.js";
import { EmployeeModel } from "../models/employee.model.js";
import { PayrollRunModel } from "../models/payroll-run.model.js";
import { PayrollStatusModel } from "../models/payroll-status.model.js";
import { OnboardingModel } from "../models/onboarding.model.js";
import { PayrollMonthModel, payrollMonthOf } from "../models/payroll-month.model.js";
import { adminActor } from "../utils/approval-trail.js";
import { audit } from "../utils/audit.js";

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
    const hasBank = new Set(ob.filter((o) => String(o.bank?.accountNumber ?? "").trim()).map((o) => o.employeeCode));
    const unpaid = runs.filter((r) => r.status !== "LOCKED");

    const noPtState = [...new Set(active.filter((e) => !String(e.state ?? "").trim()).map((e) => String(e.territory || "—")))].sort();

    res.json({
      data: {
        month, daysInMonth, strip, settings,
        status: !runs.length ? "NOT_PROCESSED" : runs.every((r) => r.status === "LOCKED") ? "LOCKED" : runs.every((r) => r.status !== "DRAFT") ? "APPROVED" : "IN_PROGRESS",
        rows: runs.length,
        approved: runs.filter((r) => r.status !== "DRAFT").length,
        payout: { netPay: net, grossPay: gross, deductions: gross - net, workDays: daysInMonth },
        employees: {
          total: runs.length || active.length, previous: prevCount, activeEmployees: active.length,
          additions, separations, exclusions: settings.stopSalary.map((s) => ({ ...who(s.employeeCode), reason: s.reason ?? "" })), settlements: [] as unknown[]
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
    const body = z.object({ inputsLocked: z.boolean().optional(), employeeViewHeld: z.boolean().optional(), payrollLocked: z.boolean().optional() }).parse(req.body);
    const actor = await adminActor(req);
    if (body.payrollLocked === true) {
      const rows = await PayrollRunModel.countDocuments({ tenantSlug, month });
      if (!rows) throw new HttpError(400, "Process the payroll for this month before locking it");
      await PayrollRunModel.updateMany({ tenantSlug, month, status: "DRAFT" }, { $set: { status: "HR_APPROVED", approvedBy: req.auth!.sub ?? null, approvedAt: new Date() } });
      await PayrollRunModel.updateMany({ tenantSlug, month, status: "HR_APPROVED" }, { $set: { status: "LOCKED" } });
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
