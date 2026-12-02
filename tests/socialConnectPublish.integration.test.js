"use strict";

/**
 * End-to-end: Connect → platform consent → callback → account identified → publish, for
 * Facebook Pages, Instagram, Threads, LinkedIn, X and Google Business Profile.
 *
 *   SOCIAL_TEST_MONGO_URI=mongodb://127.0.0.1:27999/uc_social_test npm run test:integration
 *
 * Runs the real Express routes, controllers, services and models against a LOCAL MongoDB
 * (refuses anything else: the app's normal MONGO_URI is the shared production cluster).
 * The platforms themselves are simulated at the HTTP boundary (axios adapter): each fake
 * endpoint checks the request the way the real API documents it (PKCE, Basic auth, scopes,
 * container status before publish, LinkedIn version header and escaping) and answers with the
 * documented response shape. The browser is played by fetch() following the redirects.
 */

process.env.NODE_ENV = process.env.NODE_ENV || "test";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");

const URI = process.env.SOCIAL_TEST_MONGO_URI || process.env.CRM_TEST_MONGO_URI || "";
const LOCAL = /^mongodb:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(URI);
const skip = !LOCAL && "set SOCIAL_TEST_MONGO_URI to a localhost MongoDB to run";

Object.assign(process.env, {
  JWT_SECRET: "social-e2e-jwt",
  ENCRYPTION_KEY: "social-e2e-encryption-key-32-chars-min",
  FRONTEND_URL: "https://front.test",
  FACEBOOK_APP_ID: "fb-app", FACEBOOK_APP_SECRET: "fb-secret",
  INSTAGRAM_CLIENT_ID: "ig-app", INSTAGRAM_CLIENT_SECRET: "ig-secret",
  THREADS_APP_ID: "th-app", THREADS_APP_SECRET: "th-secret",
  LINKEDIN_CLIENT_ID: "li-app", LINKEDIN_CLIENT_SECRET: "li-secret",
  TWITTER_CLIENT_ID: "x-app", TWITTER_CLIENT_SECRET: "x-secret",
  GOOGLE_BUSINESS_CLIENT_ID: "g-app", GOOGLE_BUSINESS_CLIENT_SECRET: "g-secret",
});
delete process.env.LINKEDIN_API_VERSION;

const axios = require("axios");
const express = require("express");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");

let server;
let base;
let user;
let authToken;
const calls = [];
const state = { xChallenge: null, igContainerPolls: 0, thContainerPolls: 0, fbPages: null, xRefreshes: 0 };

// ------------------------------------------------------------------------------------------
// Simulated platforms
// ------------------------------------------------------------------------------------------
function reply(status, data, headers = {}) {
  return { status, data, headers };
}
function bodyOf(config) {
  const raw = config.data;
  if (!raw) return {};
  if (typeof raw === "string") {
    try { return JSON.parse(raw); } catch { return Object.fromEntries(new URLSearchParams(raw)); }
  }
  return raw; // FormData / Buffer
}
const metaError = (code, message) => reply(400, { error: { code, type: "OAuthException", message } });
const bearer = (headers) => String(headers.Authorization || headers.authorization || "").replace(/^Bearer /, "");

