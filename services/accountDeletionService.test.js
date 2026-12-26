"use strict";

// Runs without a database: the model calls are stubbed.
const { test, after, mock } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const User = require("../models/User");
const Business = require("../models/Business");
const Review = require("../models/Review");
const Appointment = require("../models/Appointment");
const UserBlock = require("../models/UserBlock");
const ContentReport = require("../models/ContentReport");
const authRoutes = require("../routes/authRoutes");
const authController = require("../controllers/authController");
const moderation = require("../controllers/moderationController");
const { deleteAccount, OWNED } = require("./accountDeletionService");
const { closeQueueConnections } = require("../utils/queue");

const id = () => new mongoose.Types.ObjectId();
const mockRes = () => ({
  statusCode: 200,
  body: null,
  status(c) { this.statusCode = c; return this; },
  json(d) { this.body = d; return this; },
});
const chain = (value) => {
  const q = { then: (ok, no) => Promise.resolve(value).then(ok, no) };
  for (const m of ["select", "populate", "lean", "sort"]) q[m] = () => q;
  return q;
};

after(async () => {
  mock.restoreAll();
  await closeQueueConnections().catch(() => {});
});

/** Stubs every model the deletion touches and records what was removed. */
function stubDatabase({ businesses = [] } = {}) {
  mock.restoreAll();
  const calls = [];
  const models = new Set([
    ...OWNED.map(([path]) => require(path)),
    Review, Appointment, Business, User,
    require("../models/Tenant"), require("../models/Questions"),
    require("../models/CrmLead").CrmLead, require("../models/CrmAuditLog").CrmAuditLog,
  ]);
  for (const model of models) {
    for (const op of ["deleteMany", "deleteOne", "updateMany", "updateOne"]) {
      mock.method(model, op, async (...args) => { calls.push({ model: model.modelName, op, args }); return {}; });
    }
  }
  mock.method(Business, "find", () => chain(businesses));
  mock.method(Appointment, "find", () => chain([]));
  mock.method(Review, "distinct", async () => []);
  return calls;
}

test("every model listed for deletion has the owner field it is matched on", () => {
  for (const [path, field] of OWNED) assert.ok(require(path).schema.path(field), `${path} has no ${field}`);
});

test("/delete-account is matched before the admin /:id route and needs a login", () => {
  const routes = authRoutes.stack.filter((l) => l.route?.methods.delete).map((l) => l.route);
  assert.deepEqual(routes.map((r) => r.path), ["/delete-account", "/:id"]);
  assert.equal(routes[0].stack[0].name, "authMiddleware");
});

test("deleting removes only this user's data, releases listings, and removes the login last", async () => {
  const userId = id();
  const calls = stubDatabase({ businesses: [{ _id: id(), businessName: "Salon", subscription: { status: "inactive" } }] });
  const result = await deleteAccount({ _id: userId }, { cancelWithProvider: async () => assert.fail("nothing to cancel") });
  assert.equal(result.businessesReleased, 1);
  for (const call of calls) {
    const values = Object.values(call.args[0]);
    assert.equal(values.length, 1, `${call.model}.${call.op} must be scoped to one owner field`);
    assert.equal(String(values[0]), String(userId), `${call.model}.${call.op} is not scoped to the user`);
  }
  const last = calls.at(-1);
  assert.equal(`${last.model}.${last.op}`, "User.deleteOne");
  const released = calls.find((c) => c.model === "Business" && c.op === "updateMany").args[1];
  assert.equal(released.$set.userId, null);
  assert.equal(released.$unset.kyc, 1);
});

test("a paid plan is canceled first; if that fails nothing is deleted", async () => {
  const businesses = [{ _id: id(), businessName: "Salon", subscription: { status: "active", paymentGateway: "razorpay", subscriptionId: "sub_1" } }];
  let calls = stubDatabase({ businesses });
  await assert.rejects(deleteAccount({ _id: id() }, { cancelWithProvider: async () => { throw new Error("down"); } }), { code: "PLAN_CANCEL_FAILED", status: 502 });
  assert.equal(calls.length, 0);
  calls = stubDatabase({ businesses });
  const canceled = [];
  await deleteAccount({ _id: id() }, { cancelWithProvider: async (...a) => canceled.push(a) });
  assert.deepEqual(canceled, [["razorpay", "sub_1"]]);
  assert.ok(calls.length > 0);
});

test("the request is refused without the right confirmation", async () => {
  const calls = stubDatabase();
  const withPassword = { _id: id(), password: "hash", comparePassword: async (p) => p === "right" };
  const google = { _id: id(), password: "" };
  const attempt = async (user, body, isAdmin = false) => {
    User.findById = async () => user;
    const res = mockRes();
    await authController.deleteOwnAccount({ user, body, isAdmin }, res);
    return res;
  };
  const original = User.findById;
  try {
    assert.equal((await attempt(withPassword, {})).body.code, "PASSWORD_REQUIRED");
    assert.equal((await attempt(withPassword, { password: "wrong" })).body.code, "PASSWORD_INCORRECT");
    assert.equal((await attempt(withPassword, { confirm: "DELETE" })).body.code, "PASSWORD_REQUIRED");
    assert.equal((await attempt(google, {})).body.code, "CONFIRM_REQUIRED");
    assert.equal((await attempt(withPassword, { password: "right" }, true)).statusCode, 403);
    assert.equal(calls.length, 0);
    assert.equal((await attempt(withPassword, { password: "right" })).statusCode, 200);
    assert.equal((await attempt(google, { confirm: "DELETE" })).statusCode, 200);
  } finally {
    User.findById = original;
  }
});

test("reports need a valid reason and someone else's review", async () => {
  mock.restoreAll();
  const me = id();
  mock.method(Review, "findById", () => chain({ _id: id(), userId: me, businessId: id() }));
  const attempt = async (reviewId, body) => {
    const res = mockRes();
    await moderation.reportReview({ params: { reviewId: String(reviewId) }, body, user: { _id: me } }, res);
    return res.statusCode;
  };
  assert.equal(await attempt("nope", { reason: "spam" }), 404);
  assert.equal(await attempt(id(), { reason: "because" }), 400);
  assert.equal(await attempt(id(), { reason: "spam" }), 400);
});

test("viewers don't see people they blocked or reviews they reported", async () => {
  mock.restoreAll();
  const [blocked, reported] = [id(), id()];
  mock.method(UserBlock, "distinct", async () => [blocked]);
  mock.method(ContentReport, "distinct", async () => [reported]);
  assert.deepEqual(await moderation.hiddenReviewFilter({ _id: id() }), { userId: { $nin: [blocked] }, _id: { $nin: [reported] } });
  assert.deepEqual(await moderation.hiddenReviewFilter(null), {});
});
