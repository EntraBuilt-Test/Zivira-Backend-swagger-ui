// src/utils/payroll-rules-migration.ts
// Dec 2026 -- one-time update of every tenant's ACTIVE payroll rules to what HR asked for:
//  PF  = 12% of Basic, no wage ceiling
//  ESI = 0.75% (employee) when gross is up to 20,999; none above
//  PT  = slab amount every month; the 200 slab is 300 in February
// Runs once per rule document (dec2026RulesApplied flag). After this HR can still change them in Payroll Settings.
import { StatutoryRuleModel } from "../models/statutory-rule.model.js";

export async function applyDec2026PayrollRules(): Promise<number> {
  // .lean() + $set: the flag must really be written (a schema default would hide a missing field).
  const rules = (await StatutoryRuleModel.find({ status: "ACTIVE", dec2026RulesApplied: { $ne: true } }).lean()) as any[];
  let n = 0;
  for (const r of rules) {
    const slabs = (r.ptSlabs ?? []).map((s: any) => ({ minGross: s.minGross, maxGross: s.maxGross ?? null, amount: s.amount, februaryAmount: s.amount === 200 ? 300 : s.februaryAmount ?? null }));
    await StatutoryRuleModel.collection.updateOne({ _id: r._id }, { $set: {
      pfEnabled: true, pfEmployeeRate: 12, pfWageCeiling: 0,
      esiEnabled: true, esiEmployeeRate: 0.75, esiWageCeiling: 20999,
      ptEnabled: true,
      ptSlabs: slabs.length ? slabs : [{ minGross: 0, maxGross: 7500, amount: 0, februaryAmount: null }, { minGross: 7501, maxGross: 10000, amount: 175, februaryAmount: null }, { minGross: 10001, maxGross: null, amount: 200, februaryAmount: 300 }],
      dec2026RulesApplied: true
    } });
    n++;
  }
  return n;
}
