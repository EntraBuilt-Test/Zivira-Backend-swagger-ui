import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../http/async-handler.js";
import { requireAuth, requireEmployee } from "../http/auth.js";
import { HttpError } from "../http/errors.js";
import { EmployeeModel } from "../models/employee.model.js";
import { UserModel } from "../models/user.model.js";
import { OnboardingModel } from "../models/onboarding.model.js";
import { AttendanceModel } from "../models/attendance.model.js";
import { LeaveApplicationModel } from "../models/leave-application.model.js";
import { LeaveTypeModel } from "../models/leave-type.model.js";
import { LoanModel } from "../models/loan.model.js";
import { PayrollRunModel } from "../models/payroll-run.model.js";
import { CompOffModel } from "../models/comp-off.model.js";
import { audit } from "../utils/audit.js";
import { serializeDocument } from "../utils/serialize.js";
import { afterManagerDecision, managerActor } from "../utils/approval-trail.js";
import { PayrollMonthModel } from "../models/payroll-month.model.js";
import { EmployeeCtcModel } from "../models/employee-ctc.model.js";

// Dec 2026 -- payslips show every CTC component (same as the HR portal payslip). The CTC in force for a
// month = the latest revision started by the month's end, else the current CTC. The payroll row's allowance
// is split across Edu / Medical / Uniform / Bonus / LTA / Supplementary in that CTC's proportions.
const CTC_PARTS: Array<[string, string]> = [["edu", "Education Allowance"], ["medical", "Medical Allowance"], ["uniform", "Uniform Allowance"], ["bonus", "Bonus"], ["lta", "LTA"], ["supplementary", "Supplementary Allowance"]];
const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
async function withCtcParts(tenantSlug: string, employeeCode: string, rows: any[]) {
  const ctcs = (await EmployeeCtcModel.find({ tenantSlug, employeeCode }).lean()) as any[];
  return rows.map((r) => {
    const [y, m] = String(r.month).split("-").map(Number);
    const monthEnd = new Date(Date.UTC(y, m, 1)).getTime();
    const rev = ctcs.filter((c) => c.version === "REVISION" && c.effectiveFrom && new Date(c.effectiveFrom).getTime() < monthEnd)
      .sort((a, b) => new Date(b.effectiveFrom).getTime() - new Date(a.effectiveFrom).getTime())[0];
    const c = rev ?? ctcs.find((x) => x.version === "CURRENT") ?? null;
    const total = c ? CTC_PARTS.reduce((s, [k]) => s + num(c[k]), 0) : 0;
    const allowance = num(r.allowance);
    let used = 0;
    const allowanceParts: Array<[string, number]> = total > 0
      ? CTC_PARTS.map(([k, label], i) => { const v = i === CTC_PARTS.length - 1 ? allowance - used : Math.round((allowance * num(c[k])) / total); used += v; return [label, v] as [string, number]; })
      : [["Allowance", allowance]];
    const ctc = c ? {
      label: c.version === "REVISION" ? "Revised" : "Current", effectiveFrom: c.effectiveFrom ?? null,
      basic: num(c.basic), hra: num(c.hra), edu: num(c.edu), medical: num(c.medical), uniform: num(c.uniform), bonus: num(c.bonus), lta: num(c.lta),
      supplementary: num(c.supplementary), grossMonthly: num(c.grossMonthly), grossAnnual: num(c.grossAnnual), pf: num(c.pf),
      bonusAnnual: num(c.bonusAnnual), gratuityAnnual: num(c.gratuityAnnual), ltaAnnual: num(c.ltaAnnual), totalCtc: num(c.totalCtc)
    } : null;
    return { ...serializeDocument(r), allowanceParts, ctc };
  });
}

// Employee Self-Service (ESS) — Zivira_HR_Client_Requirement_1B.docx
// "complete employee journey": EMPLOYEE LOGIN -> CREATE PASSWORD ->
// FILL ONBOARDING (8 steps) -> SUBMIT ONBOARDING, plus the day-to-day
// ESS screens (own Attendance, Leave, Payslip, Loans) from 1A §31's
// RBAC table ("Employee: Profile, Attendance, Leave, Payslip, Tax,
// Loans, Documents — own records only").
//
// Every route here is gated by requireEmployee, which puts tenantSlug
// AND employeeCode on req.auth — every query below filters by BOTH, so
// one employee can never read or write another employee's data.
export const essRouter = Router();

