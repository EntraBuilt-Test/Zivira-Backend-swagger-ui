import bcrypt from "bcryptjs";
import { UserModel } from "../models/user.model.js";
import { EmployeeModel } from "../models/employee.model.js";

// Standing login-credential convention for every employee's Field/Manager
// portal account, per direct instruction: Username = the employee's own
// Employee Code (lowercased, matching UserModel's `lowercase: true` schema
// option), Password = this fixed value for every employee, current and
// future. This is NOT a "recovered" password shown from a hash — it's a
// known convention applied the same way at account-creation time, which is
// why the Vacant MR Login - Access screen can safely pre-fill it without
// ever reading anyone's actual stored passwordHash (those stay one-way
// bcrypt hashes, exactly like every other password in this system).
// Changed 30 Nov 2026 from "Zivirachennai" to "password" (client request).
export const DEFAULT_EMPLOYEE_PASSWORD = "password";
// Earlier standard passwords. Accounts still on one of these are moved to the
// new standard once (see migrateLegacyDefaultPasswords); accounts whose owner
// changed their own password are left alone.
export const LEGACY_DEFAULT_PASSWORDS = ["Zivirachennai"];

let cachedHash: string | null = null;
async function defaultPasswordHash(): Promise<string> {
  if (!cachedHash) cachedHash = await bcrypt.hash(DEFAULT_EMPLOYEE_PASSWORD, 12);
  return cachedHash;
}

// Managers (per PRD 8.1 / MANAGER_ROLES elsewhere) still log in through the
// same portal value as field reps — the Manager vs Field app is told apart
// by `role`, not by a distinct `portal` enum value — so every employee
// account here is portal: "FIELD_FORCE", matching the existing convention
// used across auth.routes.ts, masters-actions.routes.ts and exact-10.ts.
// EmployeeModel's role enum includes "OTHER" (for a role UserModel's own
// enum doesn't recognize as a portal role) — map that to UserModel's
// "EMPLOYEE" so this never fails validation for an otherwise-normal
// employee record; every other role passes through unchanged.
const USER_ROLE_ENUM = new Set([
  "SUPER_ADMIN", "COMPANY_ADMIN", "NBH", "BH", "RBM", "ZBM", "ABM", "SR_MR", "MR", "EMPLOYEE"
]);
function toUserRole(role: string): string {
  return USER_ROLE_ENUM.has(role) ? role : "EMPLOYEE";
}

export async function ensureEmployeeLoginAccount(employee: {
  employeeCode: string;
  name: string;
  role: string;
  tenantSlug: string;
}) {
  // Office staff log in through the HR portal Employee Login, never the Field / Manager app.
  const flag = (await EmployeeModel.findOne({ tenantSlug: employee.tenantSlug, employeeCode: employee.employeeCode }).select("officeStaff").lean()) as any;
  if (flag?.officeStaff) { await setOfficeStaffLogin(employee, true, { forceChange: false }); return; }
  const passwordHash = await defaultPasswordHash();
  await UserModel.updateOne(
    { username: employee.employeeCode.toLowerCase() },
    {
      $set: {
        username: employee.employeeCode.toLowerCase(),
        // BUG FIX: this field was missing from the upsert entirely. Every
        // caller that looks the account back up afterwards — Vacant MR
        // Login, Change Password — queries UserModel by `employeeCode`
        // (not `username`), so an account upserted without this field set
        // could never be found again by that query: the upsert would
        // "succeed" and then the very next findOne({ employeeCode }) would
        // still come back empty, reproducing the exact same "no login
        // account" error this function exists to eliminate.
        employeeCode: employee.employeeCode,
        passwordHash,
        displayName: employee.name,
        role: toUserRole(employee.role),
        portal: "FIELD_FORCE",
        tenantSlug: employee.tenantSlug,
        active: true
      }
    },
    { upsert: true }
  );
}

