// backend/routes/socialIntegrationRoutes.js
const express = require("express");
const router = express.Router();
const { authMiddleware } = require("../middlewares/authMiddleware");
const {
  getAuthUrl,
  connectAccount,
  disconnectAccount,
  getAccounts,
  refreshAccountToken,
  verifyOrPost,
  handleCallback,
  getAvailability,
} = require("../controllers/socialIntegrationController");

router.get("/auth-url", authMiddleware, getAuthUrl);
// Read-only: which platforms the site can connect. Owners never enter API keys.
router.get("/config", authMiddleware, getAvailability);
router.get("/callback/:platform", handleCallback);
router.post("/connect", authMiddleware, connectAccount);
router.post("/disconnect", authMiddleware, disconnectAccount);
router.get("/accounts", authMiddleware, getAccounts);
router.post("/refresh", authMiddleware, refreshAccountToken);
router.post("/verify-post", authMiddleware, verifyOrPost);

module.exports = router;