essRouter.use(requireAuth, requireEmployee);

// Dec 2026 -- first-login gate used by the Field and Manager apps. The app shows only
// "Set password" and then the onboarding form until this says the employee is done.
// needsOnboarding: onboarding was started by HR (new joiner) and is not submitted yet
// (also true again when HR rejects a document after submission).
const DONE_STATUSES = new Set(["SUBMITTED", "COMPLETED"]);

// Dec 2026 -- Resignation Letter (from the previous company): not needed to submit onboarding, but due
// within 15 days of joining (joining date, else the day onboarding started). After that the employee's
// app / dashboard is locked until it is uploaded. Only for people who filled a previous company.
export const RESIGNATION_DOC = "Resignation Letter";
export const RESIGNATION_DAYS = 15;
function ensureResignationDoc(row: any) {
  if (row && Array.isArray(row.documents) && !row.documents.some((d: any) => d.name === RESIGNATION_DOC)) { row.documents.push({ name: RESIGNATION_DOC }); return true; }
  return false;
}
function resignationOf(row: any, joinDate: unknown) {
  if (!row) return { required: false, pending: false, deadline: null as string | null, daysLeft: null as number | null, overdue: false };
  const worked = (row.experience ?? []).some((e: any) => String(e?.previousCompany ?? e?.company ?? "").trim());
  const doc = (row.documents ?? []).find((d: any) => d.name === RESIGNATION_DOC);
  const pending = worked && (!doc || doc.status === "PENDING" || doc.status === "REJECTED");
  const startRaw = joinDate ? new Date(joinDate as any) : row.createdAt ? new Date(row.createdAt) : null;
  const start = startRaw && !Number.isNaN(startRaw.getTime()) ? startRaw : null;
  const due = start ? new Date(start.getTime() + RESIGNATION_DAYS * 86400000) : null;
  const daysLeft = due ? Math.ceil((due.getTime() - Date.now()) / 86400000) : null;
  return { required: worked, pending, deadline: due ? due.toISOString() : null, daysLeft, overdue: pending && due !== null && Date.now() > due.getTime() };
}
essRouter.get(
  "/gate",
  asyncHandler(async (req, res) => {
    const { tenantSlug, employeeCode, sub } = req.auth!;
    const [user, row, emp] = await Promise.all([
      UserModel.findById(sub).select("mustChangePassword").lean() as any,
      OnboardingModel.findOne({ tenantSlug, employeeCode }).select("status onboardingId createdAt experience documents.name documents.status documents.rejectReason").lean() as any,
      EmployeeModel.findOne({ tenantSlug, employeeCode }).select("joinDate").lean() as any
    ]);
    const resignation = resignationOf(row, emp?.joinDate);
    const rejected = (row?.documents ?? []).filter((d: any) => d.status === "REJECTED").map((d: any) => ({ name: d.name, reason: d.rejectReason || "" }));
    res.json({
      data: {
        mustChangePassword: Boolean(user?.mustChangePassword),
        onboardingStatus: row?.status ?? null,
        onboardingId: row?.onboardingId ?? null,
        needsOnboarding: (Boolean(row) && !DONE_STATUSES.has(String(row.status))) || resignation.overdue,
        resignation,
        rejected
      }
    });
  })
);

// ── Profile ─────────────────────────────────────────────────────────
essRouter.get(
  "/profile",
  asyncHandler(async (req, res) => {
    const { tenantSlug, employeeCode } = req.auth!;
    const employee = await EmployeeModel.findOne({ tenantSlug, employeeCode }).lean();
    if (!employee) throw new HttpError(404, "Employee record not found");
    const onboarding = await OnboardingModel.findOne({ tenantSlug, employeeCode }).lean();
    res.json({
      data: {
        ...serializeDocument(employee),
        onboardingStatus: onboarding?.status ?? "NOT_STARTED",
        resignation: resignationOf(onboarding, (employee as any).joinDate)
      }
    });
  })
);