function provider(method, url, body, headers, params) {
  const u = new URL(url);
  const host = u.host;
  const path = u.pathname;
  const q = { ...Object.fromEntries(u.searchParams), ...(params || {}) };

  // Media download (Cloudinary-hosted file the owner uploaded)
  if (host === "cdn.test") return reply(200, Buffer.from("fake-jpeg-bytes"), { "content-type": "image/jpeg" });

  // ---- Facebook ----
  if (host === "graph.facebook.com") {
    if (path === "/oauth/access_token" && method === "post") {
      assert.equal(body.client_id, "fb-app");
      assert.equal(body.client_secret, "fb-secret");
      assert.equal(body.code, "fb-code");
      return reply(200, { access_token: "fb-short", expires_in: 3600 });
    }
    if (path === "/oauth/access_token" && q.grant_type === "fb_exchange_token") {
      assert.equal(q.fb_exchange_token, "fb-short");
      return reply(200, { access_token: "fb-long", expires_in: 5184000 });
    }
    if (path === "/me") return reply(200, { id: "fbu1", name: "Asha Owner" });
    if (path === "/me/accounts") return reply(200, { data: state.fbPages ?? [{ id: "pg1", name: "Asha Cafe", access_token: "page-token-1" }] });
    if (path === "/debug_token") return reply(200, { data: { granular_scopes: [] } });
    if (path === "/pg1/photos" && method === "post") {
      assert.equal(body.access_token, "page-token-1", "posts with the Page token, not the user token");
      assert.equal(body.url, "https://cdn.test/photo.jpg");
      return reply(200, { id: "photo1", post_id: "pg1_777" });
    }
  }

  // ---- Instagram (Instagram Login) ----
  if (host === "api.instagram.com" && path === "/oauth/access_token") {
    assert.equal(body.code, "ig-code");
    return reply(200, { access_token: "ig-short", user_id: "igu1" });
  }
  if (host === "graph.instagram.com") {
    if (path === "/access_token") {
      assert.equal(q.grant_type, "ig_exchange_token");
      return reply(200, { access_token: "ig-long", token_type: "bearer", expires_in: 5184000 });
    }
    if (path === "/me") return reply(200, { user_id: "igu1", username: "ashacafe", name: "Asha Cafe" });
    if (path === "/igu1/media" && method === "post") {
      assert.equal(body.image_url, "https://cdn.test/photo.jpg");
      assert.equal(body.media_type, undefined, "single images must not send media_type");
      return reply(200, { id: "igc1" });
    }
    if (path === "/igc1") {
      state.igContainerPolls += 1;
      return reply(200, { status_code: state.igContainerPolls < 2 ? "IN_PROGRESS" : "FINISHED", id: "igc1" });
    }
    if (path === "/igu1/media_publish") {
      if (state.igContainerPolls < 2) return metaError(9007, "Media ID is not available");
      return reply(200, { id: "igm1" });
    }
  }

  // ---- Threads ----
  if (host === "graph.threads.net") {
    if (path === "/oauth/access_token") return reply(200, { access_token: "th-short", user_id: "thu1" });
    if (path === "/access_token") return reply(200, { access_token: "th-long", expires_in: 5184000 });
    if (path === "/v1.0/me") return reply(200, { id: "thu1", username: "ashacafe" });
    if (path === "/v1.0/thu1/threads") {
      assert.equal(body.media_type, "IMAGE");
      return reply(200, { id: "thc1" });
    }
    if (path === "/v1.0/thc1") {
      state.thContainerPolls += 1;
      return reply(200, { status: state.thContainerPolls < 2 ? "IN_PROGRESS" : "FINISHED" });
    }
    if (path === "/v1.0/thu1/threads_publish") {
      if (state.thContainerPolls < 2) return metaError(24, "media not ready");
      return reply(200, { id: "thp1" });
    }
  }

  // ---- LinkedIn ----
  if (host === "www.linkedin.com" && path === "/oauth/v2/accessToken") {
    assert.equal(body.client_secret, "li-secret");
    return reply(200, { access_token: "li-token", expires_in: 5184000, scope: "email,openid,profile,w_member_social" });
  }
  if (host === "api.linkedin.com") {
    if (path === "/v2/userinfo") return reply(200, { sub: "liu1", name: "Asha Owner", email: "asha@example.test", picture: "" });
    assert.equal(headers["LinkedIn-Version"], "202611", "a supported LinkedIn API version is sent");
    if (path === "/rest/images" && q.action === "initializeUpload") {
      assert.equal(body.initializeUploadRequest.owner, "urn:li:person:liu1");
      return reply(200, { value: { uploadUrl: "https://upload.linkedin.test/img1", image: "urn:li:image:img1" } });
    }
    if (path === "/rest/posts") {
      assert.equal(body.author, "urn:li:person:liu1");
      assert.equal(body.commentary, "Grand opening \\(today\\)! {hashtag|\\#|AshaCafe}");
      assert.equal(body.content.media.id, "urn:li:image:img1");
      return reply(201, {}, { "x-restli-id": "urn:li:share:555" });
    }
  }
  if (host === "upload.linkedin.test") {
    assert.ok(Buffer.isBuffer(body) && body.length > 0);
    return reply(201, "");
  }

  // ---- X ----
  if (host === "api.x.com") {
    if (path === "/2/oauth2/token") {
      const basic = Buffer.from("x-app:x-secret").toString("base64");
      assert.equal(headers.Authorization, `Basic ${basic}`, "confidential client uses Basic auth");
      if (body.grant_type === "authorization_code") {
        const challenge = crypto.createHash("sha256").update(body.code_verifier).digest("base64url");
        assert.equal(challenge, state.xChallenge, "PKCE verifier matches the challenge");
        return reply(200, { access_token: "x-access-1", refresh_token: "x-refresh-1", expires_in: 7200, scope: "tweet.read tweet.write users.read media.write offline.access" });
      }
      assert.equal(body.grant_type, "refresh_token");
      assert.equal(body.refresh_token, "x-refresh-1");
      state.xRefreshes += 1;
      return reply(200, { access_token: "x-access-2", refresh_token: "x-refresh-2", expires_in: 7200 });
    }
    if (path === "/2/users/me") return reply(200, { data: { id: "xu1", username: "ashacafe", name: "Asha Cafe" } });
    if (path === "/2/media/upload") {
      assert.ok(body instanceof FormData, "media is sent as multipart");
      assert.equal(body.get("media_category"), "tweet_image");
      return reply(200, { data: { id: "xmedia1" } });
    }
    if (path === "/2/tweets") {
      assert.equal(bearer(headers), state.xRefreshes ? "x-access-2" : "x-access-1");
      assert.deepEqual(body.media, { media_ids: ["xmedia1"] });
      return reply(201, { data: { id: "xt1", text: body.text } });
    }
  }

  // ---- Google Business Profile ----
  if (host === "openidconnect.googleapis.com" || host === "www.googleapis.com") {
    return reply(200, { sub: "g1", email: "owner@example.test", name: "Asha Owner" });
  }
  if (host === "mybusinessaccountmanagement.googleapis.com") return reply(200, { accounts: [] });
  if (host === "mybusiness.googleapis.com" && path === "/v4/accounts/a1/locations/l1/localPosts") {
    assert.equal(bearer(headers), "g-access");
    assert.equal(body.topicType, "STANDARD");
    assert.deepEqual(body.media, [{ mediaFormat: "PHOTO", sourceUrl: "https://cdn.test/photo.jpg" }]);
    return reply(200, { name: "accounts/a1/locations/l1/localPosts/p1", state: "LIVE", searchUrl: "https://local.google.test/p1" });
  }

  return reply(404, { error: { message: `simulated provider has no route for ${method.toUpperCase()} ${url}` } });
}

