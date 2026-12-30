const mongoose = require("mongoose");

/** One user hiding another user's content (reviews) from themselves. */
const userBlockSchema = new mongoose.Schema(
  {
    blockerId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true, index: true },
    blockedId: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  },
  { timestamps: true }
);

userBlockSchema.index({ blockerId: 1, blockedId: 1 }, { unique: true });

module.exports = mongoose.model("UserBlock", userBlockSchema);