// ── Onboarding (doc: FILL ONBOARDING 8 steps -> SUBMIT / SAVE & EXIT) ─
essRouter.get(
  "/onboarding",
  asyncHandler(async (req, res) => {
    const { tenantSlug, employeeCode } = req.auth!;
    const row = await OnboardingModel.findOne({ tenantSlug, employeeCode });
    if (!row) throw new HttpError(404, "Onboarding has not been initiated by HR yet");
    if (ensureResignationDoc(row)) await row.save();
    res.json({ data: serializeDocument(row) });
  })
);

const onboardingSaveSchema = z.object({
  personal: z.record(z.any()).optional(),
  address: z.record(z.any()).optional(),
  education: z.array(z.record(z.any())).optional(),
  experience: z.array(z.record(z.any())).optional(),
  bank: z.record(z.any()).optional(),
  statutory: z.record(z.any()).optional(),
  family: z.array(z.record(z.any())).optional(),
  references: z.array(z.record(z.any())).optional()
});

// "SAVE & EXIT" — partial save, does not require every field, moves
// status forward but never past IN_PROGRESS.
essRouter.put(
  "/onboarding",
  asyncHandler(async (req, res) => {
    const { tenantSlug, employeeCode } = req.auth!;
    const body = onboardingSaveSchema.parse(req.body);
    const row = await OnboardingModel.findOne({ tenantSlug, employeeCode });
    if (!row) throw new HttpError(404, "Onboarding has not been initiated by HR yet");
    if (row.status === "SUBMITTED" || row.status === "COMPLETED") {
      throw new HttpError(400, "Onboarding has already been submitted and can no longer be edited");
    }

    if (body.personal !== undefined) row.personal = body.personal;
    if (body.address !== undefined) row.address = body.address;
    if (body.education !== undefined) row.education = body.education;
    if (body.experience !== undefined) row.experience = body.experience;
    if (body.bank !== undefined) row.bank = body.bank;
    if (body.statutory !== undefined) row.statutory = body.statutory;
    if (body.family !== undefined) (row as any).family = body.family;
    if (body.references !== undefined) (row as any).references = body.references;
    if (row.status === "EMAIL_SENT" || row.status === "PASSWORD_CREATED" || row.status === "INITIATED" || row.status === "NOT_STARTED") {
      row.status = "IN_PROGRESS";
    }

    await row.save();
    await audit("ONBOARDING_SAVED", "Onboarding", String(row._id), { tenantSlug, employeeCode });
    res.json({ data: serializeDocument(row) });
  })
);

// Employee uploads a document — the actual bytes come in as a base64
// data: URL (fileData), capped at 3MB so review docs must be reasonably
// sized. HR's document-verification screen can then open/preview exactly
// what was submitted instead of only seeing a filename.
const MAX_DOCUMENT_BYTES = 3 * 1024 * 1024; // 3MB

const documentUploadSchema = z.object({
  fileName: z.string().min(1),
  fileData: z.string().min(1).startsWith("data:", "fileData must be a data: URL"),
  fileType: z.string().optional(),
  fileSize: z.number().int().positive().optional()
});

essRouter.post(
  "/onboarding/documents/:docName",
  asyncHandler(async (req, res) => {
    const { tenantSlug, employeeCode } = req.auth!;
    const body = documentUploadSchema.parse(req.body);

    // Re-derive the byte size from the base64 payload itself rather than
    // trusting the client-reported fileSize — the 3MB limit has to hold
    // even if the browser lied or the field was omitted.
    const base64Part = body.fileData.split(",")[1] ?? "";
    const approxBytes = Math.floor((base64Part.length * 3) / 4);
    if (approxBytes > MAX_DOCUMENT_BYTES) {
      throw new HttpError(400, "File is larger than the 3MB limit. Please upload a smaller file.");
    }

    const row = await OnboardingModel.findOne({ tenantSlug, employeeCode });
    if (!row) throw new HttpError(404, "Onboarding has not been initiated by HR yet");
    ensureResignationDoc(row);
    const doc = row.documents.find((d: any) => d.name === req.params.docName);
    if (!doc) throw new HttpError(404, "Document not found");
    doc.fileName = body.fileName;
    doc.fileData = body.fileData;
    doc.fileType = body.fileType ?? null;
    doc.fileSize = approxBytes;
    doc.status = "UPLOADED";
    doc.rejectReason = null;
    await row.save();
    await audit("ONBOARDING_DOCUMENT_UPLOADED", "Onboarding", String(row._id), { tenantSlug, employeeCode, document: req.params.docName });
    res.json({ data: serializeDocument(row) });
  })
);