function installFakeProviders() {
  axios.defaults.adapter = async (config) => {
    const method = String(config.method || "get").toLowerCase();
    const url = config.baseURL && !/^https?:/.test(config.url) ? `${config.baseURL}${config.url}` : config.url;
    const headers = typeof config.headers?.toJSON === "function" ? config.headers.toJSON() : { ...(config.headers || {}) };
    const body = bodyOf(config);
    calls.push({ method, url: url.split("?")[0], params: config.params || {} });
    if (process.env.SOCIAL_E2E_DEBUG) console.log("PROVIDER", method, url.split("?")[0]);
    let res;
    try {
      res = provider(method, url, body, headers, config.params);
    } catch (assertion) {
      res = reply(400, { error: { message: `simulated provider rejected request: ${assertion.message}` } });
    }
    if (process.env.SOCIAL_E2E_DEBUG) console.log("  ->", res.status, JSON.stringify(res.data).slice(0, 200));
    const response = { ...res, statusText: String(res.status), config, request: {} };
    if (res.status >= 400) {
      throw new axios.AxiosError(`Request failed with status code ${res.status}`, "ERR_BAD_REQUEST", config, {}, response);
    }
    return response;
  };
}

// ------------------------------------------------------------------------------------------
// Browser helpers
// ------------------------------------------------------------------------------------------
async function api(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${authToken}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

/** Clicks Connect, "approves" on the platform, follows the callback; returns the final URL. */
async function connect(platform, { code, approve = true, returnTo = "/crm-suite?tab=social" } = {}) {
  const path = platform === "google_business"
    ? `/api/google-business/auth-url?returnTo=${encodeURIComponent(returnTo)}`
    : `/api/social-integrations/auth-url?platform=${platform}&returnTo=${encodeURIComponent(returnTo)}`;
  const { status, body } = await api("GET", path);
  assert.equal(status, 200, JSON.stringify(body));
  const authorize = new URL(body.url);
  const redirectUri = authorize.searchParams.get("redirect_uri");
  const st = authorize.searchParams.get("state");
  assert.ok(st && redirectUri, "authorize URL carries state and redirect_uri");
  if (platform === "twitter") state.xChallenge = authorize.searchParams.get("code_challenge");
  const callback = new URL(redirectUri);
  if (approve) {
    callback.searchParams.set("code", code);
  } else {
    callback.searchParams.set("error", "access_denied");
  }
  callback.searchParams.set("state", st);
  const res = await fetch(callback, { redirect: "manual" });
  assert.equal(res.status, 302);
  return { authorize, landed: new URL(res.headers.get("location")) };
}

// ------------------------------------------------------------------------------------------
before(async () => {
  if (skip) return;
  installFakeProviders();
  require("../services/socialIntegrationService")._timing.sleep = async () => {};
  OAuth2Client.prototype.getToken = async function getToken(code) {
    assert.equal(code, "g-code");
    return { tokens: { access_token: "g-access", refresh_token: "g-refresh", scope: "openid https://www.googleapis.com/auth/business.manage", expiry_date: Date.now() + 3600_000 } };
  };

  await mongoose.connect(URI);
  await mongoose.connection.db.dropDatabase();
  const User = require("../models/User");
  user = await User.create({ full_name: "Asha Owner", email: `asha-${Date.now()}@example.test` });
  authToken = jwt.sign({ id: String(user._id), role: "user" }, process.env.JWT_SECRET);

  const app = express();
  app.use(express.json());
  app.use("/api/google-business", require("../routes/googleBusinessRoutes"));
  app.use("/api/social-integrations", require("../routes/socialIntegrationRoutes"));
  app.use("/api/social-posting", require("../routes/socialPostingRoutes"));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const p of ["FACEBOOK", "INSTAGRAM", "THREADS", "LINKEDIN", "TWITTER"]) {
    process.env[`${p}_REDIRECT_URI`] = `${base}/api/social-integrations/callback/${p.toLowerCase()}`;
  }
  process.env.GOOGLE_BUSINESS_REDIRECT_URI = `${base}/api/google-business/callback`;
});

