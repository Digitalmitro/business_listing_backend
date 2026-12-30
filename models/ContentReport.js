const mongoose = require("mongoose");

const REPORT_REASONS = ["spam", "offensive", "harassment", "false_information", "privacy", "other"];

/**
 * A user's report about a review (or the person who wrote it). Reports are reviewed by
 * an admin, who either removes the review or dismisses the report. The review's text is
 * copied in so the report still makes sense after the review is gone.
 */
const contentReportSchema = new mongoose.Schema(
  {
    reviewId: { type: mongoose.Schema.Types.ObjectId, ref: "Review", required: true, index: true },
    businessId: { type: mongoose.Schema.Types.ObjectId, ref: "Business", default: null },
    reportedUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    reporterId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    reason: { type: String, enum: REPORT_REASONS, required: true },
    details: { type: String, trim: true, maxlength: 500, default: "" },
    reviewComment: { type: String, default: "" },
    status: { type: String, enum: ["open", "removed", "dismissed"], default: "open", index: true },
    resolvedBy: { type: mongoose.Schema.Types.ObjectId, default: null },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// One report per person per review.
contentReportSchema.index({ reviewId: 1, reporterId: 1 }, { unique: true });

module.exports = mongoose.model("ContentReport", contentReportSchema);
module.exports.REPORT_REASONS = REPORT_REASONS;