// Applies the standing convention above to every employee already in the
// database for a tenant (not just a fixed seed list) — this is what backs
// the "ensure credentials for ALL current employees" requirement, and what
// the new employee-creation hook above keeps up to date for anyone added
// after this runs.
export async function ensureAllEmployeeCredentials(tenantSlug: string) {
  const { EmployeeModel } = await import("../models/employee.model.js");
  const employees = await EmployeeModel.find({ tenantSlug }).lean();
  let count = 0;
  const failed: { employeeCode: string; error: string }[] = [];
  // One employee's write failing (a bad/legacy role value, a missing
  // field) must never stop every OTHER employee's account from being
  // created — the earlier version aborted the whole loop on the first
  // error, which is exactly the kind of bug that silently leaves most
  // employees with no login account at all.
  for (const e of employees) {
    if (!e.employeeCode || !e.name || !e.role) continue;
    try {
      await ensureEmployeeLoginAccount({
        employeeCode: e.employeeCode,
        name: e.name,
        role: e.role,
        tenantSlug
      });
      count += 1;
    } catch (err) {
      failed.push({ employeeCode: e.employeeCode, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { count, failed };
}

// One-time (idempotent) move of employee logins still on an old standard
// password to the current DEFAULT_EMPLOYEE_PASSWORD. Only Field/Manager
// (FIELD_FORCE) and ESS (EMPLOYEE) logins -- never admin accounts. Accounts
// created in one process share one cached hash string, so each DISTINCT hash
// is bcrypt-checked once (cheap even with hundreds of users).
export async function migrateLegacyDefaultPasswords(): Promise<number> {
  const users = await UserModel.find({ portal: { $in: ["FIELD_FORCE", "EMPLOYEE"] } }).select("_id passwordHash").lean() as Array<{ _id: unknown; passwordHash?: string }>;
  const byHash = new Map<string, unknown[]>();
  for (const u of users) {
    if (!u.passwordHash) continue;
    const list = byHash.get(u.passwordHash) ?? [];
    list.push(u._id);
    byHash.set(u.passwordHash, list);
  }
  const ids: unknown[] = [];
  for (const [hash, list] of byHash) {
    let legacy = false;
    for (const pw of LEGACY_DEFAULT_PASSWORDS) if (await bcrypt.compare(pw, hash)) { legacy = true; break; }
    if (legacy) ids.push(...list);
  }
  if (!ids.length) return 0;
  const newHash = await defaultPasswordHash();
  const r = await UserModel.updateMany({ _id: { $in: ids } }, { $set: { passwordHash: newHash } });
  return r.modifiedCount ?? ids.length;
}


// Dec 2026 -- office staff login (HR portal "Employee Login", portal EMPLOYEE). Same username (the code) and the
// standard password; on enable they must set their own password at first login. Disabling turns the account
// back into a normal Field / Manager login (call after clearing the officeStaff flag).
export async function setOfficeStaffLogin(
  employee: { employeeCode: string; name: string; role: string; tenantSlug: string },
  enabled: boolean,
  opts: { forceChange?: boolean } = {}
) {
  if (!enabled) { await ensureEmployeeLoginAccount(employee); return; }
  const username = employee.employeeCode.toLowerCase();
  const passwordHash = await defaultPasswordHash();
  await UserModel.updateOne(
    { username },
    {
      $set: {
        username, employeeCode: employee.employeeCode, passwordHash, displayName: employee.name,
        role: "EMPLOYEE", portal: "EMPLOYEE", tenantSlug: employee.tenantSlug, active: true,
        ...(opts.forceChange === false ? {} : { mustChangePassword: true })
      }
    },
    { upsert: true }
  );
}

// One-time: the office staff list HR gave on 16 Dec 2026 (code + first word of the name as a safety check).
// Only employees never set before (officeStaff missing) are touched, so HR's later on/off choices stay.
const OFFICE_STAFF_16_DEC: [string, string][] = [
  ["E0001", "PT"], ["E0036", "CATHERINE"], ["E0003", "PRASHANTH"], ["E0107", "JENITHA"], ["E0291", "KRINALI"],
  ["E0285", "ASHWINI"], ["E0284", "TANVI"], ["E0374", "VARSHA"], ["E0273", "PANDIYA"], ["E0352", "BALAIAH"],
  ["E0131", "LAVANYA"], ["E0080", "RAJESH"], ["E0149", "SATHISH"], ["E0432", "VIMAL"], ["E0433", "AJAY"], ["E0415", "ANUSH"],
  ["E0002", "ADITI"], ["E0181", "DILIP"], ["E0076", "SUSHANT"], ["E0150", "JIGNA"], ["E0172", "ANKESH"], ["E0019", "SANKARA"]
];
export async function migrateOfficeStaff(): Promise<number> {
  let n = 0;
  for (const [code, first] of OFFICE_STAFF_16_DEC) {
    const emps = (await EmployeeModel.find({ employeeCode: code, officeStaff: { $exists: false } }).lean()) as any[];
    for (const e of emps) {
      if (!String(e.name || "").trim().toUpperCase().startsWith(first)) continue;
      await EmployeeModel.updateOne({ _id: e._id }, { $set: { officeStaff: true } });
      if (e.status === "ACTIVE") await setOfficeStaffLogin({ employeeCode: e.employeeCode, name: e.name, role: e.role, tenantSlug: e.tenantSlug }, true);
      n++;
    }
  }
  return n;
}