after(async () => {
  if (skip) return;
  if (server) await new Promise((resolve) => server.close(resolve));
  await mongoose.connection.db.dropDatabase();
  await mongoose.disconnect();
  try { await require("../utils/queue").closeQueueConnections(); } catch { /* no queue in tests */ }
});


test("every platform is available with no per-business API settings", { skip }, async () => {
  const { body } = await api("GET", "/api/social-integrations/config");
  assert.deepEqual(body.credentials.map((c) => [c.platform, c.configured]), [
    ["facebook", true], ["instagram", true], ["threads", true], ["linkedin", true], ["twitter", true], ["google_business", true],
  ]);
  for (const row of body.credentials) assert.equal(row.redirectUri, undefined);
  const accounts = (await api("GET", "/api/social-integrations/accounts")).body.accounts;
  assert.equal(accounts.facebook.status, "not_connected");
  assert.equal(accounts.facebook.available, true);
});

test("cancelling on the platform's screen returns to the starting page with reason=cancelled", { skip }, async () => {
  const { landed } = await connect("linkedin", { approve: false, returnTo: "/crm-suite?tab=social" });
  assert.equal(landed.origin, "https://front.test");
  assert.equal(landed.pathname, "/crm-suite");
  assert.equal(landed.searchParams.get("tab"), "social");
  assert.equal(landed.searchParams.get("social"), "error");
  assert.equal(landed.searchParams.get("reason"), "cancelled");
  assert.equal((await api("GET", "/api/social-integrations/accounts")).body.accounts.linkedin.isConnected, false);
});

