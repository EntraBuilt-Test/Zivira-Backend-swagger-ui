// src/utils/change-employee-code.ts
// Dec 2026 -- HR Options > Change Employee Code. Moves EVERYTHING of one employee from an old code to a new
// code: the employee record, the login (username + employeeCode), team links (reportingManager), vacancies,
// and every record in every collection that stores the code (attendance, DCRs, leave, payroll, CTC, salary,
// onboarding, chemists, despatches, targets, masters ...). Only fields whose value is EXACTLY the old code
// are changed. dryRun = count only, change nothing.
import mongoose from "mongoose";
import { EmployeeModel } from "../models/employee.model.js";
import { UserModel } from "../models/user.model.js";
import { clearCache } from "./ttl-cache.js";

const CODE_FIELDS = [
  "employeeCode", "reportingManager", "managerCode", "replacedByCode", "replacesEmployeeCode",
  "toEmployeeCode", "fromEmployeeCode", "targetEmployeeCode", "mappedEmployeeCode",
  "assignedToEmployeeCode", "assignedByEmployeeCode", "empCode", "employeeId", "managerApprovedBy", "approverCode"
];
// arrays of { employeeCode } inside a document
const ARRAY_FIELDS = ["stopSalary", "lopOverrides"];

export async function changeEmployeeCode(tenantSlug: string, oldCodeIn: string, newCodeIn: string, opts: { dryRun?: boolean } = {}) {
  const oldCode = oldCodeIn.trim().toUpperCase();
  const newCode = newCodeIn.trim().toUpperCase();
  if (!/^[A-Z0-9-]{2,20}$/.test(newCode)) throw new Error("New code may only have letters, numbers and - (2-20 characters)");
  if (oldCode === newCode) throw new Error("The new code is the same as the old one");
  const emp = (await EmployeeModel.findOne({ tenantSlug, employeeCode: { $in: [oldCode, oldCodeIn.trim()] } }).lean()) as any;
  if (!emp) throw new Error(`Employee ${oldCode} not found`);
  const realOld = String(emp.employeeCode);
  if (await EmployeeModel.exists({ tenantSlug, employeeCode: { $in: [newCode, newCode.toLowerCase()] } })) throw new Error(`Employee code ${newCode} is already used by another employee`);
  const loginClash = await UserModel.findOne({ username: newCode.toLowerCase() }).select("employeeCode tenantSlug").lean() as any;
  if (loginClash) throw new Error(`A login with username ${newCode.toLowerCase()} already exists`);

  const db = mongoose.connection.db!;
  const cols = await db.listCollections({}, { nameOnly: true }).toArray();
  const counts: { collection: string; field: string; records: number }[] = [];
  const olds = Array.from(new Set([realOld, oldCode]));
  const scope = { $or: [{ tenantSlug }, { tenantSlug: { $exists: false } }] };
  const anyField = { $or: [...CODE_FIELDS.map((f) => ({ [f]: { $in: olds } })), ...ARRAY_FIELDS.map((a) => ({ [`${a}.employeeCode`]: { $in: olds } }))] };
  const names = cols.map((c) => c.name).filter((n) => !n.startsWith("system."));
  // one quick "is there anything?" question per collection, 8 at a time; per-field work only where something matched
  async function doCollection(name: string) {
    const coll = db.collection(name);
    const hit = await coll.findOne({ $and: [anyField, scope] }, { projection: { _id: 1 } });
    if (!hit) return;
    for (const f of CODE_FIELDS) {
      const q = { $and: [{ [f]: { $in: olds } }, scope] };
      const n = await coll.countDocuments(q);
      if (!n) continue;
      counts.push({ collection: name, field: f, records: n });
      if (!opts.dryRun) await coll.updateMany(q, { $set: { [f]: newCode } });
    }
    for (const a of ARRAY_FIELDS) {
      const q = { $and: [{ [`${a}.employeeCode`]: { $in: olds } }, scope] };
      const n = await coll.countDocuments(q);
      if (!n) continue;
      counts.push({ collection: name, field: `${a}[].employeeCode`, records: n });
      if (!opts.dryRun) await coll.updateMany(q, { $set: { [`${a}.$[x].employeeCode`]: newCode } }, { arrayFilters: [{ "x.employeeCode": { $in: olds } }] });
    }
  }
  for (let i = 0; i < names.length; i += 8) await Promise.all(names.slice(i, i + 8).map(doCollection));
  counts.sort((x, y) => x.collection.localeCompare(y.collection));
  // the login: username is the lower-case code
  const login = await UserModel.findOne({ $or: [{ username: realOld.toLowerCase() }, { tenantSlug, employeeCode: { $in: olds } }] }).select("_id username").lean() as any;
  if (login) {
    counts.push({ collection: "users (login)", field: "username", records: 1 });
    if (!opts.dryRun) await UserModel.updateOne({ _id: login._id }, { $set: { username: newCode.toLowerCase(), employeeCode: newCode } });
  }
  if (!opts.dryRun) clearCache();
  return { employee: { name: emp.name, oldCode: realOld, newCode }, dryRun: Boolean(opts.dryRun), total: counts.reduce((s, c) => s + c.records, 0), counts };
}
