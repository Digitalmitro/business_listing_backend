const express = require("express");
const router = express.Router();
const { authMiddleware, optionalAuth } = require("../middlewares/authMiddleware.js");
const { requireAdmin } = require("../middlewares/requireAdmin");
const {
  createReview,
  getReviews,
  getAllBusinessReviews,
} = require("../controllers/reviewController.js");
const {
  reportReview,
  listBlocked,
  blockUser,
  unblockUser,
  listReports,
  resolveReport,
} = require("../controllers/moderationController.js");

router.post("/reviews", authMiddleware, createReview);
// Signed-in viewers don't see people they blocked or reviews they reported.
router.get("/reviews/:businessId", optionalAuth, getReviews);
router.post("/all-business-reviews", getAllBusinessReviews);

// Reporting and blocking
router.post("/reviews/:reviewId/report", authMiddleware, reportReview);
router.get("/blocked-users", authMiddleware, listBlocked);
router.post("/blocked-users", authMiddleware, blockUser);
router.delete("/blocked-users/:userId", authMiddleware, unblockUser);

// Moderation (admin)
router.get("/reports", authMiddleware, requireAdmin("business"), listReports);
router.put("/reports/:id", authMiddleware, requireAdmin("business"), resolveReport);

module.exports = router;
