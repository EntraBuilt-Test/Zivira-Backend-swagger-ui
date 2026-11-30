// Photos the field rep attaches when a Sample / Input parcel arrives with
// problems: DAMAGED = photo of the damaged items, BILL = the bill / courier
// slip image for missing items. Kept out of the dispatch document so a few
// photos can never push it near MongoDB's 16 MB document limit.
import mongoose, { Schema } from "mongoose";

const dispatchIssuePhotoSchema = new Schema(
  {
    tenantSlug: { type: String, required: true, lowercase: true, trim: true, index: true },
    dispatchId: { type: String, required: true, index: true },
    employeeCode: { type: String, required: true, trim: true },
    code: { type: String, required: true, trim: true },
    kind: { type: String, enum: ["DAMAGED", "BILL"], required: true },
    mimeType: { type: String, default: "image/jpeg" },
    dataUrl: { type: String, required: true } // data:image/...;base64,...
  },
  { timestamps: true }
);

export const DispatchIssuePhotoModel = mongoose.model("DispatchIssuePhoto", dispatchIssuePhotoSchema, "dispatch_issue_photos");
