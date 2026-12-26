"use strict";

/**
 * Account deletion, review reporting and blocking against a LOCAL MongoDB.
 *
 *   CRM_TEST_MONGO_URI=mongodb://127.0.0.1:27999/uc_account_test npm run test:integration
 *
 * Refuses to run against anything but localhost: the app's normal MONGO_URI is a
 * shared production cluster.
 */

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const URI = process.env.CRM_TEST_MONGO_URI || "";
const LOCAL = /^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(URI);
const skip = !LOCAL && "set CRM_TEST_MONGO_URI to a localhost MongoDB to run";
process.env.JWT_SECRET = "test-jwt-secret";

const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const User = require("../models/User");
const Admin = require("../models/Admin");
const Business = require("../models/Business");
const Review = require("../models/Review");
const Tenant = require("../models/Tenant");
const Question = require("../models/Questions");
const Notification = require("../models/Notification");
const SocialConnection = require("../models/SocialConnection");
const Appointment = require("../models/Appointment");
const { deleteAccount, OWNED } = require("../services/accountDeletionService");
const { closeQueueConnections } = require("../utils/queue");

const oid = () => new mongoose.Types.ObjectId();
let server;
let base;

const token = (id, role = "user") => jwt.sign({ id, role }, process.env.JWT_SECRET);
async function call(method, path, { as, role, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { "Content-Type": "application/json", ...(as ? { Authorization: `Bearer ${token(as, role)}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}
const makeUser = (name, extra = {}) => User.create({ full_name: name, email: `${name}@example.test`.toLowerCase(), password: "Passw0rd1", ...extra });
async function makeBusiness(owner, extra = {}) {
  const doc = { _id: oid(), businessName: "Test Salon", userId: owner?._id || null, claimed: Boolean(owner), verified: Boolean(owner), category: [oid()], ...extra };
  await Business.collection.insertOne(doc);
  return doc;
}
const makeReview = (business, user, rating, comment = "") => Review.create({ businessId: business._id, userId: user._id, rating, comment, categoryId: business.category[0] });

before(async () => {
  if (skip) return;
  await mongoose.connect(URI);
  await mongoose.connection.dropDatabase();
  const app = express();
  app.use(express.json());
  app.use("/api/auth", require("../routes/authRoutes"));
  app.use("/api/review", require("../routes/reviewRoutes"));
  await new Promise((resolve) => { server = app.listen(0, "127.0.0.1", resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (!skip) {
    server.close();
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
  await closeQueueConnections().catch(() => {});
});

test("every model listed for deletion exists and has the owner field", { skip }, () => {
  for (const [path, field] of OWNED) assert.ok(require(path).schema.path(field), `${path} has ${field}`);
});

test("deletion needs a login and the right password", { skip }, async () => {
  const user = await makeUser("PasswordUser");
  assert.equal((await call("DELETE", "/api/auth/delete-account")).status, 401);
  assert.equal((await call("DELETE", "/api/auth/delete-account", { as: user._id })).body.code, "PASSWORD_REQUIRED");
  assert.equal((await call("DELETE", "/api/auth/delete-account", { as: user._id, body: { password: "nope" } })).body.code, "PASSWORD_INCORRECT");
  assert.ok(await User.exists({ _id: user._id }));
});

test("a normal user still cannot delete someone else", { skip }, async () => {
  const [a, b] = [await makeUser("Mallory"), await makeUser("Victim")];
  assert.equal((await call("DELETE", `/api/auth/${b._id}`, { as: a._id })).status, 403);
  assert.ok(await User.exists({ _id: b._id }));
});

test("deleting an account removes personal data and releases listings", { skip }, async () => {
  const user = await makeUser("Leaver");
  const other = await makeUser("Stayer");
  const mine = await makeBusiness(user, { kyc: { country: "India", documents: { "PAN Card": "kyc/pan.pdf" }, status: "verified" } });
  const theirs = await makeBusiness(other);
  await makeReview(theirs, user, 1, "bad");
  await makeReview(theirs, other, 5, "good");
  await Question.create({ questionText: "Open?", business: theirs._id, askedBy: user._id });
  await Notification.create({ recipientId: user._id, title: "t", description: "d" });
  await Appointment.collection.insertOne({ userId: user._id, businessId: theirs._id, status: "Scheduled", serviceName: "Cut", appointmentDate: new Date(Date.now() + 864e5), timeSlot: "10:00 AM" });
  await SocialConnection.collection.insertOne({ userId: user._id, platform: "facebook" });

  const res = await call("DELETE", "/api/auth/delete-account", { as: user._id, body: { password: "Passw0rd1" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));

  assert.equal(await User.exists({ _id: user._id }), null);
  assert.equal(await Tenant.countDocuments({ ownerUserId: user._id }), 0);
  assert.equal(await Review.countDocuments({ userId: user._id }), 0);
  assert.equal(await Appointment.countDocuments({ userId: user._id }), 0);
  assert.equal(await SocialConnection.countDocuments({ userId: user._id }), 0);
  assert.equal(await Notification.countDocuments({ recipientId: user._id }), 0);
  assert.equal(await Notification.countDocuments({ recipientId: other._id, title: "Booking canceled" }), 1);
  assert.equal((await Question.findOne({ business: theirs._id }).lean()).askedBy, undefined);

  const listing = await Business.collection.findOne({ _id: mine._id });
  assert.equal(listing.userId, null);
  assert.equal(listing.claimed, false);
  assert.equal(listing.kyc, undefined);
  const rated = await Business.collection.findOne({ _id: theirs._id });
  assert.equal(rated.rating, 5);
  assert.equal(rated.totalReviews, 1);
  assert.ok(await User.exists({ _id: other._id }));
  assert.equal((await call("GET", "/api/review/blocked-users", { as: user._id })).status, 401);
});

test("Google accounts confirm by typing DELETE", { skip }, async () => {
  const user = await makeUser("GoogleUser", { password: "" });
  assert.equal((await call("DELETE", "/api/auth/delete-account", { as: user._id })).body.code, "CONFIRM_REQUIRED");
  assert.equal((await call("DELETE", "/api/auth/delete-account", { as: user._id, body: { confirm: "DELETE" } })).status, 200);
});

test("a paid plan is canceled first, and the account survives if that fails", { skip }, async () => {
  const user = await makeUser("Payer");
  await makeBusiness(user, { subscription: { status: "active", paymentGateway: "razorpay", subscriptionId: "sub_1", packageName: "Gold" } });
  await assert.rejects(deleteAccount(user, { cancelWithProvider: async () => { throw new Error("down"); } }), { code: "PLAN_CANCEL_FAILED" });
  assert.ok(await User.exists({ _id: user._id }));
  const canceled = [];
  await deleteAccount(user, { cancelWithProvider: async (...args) => canceled.push(args) });
  assert.deepEqual(canceled, [["razorpay", "sub_1"]]);
  assert.equal(await User.exists({ _id: user._id }), null);
});

test("reporting hides the review for the reporter and an admin can remove it", { skip }, async () => {
  const [author, reporter] = [await makeUser("Author"), await makeUser("Reporter")];
  const admin = (await Admin.collection.insertOne({ email: "a@example.test", role: "super-admin", tenantId: oid() })).insertedId;
  const business = await makeBusiness(null);
  const review = await makeReview(business, author, 1, "rude");
  const url = `/api/review/reviews/${review._id}/report`;

  assert.equal((await call("POST", url, { body: { reason: "spam" } })).status, 401);
  assert.equal((await call("POST", url, { as: reporter._id, body: { reason: "x" } })).status, 400);
  assert.equal((await call("POST", url, { as: author._id, body: { reason: "spam" } })).status, 400);
  assert.equal((await call("POST", url, { as: reporter._id, body: { reason: "offensive" } })).status, 201);
  assert.equal((await call("POST", url, { as: reporter._id, body: { reason: "offensive" } })).status, 201);
  assert.equal(await Notification.countDocuments({ recipientId: admin, title: "Review reported" }), 1);

  const list = `/api/review/reviews/${business._id}`;
  assert.equal((await call("GET", list, { as: reporter._id })).body.length, 0);
  assert.equal((await call("GET", list)).body.length, 1);

  assert.equal((await call("GET", "/api/review/reports", { as: reporter._id })).status, 403);
  const reports = await call("GET", "/api/review/reports", { as: admin, role: "admin" });
  assert.equal(reports.body.total, 1);
  assert.equal((await call("PUT", `/api/review/reports/${reports.body.reports[0]._id}`, { as: admin, role: "admin", body: { action: "remove" } })).status, 200);
  assert.equal((await call("GET", list)).body.length, 0);
});

test("blocking hides that person's reviews until they are unblocked", { skip }, async () => {
  const [troll, viewer] = [await makeUser("Troll"), await makeUser("Viewer")];
  const business = await makeBusiness(null);
  await makeReview(business, troll, 1);
  const list = `/api/review/reviews/${business._id}`;
  assert.equal((await call("POST", "/api/review/blocked-users", { as: viewer._id, body: { userId: viewer._id } })).status, 400);
  assert.equal((await call("POST", "/api/review/blocked-users", { as: viewer._id, body: { userId: troll._id } })).status, 201);
  assert.equal((await call("GET", list, { as: viewer._id })).body.length, 0);
  assert.equal((await call("GET", "/api/review/blocked-users", { as: viewer._id })).body.users[0].full_name, "Troll");
  assert.equal((await call("DELETE", `/api/review/blocked-users/${troll._id}`, { as: viewer._id })).status, 200);
  assert.equal((await call("GET", list, { as: viewer._id })).body.length, 1);
});
