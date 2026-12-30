"use strict";

/**
 * The pricing packages: Silver (free) / Gold / Platinum / Diamond, prices per month.
 * FEATURES are the core listing features in display order, each with the first package
 * that includes it. Newer features (customer emails, reminders, CRM emails, journeys,
 * AI, Google) come from services/planEntitlements.js, so the pricing page and the
 * rules the server enforces can never disagree.
 */

const { DEFAULT_ENTITLEMENTS } = require("../services/planEntitlements");

const PLANS = [
  { name: "Silver", priceINR: 0, priceUSD: 0, priceGBP: 0 },
  { name: "Gold", priceINR: 2000, priceUSD: 100, priceGBP: 100 },
  { name: "Platinum", priceINR: 10000, priceUSD: 200, priceGBP: 200 },
  { name: "Diamond", priceINR: 15000, priceUSD: 300, priceGBP: 300 },
];

const FEATURES = [
  ["searchVisibility", "Silver"],
  ["freeListing", "Silver"],
  ["reviewsAndRatings", "Silver"],
  ["businessDescription", "Silver"],
  ["businessHours", "Silver"],
  ["gallery", "Silver"],
  ["onlineCatalogue", "Gold"],
  ["unlimitedBusinessCategories", "Gold"],
  ["premiumCustomerSupport", "Gold"],
  ["trustStamp", "Gold"],
  ["verifiedBadge", "Gold"],
  ["whatsappConnect", "Gold"],
  ["leadAccess", "Platinum"],
  ["enquiryNowBookNowButtons", "Platinum"],
  ["googleMyBusinessIntegration", "Platinum"],
  ["basicWebsite", "Platinum"],
  ["aiSEO", "Platinum"],
  ["smoo", "Platinum"],
  ["monthlyPerformanceReport", "Platinum"],
  ["ecommerceWebsite", "Diamond"],
];

const rank = (name) => PLANS.findIndex((p) => p.name === name);

function buildPackages() {
  return PLANS.map((plan, index) => ({
    ...plan,
    billingPeriod: "month",
    sortOrder: index + 1,
    isActive: true,
    features: Object.fromEntries(FEATURES.map(([key, from]) => [key, index >= rank(from)])),
    entitlements: { ...DEFAULT_ENTITLEMENTS[plan.name], bookingReminders: [...DEFAULT_ENTITLEMENTS[plan.name].bookingReminders] },
  }));
}

module.exports = { PLANS, FEATURES, buildPackages };
