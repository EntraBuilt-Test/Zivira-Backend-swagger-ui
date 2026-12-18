import mongoose, { Schema } from "mongoose";

const attendanceSchema = new Schema(
  {
    tenantSlug: { type: String, required: true, lowercase: true, trim: true, index: true },
    employeeCode: { type: String, required: true, trim: true, index: true },
    attendanceDate: { type: Date, required: true, index: true },
    status: { type: String, enum: ["PRESENT", "ABSENT", "LEAVE"], default: "PRESENT", index: true },
    checkInAt: { type: Date },
    checkOutAt: { type: Date },
    workTypeCode: { type: String, default: null }, // Round 41 item 7
    // Dec 2026 -- payroll testing: rows made by "Create test attendance" carry the batch id so
    // "Remove test data" deletes only them (real punches never have it).
    testBatch: { type: String, default: null, index: true }
  },
  { timestamps: true }
);

attendanceSchema.index({ tenantSlug: 1, employeeCode: 1, attendanceDate: 1 }, { unique: true });

export const AttendanceModel = mongoose.model("Attendance", attendanceSchema);