// New request item 3 — "after uploading it the driving license must be
// automatically fill the details in the HR portal and the field repo
// portal under the driving license name." The employee's browser OCRs
// the uploaded Driving License photo (free, on-device — Tesseract.js,
// no API key) right after upload and, if it finds a plausible license
// number, calls this route to write it straight onto the SAME
// EmployeeModel.drivingLicense field the HR portal's "Driving License"
// field and FieldRepo already read — so both portals pick it up
// immediately with no separate sync step. The employee can see and
// correct the auto-filled value afterwards (HR's Employee Profile is
// read-only for this field today, same as before this change — nothing
// about who can EDIT it was altered, only that it can now be set
// automatically instead of only by HR typing it on Add Employee).
const drivingLicenseSchema = z.object({ drivingLicense: z.string().min(1).max(40) });

essRouter.patch(
  "/profile/driving-license",
  asyncHandler(async (req, res) => {
    const { tenantSlug, employeeCode } = req.auth!;
    const body = drivingLicenseSchema.parse(req.body);
    const employee = await EmployeeModel.findOneAndUpdate(
      { tenantSlug, employeeCode },
      { $set: { drivingLicense: body.drivingLicense.trim() } },
      { new: true }
    );
    if (!employee) throw new HttpError(404, "Employee record not found");
    await audit("EMPLOYEE_DRIVING_LICENSE_AUTOFILLED", "Employee", String(employee._id), { tenantSlug, employeeCode });
    res.json({ data: serializeDocument(employee) });
  })
);

// SUBMIT ONBOARDING — doc's final review-and-submit step. Requires
// personal/address/bank to be filled and every document at least
// UPLOADED (VERIFIED comes later from HR's review step).
essRouter.post(
  "/onboarding/submit",
  asyncHandler(async (req, res) => {
    const { tenantSlug, employeeCode } = req.auth!;
    const row = await OnboardingModel.findOne({ tenantSlug, employeeCode });
    if (!row) throw new HttpError(404, "Onboarding has not been initiated by HR yet");
    if (row.status === "SUBMITTED" || row.status === "COMPLETED") {
      throw new HttpError(400, "Onboarding has already been submitted");
    }
    if (!row.personal || !row.address || !row.bank) {
      throw new HttpError(400, "Personal Info, Address, and Bank Details sections are required before submitting");
    }
    // A REJECTED document must be re-uploaded (not just left as-is) before
    // the employee can submit — otherwise a rejected file would silently
    // sail through since it's technically no longer "PENDING".
    const missingDocs = row.documents
      // Experience Letter is optional (freshers); a REJECTED one must still be replaced.
      // Resignation Letter can come later (within 15 days of joining).
      .filter((d: any) => (d.status === "PENDING" && d.name !== "Experience Letter" && d.name !== RESIGNATION_DOC) || d.status === "REJECTED")
      .map((d: any) => d.name);
    if (missingDocs.length > 0) {
      throw new HttpError(400, `Please upload the following documents before submitting: ${missingDocs.join(", ")}`);
    }

    row.status = "SUBMITTED";
    row.submittedAt = new Date();
    await row.save();
    // Dec 2026 -- what the employee filled goes onto their Employee record where HR has nothing yet
    // (DOB, gender, mobile, personal email), so the HR profile shows it straight away.
    {
      const p: any = row.personal || {};
      const emp: any = await EmployeeModel.findOne({ tenantSlug, employeeCode });
      if (emp) {
        const dob = p.dob ? new Date(p.dob) : null;
        if (!emp.dob && dob && !Number.isNaN(dob.getTime())) emp.dob = dob;
        if (!emp.gender && p.gender) emp.gender = p.gender;
        if (!emp.phone && p.mobile) emp.phone = p.mobile;
        if (!emp.personalEmail && p.personalEmail) emp.personalEmail = String(p.personalEmail).toLowerCase();
        if (emp.isModified()) await emp.save();
      }
    }
    await audit("ONBOARDING_SUBMITTED", "Onboarding", String(row._id), { tenantSlug, employeeCode });
    res.json({ data: serializeDocument(row) });
  })
);