test("Facebook with no Page connects but warns immediately", { skip }, async () => {
  state.fbPages = [];
  const { landed } = await connect("facebook", { code: "fb-code" });
  assert.equal(landed.searchParams.get("social"), "connected");
  assert.equal(landed.searchParams.get("warning"), "no_pages");
  const fb = (await api("GET", "/api/social-integrations/accounts")).body.accounts.facebook;
  assert.equal(fb.warning, "no_pages");
  state.fbPages = null;
});

test("connect → authorize → identify: all six platforms in one click each", { skip }, async () => {
  for (const [platform, code] of [["facebook", "fb-code"], ["instagram", "ig-code"], ["threads", "th-code"], ["linkedin", "li-code"], ["twitter", "x-code"], ["google_business", "g-code"]]) {
    const { authorize, landed } = await connect(platform, { code });
    if (platform === "twitter") {
      assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
      assert.match(authorize.searchParams.get("scope"), /media\.write/);
      assert.match(authorize.searchParams.get("scope"), /offline\.access/);
    }
    if (platform === "facebook") assert.match(authorize.searchParams.get("scope"), /pages_manage_posts/);
    if (platform === "instagram") assert.match(authorize.searchParams.get("scope"), /instagram_business_content_publish/);
    if (platform === "linkedin") assert.match(authorize.searchParams.get("scope"), /w_member_social/);
    assert.equal(landed.pathname, "/crm-suite", `${platform} returns to the page that started the connect`);
    if (platform === "google_business") {
      assert.equal(landed.searchParams.get("gmb"), "connected");
    } else {
      assert.equal(landed.searchParams.get("social"), "connected", landed.toString());
      assert.equal(landed.searchParams.get("warning"), null);
    }
  }

  const { accounts } = (await api("GET", "/api/social-integrations/accounts")).body;
  assert.equal(accounts.facebook.profileName, "Asha Owner");
  assert.deepEqual(accounts.facebook.providerData.pages.map((p) => p.name), ["Asha Cafe"]);
  assert.equal(accounts.facebook.tokenExpiresAt, null, "Facebook Page tokens don't expire");
  assert.equal(accounts.instagram.platformUsername, "ashacafe");
  assert.equal(accounts.threads.platformUsername, "ashacafe");
  assert.equal(accounts.linkedin.profileName, "Asha Owner");
  assert.equal(accounts.twitter.platformUsername, "ashacafe");
  for (const p of ["facebook", "instagram", "threads", "linkedin", "twitter"]) assert.equal(accounts[p].isConnected, true, p);
  assert.equal(JSON.stringify(accounts).includes("page-token-1"), false, "tokens never reach the browser");
  const google = (await api("GET", "/api/google-business/status")).body;
  assert.equal(google.isConnected, true);

  // Tokens are stored encrypted.
  const raw = await mongoose.connection.db.collection("socialconnections").findOne({ platform: "twitter" });
  assert.notEqual(raw.accessToken, "x-access-1");
  assert.notEqual(raw.refreshToken, "x-refresh-1");
});

