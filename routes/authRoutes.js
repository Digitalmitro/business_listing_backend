// backend/routes/authRoutes.js
const express = require("express");
const router = express.Router();
const { authMiddleware } = require("../middlewares/authMiddleware.js");
const { requireAdmin } = require("../middlewares/requireAdmin");
const { upload } = require("../config/multerConfig");
const {
  register,
  login,
  forgotPassword,
  googleLogin,
  getUserProfile,
  getAllUsers,
  updateUserProfile,
  sendOTP,
  deleteById,
  deleteOwnAccount,
  fetchUserLocation,
  fetchCoordinates,
  exportUsersToExcel,
} = require("../controllers/authController.js");

router.post("/register", register);
router.post("/login", login);
router.post("/google-login", googleLogin);
router.post("/forgot-password", forgotPassword);
router.post("/sendOtp", sendOTP);
// The /forgot-password page calls the kebab-case path.
router.post("/send-otp", sendOTP);

router.get("/user-profile", authMiddleware, getUserProfile);
router.put(
  "/update-profile",
  authMiddleware,
  upload.fields([{ name: "image", maxCount: 1 }]),
  updateUserProfile
);

// A signed-in customer deletes their own account (App Store guideline 5.1.1(v)).
// Must stay above the admin "/:id" route.
router.delete("/delete-account", authMiddleware, deleteOwnAccount);

// Admin routes
router.get("/get-all-user", authMiddleware, requireAdmin(["users", "email_marketing"]), getAllUsers);
router.get("/export-users-excel", authMiddleware, requireAdmin("users"), exportUsersToExcel);
router.delete("/:id", authMiddleware, requireAdmin("users"), deleteById);

router.get("/fetch-user-location", fetchUserLocation);
router.post("/fetch-coordinates", fetchCoordinates);

module.exports = router;