// ── Attendance (own records only) ──────────────────────────────────
essRouter.get(
  "/attendance",
  asyncHandler(async (req, res) => {
    const { tenantSlug, employeeCode } = req.auth!;
    const query: Record<string, unknown> = { tenantSlug, employeeCode };
    if (typeof req.query.month === "string" && /^\d{4}-\d{2}$/.test(req.query.month)) {
      const [year, mon] = req.query.month.split("-").map((v) => parseInt(v, 10));
      query.attendanceDate = { $gte: new Date(Date.UTC(year, mon - 1, 1)), $lt: new Date(Date.UTC(year, mon, 1)) };
    }
    const rows = await AttendanceModel.find(query).sort({ attendanceDate: -1 }).limit(400).lean();
    res.json({ data: rows.map(serializeDocument) });
  })
);

// Self-service punch in / punch out — Zivira_HR_Client_Requirement_1A.docx
// §9 Attendance Module says attendance must be capturable by the employee
// and flow straight into the same AttendanceModel rows HR's Attendance
// Register reads, rather than being a separate, disconnected record. One
// row per calendar day (the model's existing unique tenantSlug +
// employeeCode + attendanceDate index enforces that), upserted here.
const punchSchema = z.object({ action: z.enum(["IN", "OUT"]) });

essRouter.post(
  "/attendance/punch",
  asyncHandler(async (req, res) => {
    const { tenantSlug, employeeCode } = req.auth!;
    const { action } = punchSchema.parse(req.body);
    const now = new Date();
    const attendanceDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

    let row = await AttendanceModel.findOne({ tenantSlug, employeeCode, attendanceDate });

    if (action === "IN") {
      if (row?.checkInAt) throw new HttpError(400, "You have already punched in today");
      if (!row) {
        row = new AttendanceModel({ tenantSlug, employeeCode, attendanceDate, status: "PRESENT", checkInAt: now });
      } else {
        row.checkInAt = now;
        row.status = "PRESENT";
      }
    } else {
      if (!row?.checkInAt) throw new HttpError(400, "Please punch in before punching out");
      if (row.checkOutAt) throw new HttpError(400, "You have already punched out today");
      row.checkOutAt = now;
    }

    await row.save();
    await audit("ATTENDANCE_PUNCH", "Attendance", String(row._id), { tenantSlug, employeeCode, action });
    res.json({ data: serializeDocument(row) });
  })
);

// ── Leave (own records: view + apply) ──────────────────────────────
essRouter.get(
  "/leave",
  asyncHandler(async (req, res) => {
    const { tenantSlug, employeeCode } = req.auth!;
    const rows = await LeaveApplicationModel.find({ tenantSlug, employeeCode }).sort({ createdAt: -1 }).lean();
    res.json({ data: rows.map(serializeDocument) });
  })
);

// Dec 2026 -- own leave eligibility / taken / pending / balance (CL, PL, SL, LOP) for the year.
essRouter.get(
  "/leave/balance",
  asyncHandler(async (req, res) => {
    const { tenantSlug, employeeCode } = req.auth!;
    const y = Number(req.query.year);
    const year = Number.isInteger(y) && y > 2000 && y < 2100 ? y : new Date().getFullYear();
    const { myLeaveSummary } = await import("../utils/leave-entitlement.js");
    const data = await myLeaveSummary(tenantSlug!, employeeCode!, year);
    if (!data) throw new HttpError(404, "Employee not found");
    res.json({ data });
  })
);