test("one post publishes to all six platforms, each through its own documented flow", { skip }, async () => {
  const { status, body } = await api("POST", "/api/social-posting/publish", {
    caption: "Grand opening (today)! #AshaCafe",
    media: [{ type: "image", url: "https://cdn.test/photo.jpg" }],
    platforms: ["facebook", "instagram", "threads", "linkedin", "twitter", "google_business"],
    // Facebook Page not chosen: the only Page is used automatically.
    platformOptions: { google_business: { accountName: "accounts/a1", locationName: "locations/l1", locationTitle: "Asha Cafe" } },
  });
  assert.equal(status, 200, JSON.stringify(body.results, null, 2));
  assert.equal(body.overallStatus, "SUCCESS", JSON.stringify(body.results, null, 2));
  const ids = Object.fromEntries(body.results.map((r) => [r.platform, r.externalPostId]));
  assert.deepEqual(ids, {
    facebook: "pg1_777",
    instagram: "igm1",
    threads: "thp1",
    linkedin: "urn:li:share:555",
    twitter: "xt1",
    google_business: "accounts/a1/locations/l1/localPosts/p1",
  });
  const x = body.results.find((r) => r.platform === "twitter");
  assert.equal(x.externalPostUrl, "https://x.com/ashacafe/status/xt1");

  // Instagram and Threads were published only after their containers reported FINISHED.
  assert.equal(state.igContainerPolls, 2);
  assert.equal(state.thContainerPolls, 2);
  const order = calls.map((c) => c.url);
  assert.ok(order.indexOf("https://graph.instagram.com/igc1") < order.indexOf("https://graph.instagram.com/igu1/media_publish"));
});

test("X renews its 2-hour token with the refresh token, no reconnect", { skip }, async () => {
  await mongoose.connection.db.collection("socialconnections").updateOne(
    { platform: "twitter" },
    { $set: { tokenExpiresAt: new Date(Date.now() - 60_000) } }
  );
  const { body } = await api("POST", "/api/social-posting/publish", {
    caption: "Second post",
    media: [{ type: "image", url: "https://cdn.test/photo.jpg" }],
    platforms: ["twitter"],
  });
  assert.equal(body.overallStatus, "SUCCESS", JSON.stringify(body.results));
  assert.equal(state.xRefreshes, 1);
  const accounts = (await api("GET", "/api/social-integrations/accounts")).body.accounts;
  assert.equal(accounts.twitter.status, "connected");
  assert.ok(new Date(accounts.twitter.tokenExpiresAt).getTime() > Date.now() + 3600_000);
});

test("an expired LinkedIn sign-in (no refresh token) asks for one reconnect", { skip }, async () => {
  await mongoose.connection.db.collection("socialconnections").updateOne(
    { platform: "linkedin" },
    { $set: { tokenExpiresAt: new Date(Date.now() - 60_000) } }
  );
  const { body } = await api("POST", "/api/social-posting/publish", { caption: "hello", platforms: ["linkedin"] });
  assert.equal(body.overallStatus, "FAILURE");
  assert.equal(body.results[0].reconnectRequired, true);
  assert.match(body.results[0].failureReason, /reconnect/i);
  const accounts = (await api("GET", "/api/social-integrations/accounts")).body.accounts;
  assert.equal(accounts.linkedin.status, "expired");

  const { landed } = await connect("linkedin", { code: "li-code" });
  assert.equal(landed.searchParams.get("social"), "connected");
  assert.equal((await api("GET", "/api/social-integrations/accounts")).body.accounts.linkedin.status, "connected");
});

test("disconnect removes the account and its tokens", { skip }, async () => {
  const res = await api("POST", "/api/social-integrations/disconnect", { platform: "threads" });
  assert.equal(res.status, 200);
  const accounts = (await api("GET", "/api/social-integrations/accounts")).body.accounts;
  assert.equal(accounts.threads.status, "not_connected");
  assert.equal(await mongoose.connection.db.collection("socialconnections").countDocuments({ platform: "threads" }), 0);
});
