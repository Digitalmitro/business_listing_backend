"use strict";

const mongoose = require("mongoose");
const Review = require("../models/Review");
const User = require("../models/User");
const Business = require("../models/Business");
const UserBlock = require("../models/UserBlock");
const ContentReport = require("../models/ContentReport");
const { REPORT_REASONS } = require("../models/ContentReport");
const { notifyAdmins } = require("../helpers/notificationHelper");
const { refreshBusinessRating } = require("../services/reviewStats");
const logger = require("../utils/logger");

function fail(res, error, event) {
  logger.error(event, "Moderation request failed", { error: error.message });
  return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
}

/** POST /api/review/reviews/:reviewId/report  { reason, details } */
exports.reportReview = async (req, res) => {
  try {
    const { reviewId } = req.params;
    const { reason, details = "" } = req.body || {};
    if (!mongoose.isValidObjectId(reviewId)) return res.status(404).json({ success: false, message: "Review not found" });
    if (!REPORT_REASONS.includes(reason)) {
      return res.status(400).json({ success: false, message: "Choose a reason for the report" });
    }
    const review = await Review.findById(reviewId).lean();
    if (!review) return res.status(404).json({ success: false, message: "Review not found" });
    if (String(review.userId) === String(req.user._id)) {
      return res.status(400).json({ success: false, message: "You can't report your own review" });
    }

    const filter = { reviewId: review._id, reporterId: req.user._id };
    if (!(await ContentReport.exists(filter))) {
      await ContentReport.create({
        ...filter,
        businessId: review.businessId,
        reportedUserId: review.userId,
        reason,
        details: String(details).slice(0, 500),
        reviewComment: review.comment || "",
      });
      const business = await Business.findById(review.businessId).select("businessName").lean();
      await notifyAdmins({
        title: "Review reported",
        description: `A review of ${business?.businessName || "a business"} was reported (${reason.replace(/_/g, " ")}).`,
        link: "/reported-reviews",
        category: "general",
      });
    }
    return res.status(201).json({ success: true, message: "Thanks. Our team will look at this review, and it is now hidden for you." });
  } catch (error) {
    if (error.code === 11000) return res.status(201).json({ success: true, message: "You already reported this review." });
    return fail(res, error, "moderation.report_failed");
  }
};

/** GET /api/review/blocked-users */
exports.listBlocked = async (req, res) => {
  try {
    const rows = await UserBlock.find({ blockerId: req.user._id }).sort({ createdAt: -1 }).populate("blockedId", "full_name").lean();
    const users = rows
      .filter((row) => row.blockedId)
      .map((row) => ({ _id: row.blockedId._id, full_name: row.blockedId.full_name, blockedAt: row.createdAt }));
    return res.json({ success: true, users });
  } catch (error) {
    return fail(res, error, "moderation.list_blocked_failed");
  }
};

/** POST /api/review/blocked-users  { userId } */
exports.blockUser = async (req, res) => {
  try {
    const { userId } = req.body || {};
    if (!mongoose.isValidObjectId(userId)) return res.status(400).json({ success: false, message: "A valid user is required" });
    if (String(userId) === String(req.user._id)) return res.status(400).json({ success: false, message: "You can't block yourself" });
    if (!(await User.exists({ _id: userId }))) return res.status(404).json({ success: false, message: "User not found" });
    await UserBlock.updateOne(
      { blockerId: req.user._id, blockedId: userId },
      { $setOnInsert: { blockerId: req.user._id, blockedId: userId } },
      { upsert: true }
    );
    return res.status(201).json({ success: true, message: "User blocked. You won't see their reviews." });
  } catch (error) {
    if (error.code === 11000) return res.status(201).json({ success: true, message: "User blocked. You won't see their reviews." });
    return fail(res, error, "moderation.block_failed");
  }
};

/** DELETE /api/review/blocked-users/:userId */
exports.unblockUser = async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.userId)) return res.status(400).json({ success: false, message: "A valid user is required" });
    await UserBlock.deleteOne({ blockerId: req.user._id, blockedId: req.params.userId });
    return res.json({ success: true, message: "User unblocked" });
  } catch (error) {
    return fail(res, error, "moderation.unblock_failed");
  }
};

/** What a signed-in viewer should not see: people they blocked and reviews they reported. */
exports.hiddenReviewFilter = async (viewer) => {
  if (!viewer?._id) return {};
  const [blocked, reported] = await Promise.all([
    UserBlock.distinct("blockedId", { blockerId: viewer._id }),
    ContentReport.distinct("reviewId", { reporterId: viewer._id }),
  ]);
  return {
    ...(blocked.length ? { userId: { $nin: blocked } } : {}),
    ...(reported.length ? { _id: { $nin: reported } } : {}),
  };
};

/** GET /api/review/reports?status=open (admin) */
exports.listReports = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const status = ["open", "removed", "dismissed"].includes(req.query.status) ? req.query.status : "open";
    const [total, reports] = await Promise.all([
      ContentReport.countDocuments({ status }),
      ContentReport.find({ status })
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .populate("businessId", "businessName")
        .populate("reportedUserId", "full_name email")
        .populate("reporterId", "full_name email")
        .lean(),
    ]);
    return res.json({ success: true, reports, total, page, limit, totalPages: Math.ceil(total / limit) || 1 });
  } catch (error) {
    return fail(res, error, "moderation.list_reports_failed");
  }
};

/** PUT /api/review/reports/:id  { action: "remove" | "dismiss" } (admin) */
exports.resolveReport = async (req, res) => {
  try {
    const { action } = req.body || {};
    if (!["remove", "dismiss"].includes(action)) return res.status(400).json({ success: false, message: "action must be remove or dismiss" });
    const report = mongoose.isValidObjectId(req.params.id) ? await ContentReport.findById(req.params.id) : null;
    if (!report) return res.status(404).json({ success: false, message: "Report not found" });

    const resolved = { resolvedBy: req.user._id, resolvedAt: new Date() };
    if (action === "remove") {
      await Review.deleteOne({ _id: report.reviewId });
      if (report.businessId) await refreshBusinessRating(report.businessId);
      await ContentReport.updateMany({ reviewId: report.reviewId, status: "open" }, { $set: { status: "removed", ...resolved } });
    } else {
      await ContentReport.updateOne({ _id: report._id }, { $set: { status: "dismissed", ...resolved } });
    }
    return res.json({ success: true, message: action === "remove" ? "Review removed" : "Report dismissed" });
  } catch (error) {
    return fail(res, error, "moderation.resolve_report_failed");
  }
};
