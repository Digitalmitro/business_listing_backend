"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const plans = require("./planEntitlements");

const active = (packageName, extra = {}) => ({ subscription: { status: "active", packageName, ...extra } });

test("the plan in force is Free unless the subscription is active and not past its end date", () => {
  assert.equal(plans.activePlanName(null), "Free");
  assert.equal(plans.activePlanName({ subscription: { status: "pending", packageName: "Gold" } }), "Free");
  assert.equal(plans.activePlanName({ subscription: { status: "canceled", packageName: "Gold" } }), "Free");
  assert.equal(plans.activePlanName(active("Gold")), "Gold");
  assert.equal(plans.activePlanName(active("Gold", { endDate: new Date(Date.now() - 1000) })), "Free");
  assert.equal(plans.activePlanName(active("Gold", { endDate: new Date(Date.now() + 86400000) })), "Gold");
  assert.equal(plans.activePlanName(active("diamond")), "Diamond", "names are case-insensitive");
  assert.equal(plans.activePlanName(active("Unknown")), "Free");
});

test("names from the retired Basic/Premium catalogue map to the current plans", () => {
  assert.equal(plans.activePlanName(active("Basic")), "Gold");
  assert.equal(plans.activePlanName(active("Premium")), "Diamond");
  assert.equal(plans.activePlanName(active("Platinum")), "Platinum");
});

test("default entitlements follow the package matrix", () => {
  const e = plans.DEFAULT_ENTITLEMENTS;
  // Free and Silver (the free package): nothing
  for (const kind of Object.keys(plans.EMAIL_KINDS)) {
    assert.equal(plans.allows(e.Free, kind), false, `Free must not allow ${kind}`);
    assert.equal(plans.allows(e.Silver, kind), false, `Silver must not allow ${kind}`);
  }
  // Gold: booking confirmation/reschedule/cancel only, from own address
  assert.equal(plans.allows(e.Gold, "booking"), true);
  assert.equal(plans.allows(e.Gold, "booking", { reminderKey: "1d" }), false);
  assert.equal(plans.allows(e.Gold, "crm_automation"), false);
  assert.equal(e.Gold.ownSender, true);
  assert.equal(e.Gold.googleBusiness, false);
  // Platinum: all reminders, CRM lead emails, custom templates, Google; no AI/journeys
  for (const key of plans.ALL_REMINDER_KEYS) assert.equal(plans.allows(e.Platinum, "booking", { reminderKey: key }), true);
  assert.equal(plans.allows(e.Platinum, "crm_automation"), true);
  assert.equal(plans.allows(e.Platinum, "crm_followup"), true);
  assert.equal(e.Platinum.customTemplates, true);
  assert.equal(e.Platinum.googleBusiness, true);
  assert.equal(plans.allows(e.Platinum, "ai"), false);
  assert.equal(plans.allows(e.Platinum, "journey"), false);
  // Diamond: everything
  for (const kind of Object.keys(plans.EMAIL_KINDS)) assert.equal(plans.allows(e.Diamond, kind), true, `Diamond must allow ${kind}`);
});

test("seeded packages match the entitlements and the Google feature flag", () => {
  const packages = require("../seed/pricingPlans.data").buildPackages();
  assert.deepEqual(packages.map((p) => p.name), require("../models/PricingPackage").PACKAGE_NAMES);
  for (const p of packages) {
    assert.equal(Object.keys(p.features).length, 20);
    assert.equal(p.features.googleMyBusinessIntegration, plans.DEFAULT_ENTITLEMENTS[p.name].googleBusiness, p.name);
  }
});

test("lowestPlanFor names the cheapest plan that includes an email", () => {
  assert.equal(plans.lowestPlanFor("booking"), "Gold");
  assert.equal(plans.lowestPlanFor("booking", { reminderKey: "1d" }), "Platinum");
  assert.equal(plans.lowestPlanFor("crm_automation"), "Platinum");
  assert.equal(plans.lowestPlanFor("ai"), "Diamond");
  assert.equal(plans.lowestPlanFor("journey"), "Diamond");
});

test("package overrides apply over defaults, but never to Free", () => {
  const merged = plans.mergeEntitlements("Gold", { bookingReminders: ["1d", "nonsense"], aiEmails: true });
  assert.deepEqual(merged.bookingReminders, ["1d"]);
  assert.equal(merged.aiEmails, true);
  assert.equal(merged.bookingEmails, true, "unspecified keys keep the plan default");
  assert.deepEqual(plans.mergeEntitlements("Free", { bookingEmails: true }), { ...plans.DEFAULT_ENTITLEMENTS.Free });
});

test("getPlanEntitlements uses defaults without a database and Free for unknown businesses", async () => {
  assert.equal((await plans.getPlanEntitlements(active("Platinum"))).planName, "Platinum");
  assert.deepEqual((await plans.getPlanEntitlements(active("Platinum"))).entitlements.bookingReminders, plans.ALL_REMINDER_KEYS);
  assert.equal((await plans.getPlanEntitlements("not-an-id")).planName, "Free");
});

test("assertAllows throws a 403 plan_required naming the plan to upgrade to", async () => {
  await assert.rejects(() => plans.assertAllows(active("Platinum"), "ai"), (err) => err.status === 403 && err.code === "plan_required" && /Diamond/.test(err.message));
  const ok = await plans.assertAllows(active("Diamond"), "ai");
  assert.equal(ok.planName, "Diamond");
});
