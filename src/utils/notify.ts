// src/utils/notify.ts
// Lightweight notification helper. Every notification below is best-effort
// and non-blocking for the caller — a notify failure must never fail the
// action that triggered it (approving a DCR still succeeds even if the
// email send throws).
//
// Two channels:
//  1. In-app: a targeted (or broadcast) Notice document each portal polls
//     via its own GET .../notices endpoint (field.routes.ts,
//     manager.routes.ts, company.routes.ts).
//  2. Email — tried in this order:
//       a) SendGrid (HTTPS API) if SENDGRID_API_KEY + SENDGRID_FROM_EMAIL
//          are configured — this is now the primary channel. Only needs a
//          verified *single sender* (no DNS/domain needed) and works from
//          Render's free tier since it's a plain HTTPS call, not SMTP.
//       b) Resend (HTTPS API) if RESEND_API_KEY is configured — kept as a
//          fallback, though Resend's unverified resend.dev domain can only
//          deliver to the Resend account's own email until a real domain
//          is verified there.
//       c) Gmail SMTP (nodemailer) if GMAIL_USER + GMAIL_APP_PASSWORD are
//          configured — tried LAST on purpose. Render's free web services
//          block outbound SMTP ports, so this will reliably time out
//          (ETIMEDOUT) rather than fail fast; it's kept only in case this
//          ever runs somewhere SMTP isn't blocked. Trying it last avoids
//          adding that timeout delay in front of a channel that actually
//          works.
//     If nothing is configured, this just logs, so callers can always
//     await sendEmail() without special-casing "email isn't set up" in
//     every route.

import nodemailer from "nodemailer";
import { NoticeModel } from "../models/notice.model.js";
import { MailLogModel } from "../models/mail-log.model.js";
import { EmployeeModel } from "../models/employee.model.js";

// New request item 2 — the HR portal's public login URL, sent in the
// personal-email onboarding link below. Overridable via env so a staging
// deploy can point at its own URL without a code change.
const ZIVIRA_HR_PORTAL_URL = process.env.ZIVIRA_HR_PORTAL_URL || "https://zivira-updated-hr.vercel.app/";

let gmailTransporter: ReturnType<typeof nodemailer.createTransport> | null = null;
function getGmailTransporter() {
  const user = process.env.GMAIL_USER;
  const pass = process.env.GMAIL_APP_PASSWORD;
  if (!user || !pass) return null;
  // Cache the transporter — nodemailer pools SMTP connections internally,
  // creating a fresh one per email would be wasteful under any real volume.
  if (!gmailTransporter) {
    gmailTransporter = nodemailer.createTransport({
      service: "gmail",
      auth: { user, pass }
    });
  }
  return gmailTransporter;
}

