"use strict";

process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || "test-only-encryption-key-32-characters-minimum";

const { test, mock } = require("node:test");
const assert = require("node:assert/strict");
const OAuthState = require("../models/OAuthState");
const SocialConnection = require("../models/SocialConnection");
const { decrypt } = require("../utils/cryptoUtils");
const service = require("./socialIntegrationService");

test("provider registry exposes all implemented OAuth integrations", () => {
  const platforms = ["facebook", "instagram", "threads", "linkedin", "twitter"];
  assert.deepEqual(Object.keys(service.SUPPORTED_PLATFORMS), platforms);
  for (const platform of platforms) {
    const config = service.getPlatformConfig(platform);
    assert.ok(config.name);
    assert.match(config.authUrl, /^https:\/\//);
    assert.match(config.tokenUrl, /^https:\/\//);
    assert.ok(config.scopes.length > 0);
  }
  assert.throws(() => service.getPlatformConfig("tiktok"), /Unsupported social media platform/);
});

test("authorization URLs include exact callback, state, scopes, and X PKCE", () => {
  const facebook = service.buildAuthorizationUrl(
    service.getPlatformConfig("facebook"),
    { id: "fb-client", redirectUri: "https://api.example.com/api/social-integrations/callback/facebook" },
    "state-facebook"
  );
  const facebookUrl = new URL(facebook);
  assert.equal(facebookUrl.searchParams.get("client_id"), "fb-client");
  assert.equal(facebookUrl.searchParams.get("state"), "state-facebook");
  assert.match(facebookUrl.searchParams.get("scope"), /pages_manage_posts/);

  const twitter = service.buildAuthorizationUrl(
    service.getPlatformConfig("twitter"),
    { id: "x-client", redirectUri: "https://api.example.com/api/social-integrations/callback/twitter" },
    "state-x",
    "pkce-challenge"
  );
  const twitterUrl = new URL(twitter);
  assert.equal(twitterUrl.searchParams.get("code_challenge"), "pkce-challenge");
  assert.equal(twitterUrl.searchParams.get("code_challenge_method"), "S256");
  assert.match(twitterUrl.searchParams.get("scope"), /offline\.access/);
});

test("platform availability comes only from the site's own app keys in the environment", () => {
  const saved = { id: process.env.THREADS_APP_ID, secret: process.env.THREADS_APP_SECRET };
  delete process.env.THREADS_APP_ID;
  delete process.env.THREADS_APP_SECRET;
  try {
    assert.equal(service.isAvailable("threads"), false);
    assert.equal(service.listAvailability().find((p) => p.platform === "threads").configured, false);
    process.env.THREADS_APP_ID = "threads-app";
    process.env.THREADS_APP_SECRET = "threads-secret";
    assert.equal(service.isAvailable("threads"), true);
    const row = service.listAvailability().find((p) => p.platform === "threads");
    assert.deepEqual(Object.keys(row).sort(), ["configured", "displayName", "platform"]);
    assert.ok(service.listAvailability().some((p) => p.platform === "google_business"));
  } finally {
    if (saved.id === undefined) delete process.env.THREADS_APP_ID; else process.env.THREADS_APP_ID = saved.id;
    if (saved.secret === undefined) delete process.env.THREADS_APP_SECRET; else process.env.THREADS_APP_SECRET = saved.secret;
  }
});

test("LinkedIn commentary escapes reserved characters and keeps hashtags clickable", () => {
  assert.equal(service.toLinkedInCommentary("Open (10am-6pm) today!"), "Open \\(10am-6pm\\) today!");
  assert.equal(service.toLinkedInCommentary("Hi @team, 50% off *now* [promo] <b> a_b ~x | y {z}"),
    "Hi \\@team, 50% off \\*now\\* \\[promo\\] \\<b\\> a\\_b \\~x \\| y \\{z\\}");
  assert.equal(service.toLinkedInCommentary("New menu #FoodLover #Kolkata2026 issue#1"),
    "New menu {hashtag|\\#|FoodLover} {hashtag|\\#|Kolkata2026} issue\\#1");
  assert.equal(service.toLinkedInCommentary("back\\slash"), "back\\\\slash");
});

test("authorization request persists one-time hashed state without plaintext state", async (context) => {
  const user = { _id: "507f1f77bcf86cd799439011", tenantId: "507f1f77bcf86cd799439012" };
  let stateRecord;
  process.env.TWITTER_CLIENT_ID = "x-client";
  process.env.TWITTER_CLIENT_SECRET = "x-secret";
  process.env.TWITTER_REDIRECT_URI = "https://api.example.com/api/social-integrations/callback/twitter";
  context.mock.method(OAuthState, "create", async (record) => {
    stateRecord = record;
    return record;
  });

  const url = await service.createAuthorizationRequest(user, "twitter", "/settings/integrations");
  const state = new URL(url).searchParams.get("state");
  assert.ok(state);
  assert.notEqual(stateRecord.stateHash, state);
  assert.equal(stateRecord.stateHash.length, 64);
  assert.equal(stateRecord.returnTo, "/settings/integrations");
  assert.ok(stateRecord.codeVerifier);
});

test("redacted connection metadata contains selectors but no tokens", () => {
  const result = service.redact({
    platform: "facebook",
    status: "connected",
    providerUsername: "tenant-user",
    accessToken: "encrypted-secret",
    refreshToken: "encrypted-refresh",
    providerData: {
      pages: [{ id: "page-1", name: "Main Page", access_token: "encrypted-page-token" }],
    },
  });
  assert.equal(result.isConnected, true);
  assert.equal(result.platformUsername, "tenant-user");
  assert.deepEqual(result.providerData.pages, [{ id: "page-1", name: "Main Page", image: "" }]);
  assert.equal(result.accessToken, undefined);
  assert.equal(result.refreshToken, undefined);
  assert.equal(JSON.stringify(result).includes("encrypted-page-token"), false);
});

test("account listing is scoped by both tenant and user", async (context) => {
  const previousReadyState = SocialConnection.db.readyState;
  SocialConnection.db.readyState = 1;
  let filter;
  context.mock.method(SocialConnection, "find", (received) => {
    filter = received;
    return { select: async () => [] };
  });
  try {
    const accounts = await service.listAccounts({
      _id: "507f1f77bcf86cd799439011",
      tenantId: "507f1f77bcf86cd799439012",
    });
    assert.deepEqual(filter, {
      tenantId: "507f1f77bcf86cd799439012",
      userId: "507f1f77bcf86cd799439011",
    });
    assert.equal(accounts.threads.status, "not_connected");
    assert.equal(accounts.threads.isConnected, false);
  } finally {
    SocialConnection.db.readyState = previousReadyState;
  }
});

test("an invalidated Meta token (OAuthException 190) marks the connection for reconnect", async () => {
  const axios = require("axios");
  const { encrypt } = require("../utils/cryptoUtils");
  const previousReadyState = SocialConnection.db.readyState;
  SocialConnection.db.readyState = 1;
  const account = {
    _id: "conn1",
    platform: "instagram",
    status: "connected",
    providerAccountId: "1789",
    accessToken: encrypt("ig-token"),
    tokenExpiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000),
    saved: 0,
    save: async function () { this.saved += 1; },
  };
  const findMock = mock.method(SocialConnection, "findOne", () => ({ select: async () => account }));
  const postMock = mock.method(axios, "post", async () => {
    const error = new Error("Request failed with status code 400");
    error.response = { status: 400, data: { error: { code: 190, type: "OAuthException", message: "Error validating access token: The session has been invalidated because the user changed their password." } } };
    throw error;
  });
  try {
    await assert.rejects(
      service.verifyOrPostToPlatform({ _id: "507f1f77bcf86cd799439011", tenantId: "507f1f77bcf86cd799439012" }, "instagram", { text: "hi", imageUrl: "https://cdn.test/a.jpg" }),
      (error) => {
        assert.equal(error.name, "RevokedPermissionError");
        assert.match(error.message, /session has been invalidated/);
        assert.match(error.message, /Reconnect Instagram/);
        return true;
      }
    );
    assert.equal(account.status, "expired");
    assert.match(account.lastError, /session has been invalidated/);
    assert.ok(account.saved >= 1);
  } finally {
    findMock.mock.restore();
    postMock.mock.restore();
    SocialConnection.db.readyState = previousReadyState;
  }
});

function withConnection(account, run) {
  const previousReadyState = SocialConnection.db.readyState;
  SocialConnection.db.readyState = 1;
  const findMock = mock.method(SocialConnection, "findOne", () => ({ select: async () => account }));
  const restore = () => { findMock.mock.restore(); SocialConnection.db.readyState = previousReadyState; };
  return run().finally(restore);
}

const OWNER = { _id: "507f1f77bcf86cd799439011", tenantId: "507f1f77bcf86cd799439012" };

test("Facebook keeps posting with its Page token after the 60-day user token date passes", async () => {
  const axios = require("axios");
  const { encrypt } = require("../utils/cryptoUtils");
  const account = {
    platform: "facebook",
    status: "connected",
    providerAccountId: "fb-user",
    accessToken: encrypt("user-token"),
    // Saved by the old code: the long-lived USER token expiry, long in the past.
    tokenExpiresAt: new Date(Date.now() - 30 * 24 * 3600 * 1000),
    providerData: { pages: [{ id: "page-1", name: "Cafe", access_token: encrypt("page-token") }] },
    save: async () => {},
  };
  const calls = [];
  const postMock = mock.method(axios, "post", async (url, body, opts) => {
    calls.push({ url, body, opts });
    return { data: { id: "page-1_42" } };
  });
  try {
    await withConnection(account, async () => {
      // No pageIds: the only Page is used automatically.
      const result = await service.verifyOrPostToPlatform(OWNER, "facebook", { text: "Hello" });
      assert.equal(result.postId, "page-1_42");
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://graph.facebook.com/page-1/feed");
    assert.equal(calls[0].opts.params.access_token, "page-token");
    assert.equal(account.status, "connected");
  } finally {
    postMock.mock.restore();
  }
});

test("Facebook login without a Page explains that Facebook only allows posting to Pages", async () => {
  const { encrypt } = require("../utils/cryptoUtils");
  const account = { platform: "facebook", status: "connected", accessToken: encrypt("t"), providerData: { pages: [] }, save: async () => {} };
  await withConnection(account, () => assert.rejects(
    service.verifyOrPostToPlatform(OWNER, "facebook", { text: "Hello" }),
    /only allows apps to post to Pages/
  ));
  assert.equal(service.redact(account).warning, "no_pages");
});

test("Instagram waits for the media container to be FINISHED before publishing", async () => {
  const axios = require("axios");
  const { encrypt } = require("../utils/cryptoUtils");
  const account = {
    platform: "instagram",
    status: "connected",
    providerAccountId: "1789",
    accessToken: encrypt("ig-token"),
    tokenExpiresAt: new Date(Date.now() + 40 * 24 * 3600 * 1000),
    save: async () => {},
  };
  const events = [];
  const statuses = ["IN_PROGRESS", "IN_PROGRESS", "FINISHED"];
  const sleepMock = mock.method(service._timing, "sleep", async () => {});
  const getMock = mock.method(axios, "get", async (url, opts) => {
    events.push(`status:${opts.params.fields}`);
    return { data: { status_code: statuses.shift() } };
  });
  const postMock = mock.method(axios, "post", async (url, body) => {
    events.push(url.endsWith("/media_publish") ? `publish:${body.creation_id}` : "container");
    return { data: { id: url.endsWith("/media_publish") ? "media-9" : "container-1" } };
  });
  try {
    await withConnection(account, async () => {
      const result = await service.verifyOrPostToPlatform(OWNER, "instagram", { text: "hi", imageUrl: "https://cdn.test/a.jpg" });
      assert.equal(result.postId, "media-9");
    });
    assert.deepEqual(events, ["container", "status:status_code,status", "status:status_code,status", "status:status_code,status", "publish:container-1"]);
  } finally {
    sleepMock.mock.restore();
    getMock.mock.restore();
    postMock.mock.restore();
  }
});

test("Instagram reports a failed container instead of publishing it", async () => {
  const axios = require("axios");
  const { encrypt } = require("../utils/cryptoUtils");
  const account = { platform: "instagram", status: "connected", providerAccountId: "1789", accessToken: encrypt("ig"), tokenExpiresAt: new Date(Date.now() + 40 * 86400000), save: async () => {} };
  let published = false;
  const getMock = mock.method(axios, "get", async () => ({ data: { status_code: "ERROR", status: "Error: aspect ratio not supported" } }));
  const postMock = mock.method(axios, "post", async (url) => {
    if (url.endsWith("/media_publish")) published = true;
    return { data: { id: "c1" } };
  });
  try {
    await withConnection(account, () => assert.rejects(
      service.verifyOrPostToPlatform(OWNER, "instagram", { text: "hi", imageUrl: "https://cdn.test/a.jpg" }),
      /aspect ratio not supported/
    ));
    assert.equal(published, false);
    assert.equal(account.status, "connected");
  } finally {
    getMock.mock.restore();
    postMock.mock.restore();
  }
});

test("an early Instagram token refresh that fails keeps using the still-valid token", async () => {
  const axios = require("axios");
  const { encrypt } = require("../utils/cryptoUtils");
  const account = {
    platform: "instagram",
    status: "connected",
    accessToken: encrypt("still-valid"),
    tokenExpiresAt: new Date(Date.now() + 3 * 24 * 3600 * 1000),
    save: async () => {},
  };
  const getMock = mock.method(axios, "get", async () => {
    const error = new Error("Request failed with status code 400");
    error.response = { status: 400, data: { error: { message: "token too new" } } };
    throw error;
  });
  try {
    const token = await service.getValidAccessToken(OWNER, "instagram", account);
    assert.equal(token, "still-valid");
    assert.equal(account.status, "connected");
    assert.equal(getMock.mock.calls[0].arguments[0], "https://graph.instagram.com/refresh_access_token");
  } finally {
    getMock.mock.restore();
  }
});

test("X 402 (no API credits) names the site operator's fix and keeps the account connected", async () => {
  const axios = require("axios");
  const { encrypt } = require("../utils/cryptoUtils");
  const account = {
    platform: "twitter",
    status: "connected",
    providerUsername: "cafe",
    accessToken: encrypt("x-token"),
    tokenExpiresAt: new Date(Date.now() + 3600 * 1000),
    scopes: ["tweet.write", "media.write"],
    save: async () => {},
  };
  const postMock = mock.method(axios, "post", async () => {
    const error = new Error("Request failed with status code 402");
    error.response = { status: 402, data: { title: "CreditsDepleted", detail: "Your enrolled account does not have any credits" } };
    throw error;
  });
  try {
    await withConnection(account, () => assert.rejects(
      service.verifyOrPostToPlatform(OWNER, "twitter", { text: "hello" }),
      (error) => {
        assert.notEqual(error.name, "RevokedPermissionError");
        assert.match(error.message, /credits have run out/);
        return true;
      }
    ));
    assert.equal(account.status, "connected");
  } finally {
    postMock.mock.restore();
  }
});

test("X media on a connection made before media.write asks for a one-time reconnect", async () => {
  const { encrypt } = require("../utils/cryptoUtils");
  const account = {
    platform: "twitter",
    status: "connected",
    accessToken: encrypt("x-token"),
    tokenExpiresAt: new Date(Date.now() + 3600 * 1000),
    scopes: ["tweet.read", "tweet.write", "users.read", "offline.access"],
    save: async () => {},
  };
  await withConnection(account, () => assert.rejects(
    service.verifyOrPostToPlatform(OWNER, "twitter", { text: "hi", imageUrl: "https://cdn.test/a.jpg" }),
    /Reconnect X once/
  ));
});