essRouter.get(
  "/leave/types",
  asyncHandler(async (req, res) => {
    const { tenantSlug } = req.auth!;
    const rows = await LeaveTypeModel.find({ tenantSlug, status: "ACTIVE" }).sort({ leaveTypeDesc: 1 }).lean();
    res.json({ data: rows.map(serializeDocument) });
  })
);

// ── Comp-Off (Phase 2 item, own balance only) ──────────────────────
essRouter.get(
  "/comp-offs",
  asyncHandler(async (req, res) => {
    const { tenantSlug, employeeCode } = req.auth!;
    const rows = await CompOffModel.find({ tenantSlug, employeeCode }).sort({ createdAt: -1 }).lean();
    res.json({ data: rows.map(serializeDocument) });
  })
);

const leaveApplySchema = z.object({
  leaveType: z.string().min(1),
  fromDate: z.coerce.date(),
  toDate: z.coerce.date(),
  reason: z.string().optional(),
  // Phase 2 "Comp-Off" item: when set, this application spends the given
  // AVAILABLE CompOff credit (see comp-off.model.ts) instead of drawing
  // from a leave-type balance.
  compOffId: z.string().optional()
});

essRouter.post(
  "/leave",
  asyncHandler(async (req, res) => {
    const { tenantSlug, employeeCode } = req.auth!;
    const body = leaveApplySchema.parse(req.body);
    if (body.toDate < body.fromDate) throw new HttpError(400, "To Date cannot be before From Date");

    const days = Math.round((body.toDate.getTime() - body.fromDate.getTime()) / 86400000) + 1;
    // "Loss of Pay" / "LWP" leave types flow into the payroll LWP
    // deduction (see company.routes.ts POST /payroll/runs); every other
    // leave type is treated as paid.
    const isLWP = /loss of pay|lwp/i.test(body.leaveType);

    let compOff = null;
    if (body.compOffId) {
      compOff = await CompOffModel.findOne({ _id: body.compOffId, tenantSlug, employeeCode, status: "AVAILABLE" });
      if (!compOff) throw new HttpError(400, "This Comp-Off credit is not available to spend");
    }

    const row = await LeaveApplicationModel.create({
      tenantSlug,
      employeeCode,
      leaveType: body.leaveType,
      fromDate: body.fromDate,
      toDate: body.toDate,
      days,
      reason: body.reason ?? null,
      isLWP: compOff ? false : isLWP, // spending a Comp-Off credit is always paid time off
      isCompOff: !!compOff,
      compOffId: compOff ? compOff._id : null,
      status: "PENDING"
    });

    if (compOff) {
      compOff.status = "USED";
      compOff.usedInLeaveId = row._id;
      await compOff.save();
    }

    await audit("LEAVE_APPLIED", "LeaveApplication", String(row._id), { tenantSlug, employeeCode });
    res.status(201).json({ data: serializeDocument(row) });
  })
);