// Core email sender shared by every notify* helper below. Tries SendGrid,
// then Resend, then Gmail SMTP last (see the comment block above for why),
// then just logs.
type DeliverResult = { ok: boolean; channel?: string; error?: string };
async function deliverEmail(params: { to: string; toName?: string | null; subject: string; text: string }): Promise<DeliverResult> {
  const { to, toName, subject, text } = params;
  let lastError = "";
  const fromName = process.env.EMAIL_FROM_NAME ?? "Zivira Labs";

  // Dec 2026 -- Brevo (HTTPS API): free forever (300 mails/day), only needs a verified sender email. Tried first.
  const brevoKey = process.env.BREVO_API_KEY;
  const brevoFrom = process.env.BREVO_FROM_EMAIL;
  if (brevoKey && brevoFrom) {
    try {
      const response = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": brevoKey, "Content-Type": "application/json", accept: "application/json" },
        body: JSON.stringify({ sender: { email: brevoFrom, name: fromName }, to: [{ email: to, ...(toName ? { name: toName } : {}) }], subject, textContent: text })
      });
      if (response.ok) return { ok: true, channel: "brevo" };
      lastError = `Brevo ${response.status}: ${(await response.text()).slice(0, 300)}`;
      console.error("[Notify] Brevo email failed:", lastError);
    } catch (err) {
      lastError = `Brevo: ${err instanceof Error ? err.message : String(err)}`;
      console.error("[Notify] Brevo email error:", err);
    }
  }

  const sendGridKey = process.env.SENDGRID_API_KEY;
  const sendGridFrom = process.env.SENDGRID_FROM_EMAIL;
  if (sendGridKey && sendGridFrom) {
    try {
      const response = await fetch("https://api.sendgrid.com/v3/mail/send", {
        method: "POST",
        headers: { Authorization: `Bearer ${sendGridKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: to, name: toName ?? undefined }] }],
          from: { email: sendGridFrom, name: fromName },
          subject,
          content: [{ type: "text/plain", value: text }]
        })
      });
      if (response.ok) return { ok: true, channel: "sendgrid" };
      lastError = `SendGrid ${response.status}: ${(await response.text()).slice(0, 300)}`;
      console.error("[Notify] SendGrid email failed:", lastError);
      // Fall through to Resend/Gmail rather than silently dropping the
      // email — e.g. a not-yet-verified sender shouldn't lose the message
      // if another channel is available.
    } catch (err) {
      lastError = `SendGrid: ${err instanceof Error ? err.message : String(err)}`;
      console.error("[Notify] SendGrid email error:", err);
    }
  }

  const apiKey = process.env.RESEND_API_KEY;
  if (apiKey) {
    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: process.env.RESEND_FROM_EMAIL ?? "noreply@zivira-labs.com", to, subject, text })
      });
      if (response.ok) return { ok: true, channel: "resend" };
      lastError = `Resend ${response.status}: ${(await response.text()).slice(0, 300)}`;
      console.error("[Notify] Resend email failed:", lastError);
    } catch (err) {
      lastError = `Resend: ${err instanceof Error ? err.message : String(err)}`;
      console.error("[Notify] Resend email error:", err);
    }
  }

  const gmail = getGmailTransporter();
  if (gmail) {
    try {
      await gmail.sendMail({
        from: `"${fromName}" <${process.env.GMAIL_USER}>`,
        to,
        subject,
        text
      });
      return { ok: true, channel: "gmail-smtp" };
    } catch (err) {
      lastError = `Gmail SMTP: ${err instanceof Error ? err.message : String(err)}`;
      console.error("[Notify] Gmail SMTP send failed:", err);
    }
  }

  console.log(`[Notify] (email skipped — no SENDGRID_API_KEY/SENDGRID_FROM_EMAIL, GMAIL_USER/GMAIL_APP_PASSWORD, or RESEND_API_KEY configured) → ${toName ?? ""} <${to}>: ${subject} — ${text}`);
  return { ok: false, error: lastError || "No e-mail service is set up on the server (add BREVO_API_KEY + BREVO_FROM_EMAIL on Render)" };
}

// Every notify* helper goes through here: deliver, then record the outcome in MailLog (never throws).
async function sendEmail(params: { to: string; toName?: string | null; subject: string; text: string; mailType?: string; tenantSlug?: string | null; sentBy?: string }) {
  const result = await deliverEmail(params);
  try {
    let tenantSlug = params.tenantSlug || "";
    if (!tenantSlug) {
      const e: any = await EmployeeModel.findOne({ $or: [{ email: params.to.toLowerCase() }, { personalEmail: params.to.toLowerCase() }] }).lean();
      tenantSlug = e?.tenantSlug || "";
    }
    await MailLogModel.create({
      tenantSlug, to: params.to, toName: params.toName || "", subject: params.subject, mailType: params.mailType || "general",
      status: result.ok ? "sent" : "failed", channel: result.channel || "", error: result.ok ? "" : result.error || "", sentBy: params.sentBy || "system", sentAt: new Date()
    });
  } catch (err) { console.error("[Notify] mail log write failed:", err); }
  return result;
}

// Item 3 — generic cross-portal broadcast. Used wherever ONE change should
// be visible to a whole audience rather than one targeted person (e.g. every
// masters.routes.ts write — "if the admin changes some things, it must send
// a notification for the respected manager, hr, field repo"). audience
// "ALL" is picked up by both GET /field/notices and GET /manager/notices;
// HR shares the Admin portal's own login (COMPANY_ADMIN), so it already
// sees these via the pre-existing GET /company/activity audit feed and
// needs no separate broadcast here.
export async function broadcastNotice(params: {
  tenantSlug: string;
  audience: "ALL" | "MR" | "MANAGER" | "ADMIN";
  title: string;
  message: string;
  priority?: "NORMAL" | "URGENT";
}) {
  const { tenantSlug, audience, title, message, priority } = params;
  try {
    await NoticeModel.create({
      tenantSlug,
      title,
      message,
      audience,
      priority: priority ?? "NORMAL",
      postedBy: "system"
    });
  } catch (err) {
    console.error("[Notify] Failed to broadcast notice:", err);
  }
}

// Plain best-effort email to an employee (onboarding document
// approved/rejected, credentials, etc.) — same channel as notifyManager
// below, without the in-app Notice side-effect (the Notice model's audience
// enum is field-force specific and doesn't include a per-employee HR
// audience).
export async function notifyEmployeeEmail(params: {
  toEmail?: string | null;
  toName?: string | null;
  subject: string;
  message: string;
}) {
  const { toEmail, toName, subject, message } = params;
  if (!toEmail) {
    console.log(`[Notify] (no email on file) → ${toName ?? "employee"}: ${subject}`);
    return;
  }

  await sendEmail({
    to: toEmail,
    toName,
    mailType: "hr-notice",
    subject: `[Zivira HR] ${subject}`,
    text: `Hi ${toName ?? "there"},\n\n${message}\n\nLogin to the Zivira HR portal to view details.\n\nZivira Labs`
  });
}

// Item 2 — "once we click the trigger onboarding on the hr portal it must
// send an email for the respected gmail, the hr add while creating the add
// new employee." Sends the new EMPLOYEE-portal login credentials directly to
// the employee's own email on file (Employee Master's `email` field, set by
// HR when they created the employee) rather than requiring HR to relay them
// manually — see the trigger-mail route in company.routes.ts.
export async function notifyOnboardingCredentials(params: {
  toEmail?: string | null;
  toName?: string | null;
  username: string;
  tempPassword: string;
}) {
  const { toEmail, toName, username, tempPassword } = params;
  if (!toEmail) {
    console.log(`[Notify] (no email on file — cannot send onboarding mail) → ${toName ?? username}`);
    return;
  }

  await sendEmail({
    to: toEmail,
    toName,
    mailType: "onboarding-credentials",
    subject: "[Zivira HR] Welcome — complete your onboarding",
    text:
      `Hi ${toName ?? "there"},\n\n` +
      `HR has generated your onboarding on the Zivira Employee portal. Use the credentials below to log in and complete your onboarding form:\n\n` +
      `Username: ${username}\n` +
      `Temporary Password: ${tempPassword}\n\n` +
      `You'll be asked to set your own password on first login. Please complete your onboarding at the earliest.\n\n` +
      `Zivira Labs`
  });
}

// Dec 2026 -- onboarding now happens inside the employee's own app (Field app for BE/MR, Manager app for
// ABM and above). One mail with the app link + username + temporary password; returns the REAL delivery
// result so HR sees if the mail failed (and why) instead of "sent".
export async function notifyAppOnboarding(params: {
  toEmail?: string | null; toName?: string | null; username: string; tempPassword: string; appName: string; appUrl: string; tenantSlug?: string | null;
}): Promise<{ ok: boolean; error?: string; to?: string }> {
  const { toEmail, toName, username, tempPassword, appName, appUrl } = params;
  if (!toEmail) return { ok: false, error: "No Email ID on file for this employee" };
  const r = await sendEmail({
    to: toEmail, toName, tenantSlug: params.tenantSlug, mailType: "onboarding-credentials",
    subject: "Welcome to Zivira Labs - your login and onboarding",
    text:
      `Hi ${toName ?? "there"},\n\n` +
      `Welcome to Zivira Labs! Please open the ${appName} and log in with:\n\n` +
      `Link: ${appUrl}\n` +
      `Username: ${username}\n` +
      `Temporary Password: ${tempPassword}\n\n` +
      `On first login you will:\n` +
      `1. Set your own password\n` +
      `2. Fill your onboarding details (personal, address, education, bank, PF) and upload your documents\n\n` +
      `You can start using the app after you submit the onboarding form.\n\n` +
      `Zivira Labs HR`
  });
  return { ok: r.ok, error: r.ok ? undefined : r.error, to: toEmail };
}

// New request item 2 — "on the hr portal create a new text tab with the
// name of personal email. once the hr saved and click the trigger
// onboarding, then immediately the personal email must be send with the
// link: https://zivira-hr.vercel.app/, and the new employee code + temp
// password." A SEPARATE send, alongside notifyOnboardingCredentials above
// (which still goes to the official `email` field) — this one targets the
// employee's personal address on file (`personalEmail`) and always
// includes the portal link + the human-readable employee code, matching
// the exact wording HR asked for. Additive only: trigger-mail keeps
// sending the existing official-email message unchanged; this fires only
// when a personalEmail is on file.
export async function notifyPersonalOnboardingLink(params: {
  toEmail?: string | null;
  toName?: string | null;
  employeeCode: string;
  tempPassword: string;
}) {
  const { toEmail, toName, employeeCode, tempPassword } = params;
  if (!toEmail) {
    console.log(`[Notify] (no personal email on file — skipping personal onboarding mail) → ${toName ?? employeeCode}`);
    return;
  }

  await sendEmail({
    to: toEmail,
    toName,
    mailType: "onboarding-link",
    subject: "[Zivira HR] Welcome — your Zivira HR portal login",
    text:
      `Hi ${toName ?? "there"},\n\n` +
      `HR has generated your onboarding on the Zivira Employee portal. Log in here:\n\n` +
      `${ZIVIRA_HR_PORTAL_URL}\n\n` +
      `Employee Code: ${employeeCode}\n` +
      `Temporary Password: ${tempPassword}\n\n` +
      `You'll be asked to set your own password on first login. Please complete your onboarding at the earliest.\n\n` +
      `Zivira Labs`
  });
}

// Item 1 (field-force notification system) — used by manager.routes.ts
// whenever a manager takes an action that affects one specific field rep's
// own record (DCR approve/reject, Tour Plan approve/reject/void/reassign,
// Expense Claim approve/reject). Mirrors notifyManager's shape: an in-app
// Notice the field rep's portal can poll (GET /field/notices), targeted via
// audience "MR" + targetEmployeeCode, plus the same best-effort email
// channel already used for onboarding document notices.
export async function notifyFieldRep(params: {
  tenantSlug: string;
  employeeCode: string;
  employeeEmail?: string | null;
  employeeName?: string | null;
  title: string;
  message: string;
}) {
  const { tenantSlug, employeeCode, employeeEmail, employeeName, title, message } = params;

  try {
    await NoticeModel.create({
      tenantSlug,
      title,
      message,
      audience: "MR",
      priority: "NORMAL",
      postedBy: "system",
      targetEmployeeCode: employeeCode
    });
  } catch (err) {
    console.error("[Notify] Failed to create in-app notice for field rep:", err);
  }

  await notifyEmployeeEmail({ toEmail: employeeEmail, toName: employeeName, subject: title, message });
}

export async function notifyManager(params: {
  tenantSlug: string;
  managerEmployeeCode: string;
  managerEmail?: string | null;
  managerName?: string | null;
  title: string;
  message: string;
}) {
  const { tenantSlug, managerEmployeeCode, managerEmail, managerName, title, message } = params;

  try {
    await NoticeModel.create({
      tenantSlug,
      title,
      message,
      audience: "MANAGER",
      priority: "URGENT",
      postedBy: "system",
      targetEmployeeCode: managerEmployeeCode
    });
  } catch (err) {
    console.error("[Notify] Failed to create in-app notice:", err);
  }

  if (!managerEmail) return;

  await sendEmail({
    to: managerEmail,
    toName: managerName,
    mailType: "manager-notice",
    subject: `[Zivira] ${title}`,
    text: `Hi ${managerName ?? managerEmployeeCode},\n\n${message}\n\nLogin at your Manager portal to view details.\n\nZivira Labs`
  });
}
