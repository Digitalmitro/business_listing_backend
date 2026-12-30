"use strict";

/**
 * Permanent deletion of a customer's own account (DELETE /api/auth/delete-account).
 *
 * Removes the login and the personal data tied to it: reviews, questions, enquiries,
 * bookings, notifications, claims, connected social and Google accounts, email sender
 * credentials and the owner's CRM. Business listings are public directory entries, so
 * they stay but lose their owner, plan and identity (KYC) documents, exactly like an
 * admin deleting the user, and can be claimed again.
 */

const logger = require("../utils/logger");
const User = require("../models/User");
const Business = require("../models/Business");
const Appointment = require("../models/Appointment");
const Review = require("../models/Review");
const { refreshBusinessRating } = require("./reviewStats");
const { createNotification } = require("../helpers/notificationHelper");

// Models whose documents belong to the user, and the field that says so.
// CRM models are keyed by the business owner (ownerId).
const OWNED = [
  ["../models/Notification", "recipientId"],
  ["../models/Claim", "userId"],
  ["../models/Enquiry", "userId"],
  ["../models/SocialConnection", "userId"],
  ["../models/ScheduledSocialPost", "userId"],
  ["../models/SocialPostHistory", "userId"],
  ["../models/GoogleBusinessConnection", "userId"],
  ["../models/OAuthState", "userId"],
  ["../models/BusinessEmailSender", "ownerId"],
  ["../models/CrmContact", "ownerId"],
  ["../models/CrmContactActivity", "ownerId"],
  ["../models/CrmContactImport", "ownerId"],
  ["../models/CrmEmailAutomation", "ownerId"],
  ["../models/CrmEmailDispatch", "ownerId"],
  ["../models/CrmEmailReplyLog", "ownerId"],
  ["../models/CrmEngagementSettings", "ownerId"],
  ["../models/CrmEngagementTemplate", "ownerId"],
  ["../models/CrmEvent", "ownerId"],
  ["../models/CrmFollowUpConfig", "ownerId"],
  ["../models/CrmJourney", "ownerId"],
  ["../models/CrmJourneyEnrollment", "ownerId"],
  ["../models/CrmLeadFollowUpLog", "ownerId"],
  ["../models/EmailCampaign", "createdBy"],
  ["../models/EmailTemplate", "createdBy"],
  ["../models/AppointmentNotification", "customerId"],
  ["../models/UserBlock", "blockerId"],
  ["../models/UserBlock", "blockedId"],
  ["../models/ContentReport", "reporterId"],
];

function deletionError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

/** Stops recurring payments first, so nobody keeps being charged without an account. */
async function cancelPaidPlans(businesses, cancelWithProvider) {
  for (const business of businesses) {
    const sub = business.subscription || {};
    const gateways = ["razorpay", "paypal"];
    const ids = [
      sub.status !== "canceled" && gateways.includes(sub.paymentGateway) && sub.subscriptionId
        ? { gateway: sub.paymentGateway, subscriptionId: sub.subscriptionId }
        : null,
      gateways.includes(sub.pending?.paymentGateway) && sub.pending?.subscriptionId
        ? { gateway: sub.pending.paymentGateway, subscriptionId: sub.pending.subscriptionId, pending: true }
        : null,
    ].filter(Boolean);
    for (const item of ids) {
      try {
        await cancelWithProvider(item.gateway, item.subscriptionId);
      } catch (error) {
        logger.error("account.delete_plan_cancel_failed", "Could not cancel a plan during account deletion", {
          businessId: String(business._id),
          gateway: item.gateway,
          pending: Boolean(item.pending),
          error: error.message,
        });
        if (item.pending) continue; // an unpaid checkout never charges anyone
        throw deletionError(
          502,
          "PLAN_CANCEL_FAILED",
          `We could not cancel the paid plan for ${business.businessName}, so your account was not deleted. Please try again, or contact support.`
        );
      }
    }
  }
}

async function deleteAccount(user, { cancelWithProvider } = {}) {
  const userId = user._id;
  const cancel = cancelWithProvider || require("../controllers/subscriptionController").cancelWithProvider;

  const businesses = await Business.find({ userId }).select("_id businessName subscription").lean();
  await cancelPaidPlans(businesses, cancel);

  // Tell businesses about bookings that will not happen.
  const upcoming = await Appointment.find({ userId, status: "Scheduled", appointmentDate: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) } })
    .populate("businessId", "businessName userId")
    .lean();
  for (const booking of upcoming) {
    if (!booking.businessId?.userId || String(booking.businessId.userId) === String(userId)) continue;
    await createNotification({
      recipientId: booking.businessId.userId,
      title: "Booking canceled",
      description: `A ${booking.serviceName || "booking"} appointment at ${booking.businessId.businessName} was canceled because the customer closed their account.`,
      link: `/business-bookings/${booking.businessId._id}`,
      category: "booking",
    });
  }

  const reviewedBusinessIds = await Review.distinct("businessId", { userId });
  await Promise.all([
    Review.deleteMany({ userId }),
    Appointment.deleteMany({ userId }),
    ...OWNED.map(([path, field]) => require(path).deleteMany({ [field]: userId })),
    require("../models/CrmLead").CrmLead.deleteMany({ ownerId: userId }),
    require("../models/CrmAuditLog").CrmAuditLog.deleteMany({ ownerId: userId }),
    // Other people's records keep working without pointing at this person.
    require("../models/Questions").updateMany({ askedBy: userId }, { $unset: { askedBy: 1 } }),
    require("../models/CrmContact").updateMany({ userId }, { $set: { userId: null } }),
  ]);
  for (const id of reviewedBusinessIds) await refreshBusinessRating(id);

  await Business.updateMany(
    { userId },
    {
      $set: {
        userId: null,
        claimed: false,
        verified: false,
        "subscription.status": "canceled",
        "subscription.packageId": null,
        "subscription.packageName": "Free",
        "subscription.subscriptionId": null,
        "subscription.endDate": new Date(),
      },
      $unset: { kyc: 1, "subscription.pending": 1 },
    }
  );
  await require("../models/Tenant").deleteMany({ ownerUserId: userId });
  // Last, so a failure above leaves the login working and the request can be retried.
  await User.deleteOne({ _id: userId });

  logger.info("account.deleted", "A user deleted their account", { userId: String(userId), businesses: businesses.length });
  return { businessesReleased: businesses.length };
}

module.exports = { deleteAccount, OWNED };
