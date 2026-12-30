// Dec 2026 -- HR Employee Profile tabs like greytHR: Personal, Job, Pay & Benefits, Statutory.
// One document per employee. Core fields (name, email, phone, gender, DOB, joining date, designation,
// division, HQ, reporting manager) stay on the Employee record; everything else lives here.
// Each section is free-form (Mixed) so HR can add fields without a migration.
import mongoose, { Schema } from "mongoose";

const employeeProfileSchema = new Schema(
  {
    tenantSlug: { type: String, required: true, lowercase: true, trim: true, index: true },
    employeeCode: { type: String, required: true, trim: true },
    // Personal tab
    personal: { type: Schema.Types.Mixed, default: {} },      // title, nickname, bloodGroup, fatherName, placeOfBirth, countryOfOrigin, nationality, religion, physicallyChallenged, disabilityType, internationalEmployee, isDirector, hobby
    biometric: { type: Schema.Types.Mixed, default: {} },     // heightCm, weightKg, identificationMark
    marital: { type: Schema.Types.Mixed, default: {} },       // maritalStatus, spouseName, marriageDate
    address: { type: Schema.Types.Mixed, default: {} },       // permanent / present / emergency : { address, city, state, pincode, country, contactNumber }
    education: { type: [Schema.Types.Mixed], default: [] },   // { qualification, institute, startYear, endYear, grade, area, highest }
    family: { type: [Schema.Types.Mixed], default: [] },      // { name, relationship, dob, contactNumber, profession }
    references: { type: [Schema.Types.Mixed], default: [] },  // Referral Details: { name, relationship, contactNumber, email, occupation, address }
    // Job tab
    job: { type: Schema.Types.Mixed, default: {} },           // firstHireDate, confirmationDate, probationDays, noticeDays, employmentType, referredBy, department, location
    previousEmployment: { type: [Schema.Types.Mixed], default: [] }, // { company, designation, fromDate, toDate }
    background: { type: Schema.Types.Mixed, default: {} },    // verificationStatus, completedOn, agencyName, remarks
    // Pay & Benefits tab
    bank: { type: Schema.Types.Mixed, default: {} },          // accountHolderName, bankName, branch, accountNumber, ifsc, accountType, paymentType
    // Statutory tab
    statutory: { type: Schema.Types.Mixed, default: {} }      // esiCovered, esiNumber, pfCovered, uan, pfNumber, pfJoinDate, familyPfNo, epsMember, excessEpf, excessEps, lwfCovered, ptCovered, pan
  },
  { timestamps: true }
);
employeeProfileSchema.index({ tenantSlug: 1, employeeCode: 1 }, { unique: true });

export const EMPLOYEE_PROFILE_SECTIONS = ["personal", "biometric", "marital", "address", "education", "family", "references", "job", "previousEmployment", "background", "bank", "statutory"] as const;
export const EMPLOYEE_PROFILE_LISTS = new Set(["education", "family", "references", "previousEmployment"]);

export const EmployeeProfileModel = mongoose.model("EmployeeProfile", employeeProfileSchema, "employee_profiles");
