import mongoose, { Schema } from "mongoose";

const employeeSchema = new Schema(
  {
    tenantSlug: { type: String, required: true, lowercase: true, trim: true, index: true },
    name: { type: String, required: true, trim: true },
    employeeCode: { type: String, required: true, trim: true },
    designation: { type: String, required: true, trim: true },
    division: { type: String, required: true, trim: true },
    reportingManager: { type: String, trim: true },
    territory: { type: String, required: true, trim: true },
    role: {
      type: String,
      enum: ["NBH", "BH", "RBM", "ZBM", "ABM", "SR_MR", "MR", "OTHER"],
      required: true,
      index: true
    },
    dob: { type: Date, default: null },
    email: { type: String, trim: true, lowercase: true, default: null },
    // Item 2 — a SEPARATE personal/gmail address (distinct from `email`
    // above, which is the employee's official/work email already used by
    // notifyOnboardingCredentials). Trigger Onboarding sends the Zivira HR
    // portal link + employee code + temp password here as well, so the
    // employee always gets their login details even if the official email
    // inbox isn't set up yet.
    personalEmail: { type: String, trim: true, lowercase: true, default: null },
    phone: { type: String, trim: true, default: null },
    secondaryPhone: { type: String, trim: true, default: null },
    gender: { type: String, trim: true, default: null },
    department: { type: String, trim: true, default: null },
    // Probation / Trainee / Confirmed (Add Employee form). Not the same as `status`.
    employmentStatus: { type: String, enum: ["PROBATION", "TRAINEE", "CONFIRMED", null], default: null },
    joinDate: { type: Date, default: null },
    address1: { type: String, trim: true, default: null },
    landmark: { type: String, trim: true, default: null },
    location: { type: String, trim: true, default: null },
    city: { type: String, trim: true, default: null },
    state: { type: String, trim: true, default: null },
    country: { type: String, trim: true, default: null },
    postalCode: { type: String, trim: true, default: null },
    l1Division: { type: String, trim: true, default: null },
    l1Role: { type: String, trim: true, default: null },
    drivingLicense: { type: String, trim: true, default: null },
    status: { type: String, enum: ["ACTIVE", "INACTIVE"], default: "ACTIVE", index: true },
    // Round 46 -- resignation / separation tracking for Resigned User Status
    // and Join/Left Details. leftDate = last working/separation date;
    // deactivatedAt = when the ID was switched off (set automatically on the
    // ACTIVE -> INACTIVE transition). sfCode = legacy "Saneforce code".
    leftDate: { type: Date, default: null },
    // Dec 2026 -- "Replace with new joiner": the new person who took this (inactive) employee's position, and the reverse link.
    replacedByCode: { type: String, trim: true, default: null },
    // Dec 2026 -- office staff / senior managers who use NO app: their login is the HR portal's
    // "Employee Login" (portal EMPLOYEE) - only to see onboarding details and payslips.
    officeStaff: { type: Boolean },
    // Dec 2026 -- date the current reporting manager took effect (greytHR "Effective Date").
    reportingManagerSince: { type: Date, default: null },
    // Dec 2026 -- shown in the Organogram under this VACANT post (OrgVacancy _id). reportingManager stays the
    // post's manager (the next manager up) until the post is filled.
    vacantPostId: { type: String, default: null },
    replacesEmployeeCode: { type: String, trim: true, default: null },
    deactivatedAt: { type: Date, default: null },
    sfCode: { type: String, trim: true, default: null },
    // Round 60 -- manager stubs auto-created by the Salesforce upload for a manager NAME that has no employee record.
    // codePending = the real employee code is not known yet (placeholder MGR-PENDING-NNN). Links to a stub are stored
    // as reportingManager = its code, so completing the stub renames the code AND rewrites every reportingManager that
    // pointed at the old code in one step (see utils/manager-stubs.ts renameEmployeeCode).
    codePending: { type: Boolean, default: false, index: true },
    autoCreatedSource: { type: String, trim: true, default: null },
  },
  { timestamps: true }
);

employeeSchema.index({ tenantSlug: 1, employeeCode: 1 }, { unique: true });
// Round 48 Part C -- org-tree walks (reportingManager) and role/status filters.
employeeSchema.index({ tenantSlug: 1, reportingManager: 1 });
employeeSchema.index({ tenantSlug: 1, status: 1, role: 1 });

export const EmployeeModel = mongoose.model("Employee", employeeSchema);
