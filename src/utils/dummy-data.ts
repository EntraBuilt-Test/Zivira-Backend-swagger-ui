// src/utils/dummy-data.ts
// Dec 2026 -- HR Options > Remove Dummy Data. The demo / test employees that were added before the real
// data (codes like MR-001, ABM-001, TES_57 - anything that is not the real "E0001" style) and every record
// stored under their code (attendance, DCRs, leave, payroll, onboarding, profile, login ...).
// findDummyEmployees = list only. removeDummyEmployees = delete only the codes HR ticked, and only if they
// are still not E-style codes. Audit logs are kept. Real employees who reported to a dummy manager are
// left with no manager (shown in Unassigned in the Organogram).
import mongoose from "mongoose";
import { EmployeeModel } from "../models/employee.model.js";
import { UserModel } from "../models/user.model.js";
import { OrgVacancyModel } from "../models/org-vacancy.model.js";
import { clearCache } from "./ttl-cache.js";

export const REAL_CODE = /^E\d{3,5}$/i;
const SKIP = (name: string) => name.startsWith("system.") || /audit/i.test(name) || name === "employees" || name === "users";

async function collectionNames() {
  const db = mongoose.connection.db!;
  return (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name).filter((n) => !SKIP(n));
}
const scopeOf = (tenantSlug: string) => ({ $or: [{ tenantSlug }, { tenantSlug: { $exists: false } }] });

export async function findDummyEmployees(tenantSlug: string) {
  const all = (await EmployeeModel.find({ tenantSlug }).select("employeeCode name designation territory division status reportingManager codePending createdAt").lean()) as any[];
  const dummy = all.filter((e) => !REAL_CODE.test(String(e.employeeCode || "").trim()));
  const codes = dummy.map((e) => String(e.employeeCode));
  const records = new Map<string, number>(codes.map((c) => [c, 0]));
  // record counts are only a guide: 10 collections at a time, max 2.5 s each, whole count stops after ~12 s
  let partial = false;
  if (codes.length) {
    const db = mongoose.connection.db!;
    const names = await collectionNames();
    const until = Date.now() + 12000;
    const one = async (name: string) => {
      if (Date.now() > until) { partial = true; return; }
      try {
        const rows = await db.collection(name).aggregate([{ $match: { employeeCode: { $in: codes } } }, { $group: { _id: "$employeeCode", n: { $sum: 1 } } }], { maxTimeMS: 2500 }).toArray();
        for (const r of rows) records.set(String(r._id), (records.get(String(r._id)) || 0) + Number(r.n || 0));
      } catch { partial = true; }
    };
    for (let i = 0; i < names.length; i += 10) await Promise.all(names.slice(i, i + 10).map(one));
  }
  const dummySet = new Set(codes.map((c) => c.toUpperCase()));
  const realUnder = all.filter((e) => REAL_CODE.test(String(e.employeeCode || "")) && dummySet.has(String(e.reportingManager || "").toUpperCase()));
  return {
    employees: dummy.map((e) => ({ employeeCode: e.employeeCode, name: e.name, designation: e.designation, territory: e.territory, division: e.division, status: e.status, codePending: !!e.codePending, reportingManager: e.reportingManager || null, records: records.get(String(e.employeeCode)) || 0 })),
    countsPartial: partial,
    realEmployeesUnderThem: realUnder.map((e) => ({ employeeCode: e.employeeCode, name: e.name, reportingManager: e.reportingManager }))
  };
}

export async function removeDummyEmployees(tenantSlug: string, codesIn: string[]) {
  const all = (await EmployeeModel.find({ tenantSlug }).select("employeeCode").lean()) as any[];
  const allowed = new Map(all.filter((e) => !REAL_CODE.test(String(e.employeeCode || "").trim())).map((e) => [String(e.employeeCode).toUpperCase(), String(e.employeeCode)]));
  const codes = Array.from(new Set(codesIn.map((c) => String(c).trim().toUpperCase()))).filter((c) => allowed.has(c)).map((c) => allowed.get(c)!);
  if (!codes.length) throw new Error("Nothing to remove - pick dummy employees from the list.");
  if (codes.some((c) => REAL_CODE.test(c))) throw new Error("Real employee codes (E0001 style) cannot be removed here.");
  const variants = Array.from(new Set(codes.flatMap((c) => [c, c.toUpperCase(), c.toLowerCase()])));
  const db = mongoose.connection.db!;
  const removed: { collection: string; records: number }[] = [];
  const names = await collectionNames();
  for (let i = 0; i < names.length; i += 8) {
    await Promise.all(names.slice(i, i + 8).map(async (name) => {
      const r = await db.collection(name).deleteMany({ $and: [{ employeeCode: { $in: variants } }, scopeOf(tenantSlug)] });
      if (r.deletedCount) removed.push({ collection: name, records: r.deletedCount });
    }));
  }
  const logins = await UserModel.deleteMany({ $or: [{ tenantSlug, employeeCode: { $in: variants } }, { tenantSlug, username: { $in: codes.map((c) => c.toLowerCase()) } }] } as any);
  if (logins.deletedCount) removed.push({ collection: "users (logins)", records: logins.deletedCount });
  const unlinked = await EmployeeModel.updateMany({ tenantSlug, reportingManager: { $in: variants } }, { $set: { reportingManager: null } });
  await OrgVacancyModel.updateMany({ tenantSlug, managerCode: { $in: variants } }, { $set: { managerCode: null } });
  const emps = await EmployeeModel.deleteMany({ tenantSlug, employeeCode: { $in: variants } });
  removed.unshift({ collection: "employees", records: emps.deletedCount });
  try { clearCache(); } catch { /* ignore */ }
  return { codes, removed, total: removed.reduce((n, r) => n + r.records, 0), realEmployeesUnlinked: unlinked.modifiedCount };
}
