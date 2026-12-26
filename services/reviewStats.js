"use strict";

const mongoose = require("mongoose");
const Review = require("../models/Review");
const Business = require("../models/Business");

/** Recalculates a business's stored rating after reviews were removed. */
async function refreshBusinessRating(businessId) {
  const [stats] = await Review.aggregate([
    { $match: { businessId: new mongoose.Types.ObjectId(String(businessId)) } },
    { $group: { _id: null, totalReviews: { $sum: 1 }, rating: { $avg: "$rating" } } },
  ]);
  await Business.updateOne(
    { _id: businessId },
    { $set: { totalReviews: stats?.totalReviews || 0, rating: stats?.rating || 0 } }
  );
}

module.exports = { refreshBusinessRating };
