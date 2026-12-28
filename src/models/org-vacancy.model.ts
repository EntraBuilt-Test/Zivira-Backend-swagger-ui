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
    note: { type: String, trim: true, default: "" },
    // Dec 2026 -- people can sit UNDER a vacant post (Employee.vacantPostId = this _id). They really report to
    // managerCode (the next manager up) until someone fills the post; then they report to the new person.
    postId: { type: String, trim: true, uppercase: true, default: "" },     // short label used in the upload file (e.g. V-JAIPUR-ABM)
    parentVacancyId: { type: String, default: null }                     // a vacant post that sits under another vacant post
  },
  { timestamps: true }
);

export const OrgVacancyModel = mongoose.model("OrgVacancy", orgVacancySchema, "org_vacancies");
