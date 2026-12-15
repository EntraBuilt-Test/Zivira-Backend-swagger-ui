// Open (VACANT) posts shown in the HR Organogram as empty cards, e.g.
// "VACANT ABM - INDORE" under its manager. Loaded by the Reporting Managers
// upload (rows with Employee Code = VACANT) or added / removed in the
// Organogram. Used by the Headcount tab (Allocated = Present + Vacant).
import mongoose, { Schema } from "mongoose";

const orgVacancySchema = new Schema(
  {
    tenantSlug: { type: String, required: true, lowercase: true, trim: true, index: true },
    designation: { type: String, required: true, trim: true },   // BE / ABM / RBM / ZBM / SM ...
    division: { type: String, trim: true, default: "" },
    hq: { type: String, trim: true, default: "" },
    state: { type: String, trim: true, default: "" },
    managerCode: { type: String, trim: true, default: null },    // the post reports to this employee
    note: { type: String, trim: true, default: "" }
  },
  { timestamps: true }
);

export const OrgVacancyModel = mongoose.model("OrgVacancy", orgVacancySchema, "org_vacancies");