// ── Team leave approval (Dec 2026) ──────────────────────────────────
// Office staff managers (HR portal "Employee Login") approve / decline the leave of the people who report to them.
async function myTeam(tenantSlug: string, employeeCode: string) {
  return (await EmployeeModel.find({ tenantSlug, reportingManager: { $in: [employeeCode, employeeCode.toUpperCase()] }, status: "ACTIVE" }).select("employeeCode name designation territory").lean()) as any[];
}
essRouter.get(
  "/team-leave",
  asyncHandler(async (req, res) => {
    const { tenantSlug, employeeCode } = req.auth!;
    const team = await myTeam(tenantSlug!, employeeCode!);
    const byCode = new Map(team.map((t) => [t.employeeCode, t]));
    const rows = team.length ? ((await LeaveApplicationModel.find({ tenantSlug, employeeCode: { $in: team.map((t) => t.employeeCode) } }).sort({ createdAt: -1 }).limit(300).lean()) as any[]) : [];
    res.json({ data: { teamSize: team.length, leaves: rows.map((r) => ({ ...serializeDocument(r), employeeName: byCode.get(r.employeeCode)?.name ?? r.employeeCode, designation: byCode.get(r.employeeCode)?.designation ?? "" })) } });
  })
);
async function decideTeamLeave(req: any, action: "Approved" | "Rejected", reason?: string) {
  const { tenantSlug, employeeCode } = req.auth!;
  const me = (await EmployeeModel.findOne({ tenantSlug, employeeCode }).select("employeeCode name").lean()) as any;
  if (!me) throw new HttpError(404, "Employee record not found");
  const leave = await LeaveApplicationModel.findOne({ _id: req.params.id, tenantSlug });
  if (!leave) throw new HttpError(404, "Leave request not found");
  const member = await EmployeeModel.findOne({ tenantSlug, employeeCode: leave.employeeCode, reportingManager: { $in: [me.employeeCode, String(me.employeeCode).toUpperCase()] } }).lean();
  if (!member) throw new HttpError(403, "This leave request is not from your team");
  if (leave.status !== "PENDING") throw new HttpError(400, `This request is already ${String(leave.status).toLowerCase()}`);
  leave.status = action === "Approved" ? "APPROVED" : "REJECTED";
  (leave as any).approvedBy = me.employeeCode;
  (leave as any).approvedAt = new Date();
  if (action === "Rejected") (leave as any).rejectReason = reason ?? null;
  await leave.save();
  await audit(action === "Approved" ? "MANAGER_LEAVE_APPROVED" : "MANAGER_LEAVE_REJECTED", "LeaveApplication", String(leave._id), { tenantSlug, managerCode: me.employeeCode, via: "ess" });
  await afterManagerDecision({ tenantSlug: tenantSlug!, kind: "LEAVE", rec: leave, action, actor: managerActor(me), remarks: reason ?? "" });
  return (await LeaveApplicationModel.findById(leave._id).lean()) ?? leave;
}
essRouter.post("/team-leave/:id/approve", asyncHandler(async (req, res) => { res.json({ data: serializeDocument((await decideTeamLeave(req, "Approved")) as any) }); }));
essRouter.post("/team-leave/:id/reject", asyncHandler(async (req, res) => {
  const { reason } = z.object({ reason: z.string().optional() }).parse(req.body ?? {});
  res.json({ data: serializeDocument((await decideTeamLeave(req, "Rejected", reason)) as any) });
}));

// ── Payslips (own Payroll Run rows — Basic Tax Visibility included) ─
essRouter.get(
  "/payslips",
  asyncHandler(async (req, res) => {
    const { tenantSlug, employeeCode } = req.auth!;
    // An employee should only see a payslip once HR has moved past DRAFT —
    // DRAFT rows are still subject to change during HR's review.
    const rows = await PayrollRunModel.find({ tenantSlug, employeeCode, status: { $in: ["HR_APPROVED", "LOCKED"] } })
      .sort({ month: -1 })
      .lean();
    // Dec 2026 -- months HR put on "Employee View: Hold" in Payroll Overview are not shown yet.
    const held = new Set((await PayrollMonthModel.find({ tenantSlug, employeeViewHeld: true }, { month: 1 }).lean()).map((d: any) => d.month));
    res.json({ data: await withCtcParts(tenantSlug!, employeeCode!, rows.filter((r) => !held.has(r.month))) });
  })
);

essRouter.get(
  "/payslips/:id",
  asyncHandler(async (req, res) => {
    const { tenantSlug, employeeCode } = req.auth!;
    const row = await PayrollRunModel.findOne({ _id: req.params.id, tenantSlug, employeeCode, status: { $in: ["HR_APPROVED", "LOCKED"] } }).lean();
    if (!row || (await PayrollMonthModel.exists({ tenantSlug, month: row.month, employeeViewHeld: true }))) throw new HttpError(404, "Payslip not found");
    res.json({ data: (await withCtcParts(tenantSlug!, employeeCode!, [row]))[0] });
  })
);

// ── Loans (own records only) ───────────────────────────────────────
essRouter.get(
  "/loans",
  asyncHandler(async (req, res) => {
    const { tenantSlug, employeeCode } = req.auth!;
    const rows = await LoanModel.find({ tenantSlug, employeeCode }).sort({ createdAt: -1 }).lean();
    res.json({ data: rows.map(serializeDocument) });
  })
);
