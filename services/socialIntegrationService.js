"use strict";

const axios = require("axios");
const crypto = require("node:crypto");
const logger = require("../utils/logger");
const { encrypt, decrypt } = require("../utils/cryptoUtils");
const SocialConnection = require("../models/SocialConnection");
const OAuthState = require("../models/OAuthState");

/**
 * One OAuth app per platform, registered once by the site operator and configured through
 * environment variables (see .env.example). Business owners never enter API keys: they click
 * Connect, sign in on the platform's own consent screen and come back connected.
 */
const SUPPORTED_PLATFORMS = Object.freeze({
  facebook: {
    name: "Facebook Pages",
    authUrl: "https://www.facebook.com/dialog/oauth",
    tokenUrl: "https://graph.facebook.com/oauth/access_token",
    scopes: ["public_profile", "pages_show_list", "pages_read_engagement", "pages_manage_posts"],
    scopeSeparator: ",",
  },
  instagram: {
    name: "Instagram",
    authUrl: "https://www.instagram.com/oauth/authorize",
    tokenUrl: "https://api.instagram.com/oauth/access_token",
    scopes: ["instagram_business_basic", "instagram_business_content_publish"],
    scopeSeparator: ",",
  },
  threads: {
    name: "Threads",
    authUrl: "https://threads.net/oauth/authorize",
    tokenUrl: "https://graph.threads.net/oauth/access_token",
    scopes: ["threads_basic", "threads_content_publish"],
    scopeSeparator: ",",
  },
  linkedin: {
    name: "LinkedIn",
    authUrl: "https://www.linkedin.com/oauth/v2/authorization",
    tokenUrl: "https://www.linkedin.com/oauth/v2/accessToken",
    scopes: ["openid", "profile", "email", "w_member_social"],
  },
  twitter: {
    name: "X",
    authUrl: "https://x.com/i/oauth2/authorize",
    tokenUrl: "https://api.x.com/2/oauth2/token",
    scopes: ["tweet.read", "tweet.write", "users.read", "media.write", "offline.access"],
  },
});

const BUFFER_MS = 5 * 60 * 1000;
// Instagram and Threads long-lived tokens (60 days) have no refresh token: the token itself is
// refreshed, and only while it is still valid, so refresh well before it runs out.
const LONG_LIVED_REFRESH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
// LinkedIn supports each monthly version for about a year (202601 sunsets 2027-01-15).
const LINKEDIN_API_VERSION = process.env.LINKEDIN_API_VERSION || "202611";
const X_API = "https://api.x.com/2";

class RevokedPermissionError extends Error {
  constructor(platform, message) {
    // The message is shown to the business owner as-is, so it names the platform and the fix.
    super(message);
    this.name = "RevokedPermissionError";
    this.platform = platform;
    this.status = "revoked";
    this.reconnectRequired = true;
  }
}

/**
 * A connect attempt that could not finish. `reason` is a stable code the frontend turns into
 * a message (see business_listing/src/components/SocialIntegrationSettings/socialConnect.js).
 */
class ConnectError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = "ConnectError";
    this.reason = reason;
  }
}

/** Injectable for tests: provider polling waits use this instead of a raw setTimeout. */
const timing = { sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

function getPlatformConfig(platform) {
  const normalized = String(platform || "").toLowerCase();
  const config = SUPPORTED_PLATFORMS[normalized];
  if (!config) throw new Error(`Unsupported social media platform: '${platform}'`);
  return { ...config, platform: normalized };
}

function tenantIdForUser(user) {
  const tenantId = user?.tenantId || user?._id;
  if (!tenantId || !user?._id) throw new Error("Tenant context is required");
  return tenantId;
}

function getEnvCredentials(platform) {
  const envPrefix = String(platform).toUpperCase();
  const id = process.env[`${envPrefix}_CLIENT_ID`] || process.env[`${envPrefix}_APP_ID`];
  const secret = process.env[`${envPrefix}_CLIENT_SECRET`] || process.env[`${envPrefix}_APP_SECRET`];
  const redirectUri = process.env[`${envPrefix}_REDIRECT_URI`] || `${process.env.BACKEND_URL || "http://localhost:8000"}/api/social-integrations/callback/${platform}`;
  if (id && secret) {
    return { id: String(id).trim(), secret: String(secret).trim(), redirectUri: String(redirectUri).trim() };
  }
  return null;
}

function isAvailable(platform) {
  return Boolean(getEnvCredentials(platform));
}

function credentials(config) {
  const envCred = getEnvCredentials(config.platform);
  if (!envCred) {
    throw new ConnectError("not_configured", `${config.name} isn't available on this site yet`);
  }
  if (process.env.NODE_ENV === "production" && !/^https:\/\//i.test(envCred.redirectUri)) {
    throw new ConnectError("not_configured", `${config.name} redirect URI must use HTTPS in production`);
  }
  return envCred;
}

function buildAuthorizationUrl(config, credential, state, codeChallenge) {
  if (!state) throw new Error("OAuth state is required");
  const params = new URLSearchParams({
    client_id: credential.id,
    redirect_uri: credential.redirectUri,
    response_type: "code",
    scope: config.scopes.join(config.scopeSeparator || " "),
    state,
  });
  if (config.platform === "facebook") {
    params.set("auth_type", "rerequest");
  }
  if (codeChallenge) {
    params.set("code_challenge", codeChallenge);
    params.set("code_challenge_method", "S256");
  }
  return `${config.authUrl}?${params.toString()}`;
}

async function getAuthUrl(platform, state, _tenantId, redirectUri, codeChallenge) {
  const config = getPlatformConfig(platform);
  const credential = credentials(config);
  if (redirectUri && redirectUri !== credential.redirectUri) throw new Error("redirect URI cannot be overridden");
  return buildAuthorizationUrl(config, credential, state, codeChallenge);
}

function createPkce() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function redact(connection) {
  const providerData = connection.providerData || {};
  const pages = providerData.pages || [];
  return {
    platform: connection.platform,
    status: connection.status,
    isConnected: connection.status === "connected",
    available: isAvailable(connection.platform),
    // A Facebook login with no Page can't publish anything: Meta has no API for personal timelines.
    warning: connection.platform === "facebook" && connection.status === "connected" && pages.length === 0 ? "no_pages" : null,
    lastError: connection.status === "connected" ? null : connection.lastError || null,
    providerAccountId: connection.providerAccountId,
    providerUsername: connection.providerUsername,
    platformUsername: connection.providerUsername,
    profileName: connection.profileName,
    profileImageUrl: connection.profileImageUrl,
    scopes: connection.scopes,
    connectedAt: connection.connectedAt,
    tokenExpiresAt: connection.tokenExpiresAt,
    providerData: {
      pages: pages.map((page) => ({
        id: page.id,
        name: page.name,
        image: page.picture?.data?.url || page.image || "",
      })),
    },
  };
}

async function createAuthorizationRequest(user, platform, returnTo) {
  const config = getPlatformConfig(platform);
  const tenantId = tenantIdForUser(user);
  const credential = credentials(config);
  const state = crypto.randomBytes(32).toString("hex");
  const stateHash = crypto.createHash("sha256").update(state).digest("hex");
  const pkce = config.platform === "twitter" ? createPkce() : { verifier: null, challenge: null };

  await OAuthState.create({
    userId: user._id,
    tenantId,
    platform: config.platform,
    stateHash,
    codeVerifier: pkce.verifier,
    redirectUri: credential.redirectUri,
    returnTo: returnTo || "/settings/integrations",
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
  });
  return buildAuthorizationUrl(config, credential, state, pkce.challenge);
}

async function consumeState(platform, state) {
  if (!state) throw new Error("Missing OAuth state");
  const stateHash = crypto.createHash("sha256").update(state).digest("hex");
  const record = await OAuthState.findOneAndDelete({
    platform,
    stateHash,
    expiresAt: { $gt: new Date() },
  });
  if (!record) throw new ConnectError("state_expired", "Invalid or expired OAuth state");
  return record;
}

/** Drops the pending request when the user cancels on the provider, keeping where to send them back. */
async function cancelAuthorizationRequest(platform, state) {
  if (!state) return null;
  try {
    return await consumeState(getPlatformConfig(platform).platform, state);
  } catch {
    return null;
  }
}

async function tokenRequest(config, body, codeVerifier, credential) {
  const params = new URLSearchParams({ ...body, client_id: credential.id });
  if (body.grant_type === "authorization_code") params.set("redirect_uri", credential.redirectUri);
  if (codeVerifier) params.set("code_verifier", codeVerifier);
  const headers = { "Content-Type": "application/x-www-form-urlencoded" };

  if (config.platform === "twitter") {
    headers.Authorization = `Basic ${Buffer.from(`${credential.id}:${credential.secret}`).toString("base64")}`;
  } else {
    params.set("client_secret", credential.secret);
  }
  const response = await axios.post(config.tokenUrl, params.toString(), { headers, timeout: 15_000 });
  return response.data;
}

async function exchangeForLongLivedToken(config, data, credential) {
  if (!data.access_token) return data;
  if (config.platform === "facebook") {
    const response = await axios.get("https://graph.facebook.com/oauth/access_token", {
      params: {
        grant_type: "fb_exchange_token",
        client_id: credential.id,
        client_secret: credential.secret,
        fb_exchange_token: data.access_token,
      },
      timeout: 15_000,
    });
    return { ...data, ...response.data };
  }
  if (config.platform === "instagram" || config.platform === "threads") {
    const host = config.platform === "threads" ? "https://graph.threads.net/access_token" : "https://graph.instagram.com/access_token";
    const grantType = config.platform === "threads" ? "th_exchange_token" : "ig_exchange_token";
    const response = await axios.get(host, {
      params: { grant_type: grantType, client_secret: credential.secret, access_token: data.access_token },
      timeout: 15_000,
    });
    return { ...data, ...response.data };
  }
  return data;
}

async function apiGet(url, token, params) {
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const response = await axios.get(url, {
    headers,
    params,
    timeout: 15_000,
  });
  return response.data;
}

async function profileFor(config, token, credential) {
  if (config.platform === "linkedin") {
    const profile = await apiGet("https://api.linkedin.com/v2/userinfo", token);
    return { id: profile.sub, username: profile.email || "", name: profile.name, image: profile.picture };
  }
  if (config.platform === "twitter") {
    const profile = await apiGet("https://api.x.com/2/users/me", token, { "user.fields": "profile_image_url,username,name" });
    return { id: profile.data.id, username: profile.data.username, name: profile.data.name, image: profile.data.profile_image_url };
  }
  if (config.platform === "threads") {
    const profile = await apiGet("https://graph.threads.net/v1.0/me", token, {
      fields: "id,username,threads_profile_picture_url",
    });
    return { id: profile.id, username: profile.username, name: profile.username, image: profile.threads_profile_picture_url };
  }
  if (config.platform === "instagram") {
    const profile = await apiGet("https://graph.instagram.com/me", token, {
      fields: "user_id,username,name,profile_picture_url",
    });
    return { id: profile.user_id || profile.id, username: profile.username, name: profile.name || profile.username, image: profile.profile_picture_url };
  }
  const [me, pagesRes] = await Promise.all([
    apiGet("https://graph.facebook.com/me", token, { fields: "id,name" }),
    apiGet("https://graph.facebook.com/me/accounts", token, { fields: "id,name,access_token,picture", limit: 100 }).catch(() => ({ data: [] })),
  ]);

  let pages = pagesRes.data || [];

  // Fallback for Meta Granular Consent (New Pages Experience) when /me/accounts returns empty
  if (pages.length === 0 && credential?.id && credential?.secret) {
    try {
      const appToken = `${credential.id}|${credential.secret}`;
      const debugRes = await apiGet("https://graph.facebook.com/debug_token", null, {
        input_token: token,
        access_token: appToken,
      });
      const targetIds = new Set();
      (debugRes.data?.granular_scopes || []).forEach((gs) => {
        (gs.target_ids || []).forEach((id) => targetIds.add(id));
      });
      for (const targetId of targetIds) {
        try {
          const pageData = await apiGet(`https://graph.facebook.com/${targetId}`, token, {
            fields: "id,name,picture,access_token",
          });
          if (pageData && pageData.id) {
            pages.push({
              id: pageData.id,
              name: pageData.name || "Facebook Page",
              picture: pageData.picture,
              access_token: pageData.access_token || token,
            });
          }
        } catch (e) { }
      }
    } catch (e) { }
  }

  return { id: String(me.id || ""), username: "", name: me.name || "", image: "", pages };
}

/** Readable one-line reason from a provider's error body (Meta, LinkedIn, X and OAuth shapes). */
function providerMessageOf(error) {
  const data = error?.response?.data || {};
  const nested = data.error && typeof data.error === "object" ? data.error : null;
  return nested?.error_user_msg
    || nested?.message
    || data.error_description
    || data.detail
    || data.message
    || data.title
    || (typeof data.error === "string" ? data.error : "")
    || data.error_message
    || error?.message
    || "Unknown error";
}

async function exchangeCodeAndFetchProfile(platform, code, redirectUri, codeVerifier) {
  const config = getPlatformConfig(platform);
  const credential = credentials(config);
  if (redirectUri && redirectUri !== credential.redirectUri) throw new Error("redirect URI cannot be overridden");
  if (!code) throw new Error("Authorization code is required");

  let data;
  let profile;
  try {
    data = await tokenRequest(config, { code, grant_type: "authorization_code" }, codeVerifier, credential);
    data = await exchangeForLongLivedToken(config, data, credential);
    if (!data.access_token) throw new Error(`${config.name} did not return an access token`);
    profile = await profileFor(config, data.access_token, credential);
  } catch (error) {
    logger.error("social.oauth.exchange_failed", {
      platform: config.platform,
      status: error.response?.status,
      error: providerMessageOf(error),
    });
    throw new ConnectError("provider_error", `${config.name} sign-in failed: ${providerMessageOf(error)}`);
  }
  if (!profile.id) throw new ConnectError("provider_error", `${config.name} did not return an account identifier`);

  const expiresAt = data.expires_in ? new Date(Date.now() + Number(data.expires_in) * 1000) : null;
  const isFacebook = config.platform === "facebook";
  return {
    status: "connected",
    providerAccountId: profile.id,
    providerUsername: profile.username || "",
    profileName: profile.name || "",
    profileImageUrl: profile.image || "",
    accessToken: encrypt(data.access_token),
    refreshToken: data.refresh_token ? encrypt(data.refresh_token) : null,
    // Facebook posts with Page tokens, which never expire when derived from a long-lived user
    // token, so the 60-day user-token expiry must not mark the connection expired.
    tokenExpiresAt: isFacebook ? null : expiresAt,
    refreshTokenExpiresAt: data.refresh_token_expires_in ? new Date(Date.now() + Number(data.refresh_token_expires_in) * 1000) : null,
    connectedAt: new Date(),
    scopes: String(data.scope || config.scopes.join(" ")).split(/[ ,]+/).filter(Boolean),
    providerData: {
      pages: (profile.pages || []).map((page) => ({ ...page, access_token: encrypt(page.access_token) })),
      ...(isFacebook && expiresAt ? { userTokenExpiresAt: expiresAt } : {}),
    },
  };
}

async function connectFromCallback(platform, code, state) {
  const config = getPlatformConfig(platform);
  const transaction = await consumeState(config.platform, state);
  let account;
  try {
    account = await exchangeCodeAndFetchProfile(
      config.platform,
      code,
      transaction.redirectUri,
      transaction.codeVerifier
    );
  } catch (error) {
    // The state is already consumed: carry returnTo so the user lands back where they started.
    error.returnTo = transaction.returnTo;
    throw error;
  }
  const saved = await SocialConnection.findOneAndUpdate(
    { tenantId: transaction.tenantId, userId: transaction.userId, platform: config.platform },
    {
      ...account,
      tenantId: transaction.tenantId,
      userId: transaction.userId,
      platform: config.platform,
      lastError: null,
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  return {
    userId: transaction.userId,
    tenantId: transaction.tenantId,
    account: saved,
    // providerData is not selected on the saved document, so count from what was just fetched.
    pageCount: (account.providerData?.pages || []).length,
    returnTo: transaction.returnTo,
  };
}

async function findConnection(user, platform) {
  const normalized = getPlatformConfig(platform).platform;
  const tenantId = tenantIdForUser(user);
  if (SocialConnection.db.readyState !== 1) throw new Error("Database connection is required for social integrations");
  return SocialConnection.findOne({ tenantId, userId: user._id, platform: normalized })
    .select("+accessToken +refreshToken +providerData");
}

async function saveConnection(connection) {
  if (connection && typeof connection.save === "function") await connection.save();
}

async function refreshLongLivedMetaToken(config, account) {
  const accessToken = decrypt(account.accessToken);
  const endpoint = config.platform === "threads"
    ? "https://graph.threads.net/refresh_access_token"
    : "https://graph.instagram.com/refresh_access_token";
  const grantType = config.platform === "threads" ? "th_refresh_token" : "ig_refresh_token";
  const response = await axios.get(endpoint, {
    params: { grant_type: grantType, access_token: accessToken },
    timeout: 15_000,
  });
  return response.data;
}

/**
 * Decrypts a stored token. A GCM auth failure ("Unsupported state or unable to authenticate data")
 * means the token was encrypted under a different ENCRYPTION_KEY than the one this process runs
 * with, so it can never be decrypted again; mark the connection expired and ask for a reconnect
 * instead of surfacing the raw crypto error.
 */
async function decryptStoredToken(account, config, encryptedValue) {
  try {
    return decrypt(encryptedValue);
  } catch (error) {
    logger.error("social.token.decrypt_failed", {
      platform: config.platform,
      connectionId: account._id,
      error: error.message,
    });
    account.status = "expired";
    account.lastError = "Stored token could not be decrypted (encryption key changed); reconnect is required";
    await saveConnection(account);
    throw new RevokedPermissionError(config.platform, `${config.name} needs to be reconnected: its saved sign-in can no longer be used. Click Reconnect ${config.name}.`);
  }
}

const SELF_REFRESHING = ["instagram", "threads"];

/**
 * Returns a usable access token for the user's connection, refreshing it first when the platform
 * supports that (X refresh tokens; Instagram/Threads long-lived token refresh). LinkedIn issues no
 * refresh token to standard apps, so an expired LinkedIn token means reconnect.
 */
async function getValidAccessToken(user, platform, existingAccount = null) {
  const config = getPlatformConfig(platform);
  const account = existingAccount || await findConnection(user, config.platform);
  if (!account || account.status !== "connected") {
    throw new RevokedPermissionError(config.platform, `${config.name} isn't connected. Connect it to post there.`);
  }
  const expiresAtMs = account.tokenExpiresAt ? new Date(account.tokenExpiresAt).getTime() : null;
  const msLeft = expiresAtMs === null ? Infinity : expiresAtMs - Date.now();
  const selfRefreshing = SELF_REFRESHING.includes(config.platform);
  const window = selfRefreshing ? LONG_LIVED_REFRESH_WINDOW_MS : BUFFER_MS;

  if (account.accessToken && msLeft > window) {
    return decryptStoredToken(account, config, account.accessToken);
  }

  if (!account.refreshToken && !selfRefreshing) {
    account.status = "expired";
    account.lastError = `${config.name} sign-in expired`;
    await saveConnection(account);
    throw new RevokedPermissionError(config.platform, `Your ${config.name} sign-in has expired. Click Reconnect ${config.name} (one sign-in) to keep posting.`);
  }

  try {
    const data = selfRefreshing
      ? await refreshLongLivedMetaToken(config, account)
      : await tokenRequest(config, {
        grant_type: "refresh_token",
        refresh_token: await decryptStoredToken(account, config, account.refreshToken),
      }, null, credentials(config));
    if (!data.access_token) throw new Error("refresh response missing access token");
    account.accessToken = encrypt(data.access_token);
    if (data.refresh_token) account.refreshToken = encrypt(data.refresh_token);
    account.tokenExpiresAt = new Date(Date.now() + Number(data.expires_in || 3600) * 1000);
    account.status = "connected";
    account.lastError = null;
    await saveConnection(account);
    return data.access_token;
  } catch (error) {
    if (error instanceof RevokedPermissionError) throw error;
    const message = providerMessageOf(error);
    logger.warn("social.token.refresh_failed", { platform: config.platform, status: error.response?.status, error: message });
    // An early refresh that fails (e.g. Instagram refuses tokens younger than 24 hours) is harmless
    // while the current token still works.
    if (account.accessToken && msLeft > BUFFER_MS) {
      return decryptStoredToken(account, config, account.accessToken);
    }
    account.status = [400, 401, 403].includes(error.response?.status) || /invalid_grant/i.test(message) ? "revoked" : "expired";
    account.lastError = message;
    await saveConnection(account);
    throw new RevokedPermissionError(config.platform, `${config.name} could not renew your sign-in. Click Reconnect ${config.name} (one sign-in) to keep posting.`);
  }
}

/**
 * Keeps Instagram/Threads tokens alive for owners who open the app but rarely post: those tokens
 * can only be renewed before they expire. Best effort and never blocks the caller.
 */
function refreshExpiringInBackground(user, rows) {
  for (const row of rows) {
    if (!SELF_REFRESHING.includes(row.platform) || row.status !== "connected" || !row.tokenExpiresAt) continue;
    if (new Date(row.tokenExpiresAt).getTime() - Date.now() > LONG_LIVED_REFRESH_WINDOW_MS) continue;
    getValidAccessToken(user, row.platform).catch((error) => {
      logger.warn("social.token.background_refresh_failed", { platform: row.platform, error: error.message });
    });
  }
}

async function disconnectAccount(user, platform) {
  const config = getPlatformConfig(platform);
  const tenantId = tenantIdForUser(user);
  if (SocialConnection.db.readyState !== 1) throw new Error("Database connection is required for social integrations");
  await SocialConnection.deleteOne({ tenantId, userId: user._id, platform: config.platform });
}

async function listAccounts(user) {
  const tenantId = tenantIdForUser(user);
  if (SocialConnection.db.readyState !== 1) throw new Error("Database connection is required for social integrations");
  const rows = await SocialConnection.find({ tenantId, userId: user._id }).select("+providerData");
  refreshExpiringInBackground(user, rows);
  const byPlatform = new Map(rows.map((row) => [row.platform, row]));
  return Object.fromEntries(Object.keys(SUPPORTED_PLATFORMS).map((platform) => {
    const account = byPlatform.get(platform);
    return [platform, account
      ? redact(account)
      : { platform, status: "not_connected", isConnected: false, available: isAvailable(platform) }];
  }));
}

/**
 * Which platforms this site can connect (the operator has set the platform's app keys in the
 * server environment). Read-only: business owners never supply API credentials.
 */
function listAvailability() {
  const googleAvailable = Boolean(
    (process.env.GOOGLE_BUSINESS_CLIENT_ID || process.env.GOOGLE_CLIENT_ID)
    && (process.env.GOOGLE_BUSINESS_CLIENT_SECRET || process.env.GOOGLE_CLIENT_SECRET)
  );
  return [
    ...Object.entries(SUPPORTED_PLATFORMS).map(([platform, config]) => ({
      platform,
      displayName: config.name,
      configured: isAvailable(platform),
    })),
    { platform: "google_business", displayName: "Google Business Profile", configured: googleAvailable },
  ];
}

function retryable(error) {
  return [408, 429, 500, 502, 503, 504].includes(error.response?.status);
}

/** Retries transient failures. Only for idempotent calls (container/upload setup), never a final publish. */
async function requestWithRetry(operation, attempts = 3) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!retryable(error) || attempt === attempts - 1) throw error;
      await timing.sleep(250 * (2 ** attempt));
    }
  }
  throw lastError;
}

/**
 * Polls a provider until uploaded media is ready. `check` resolves to { done: true },
 * { failed: "reason" } or {} (still processing).
 */
async function waitUntilReady(platformName, check, { attempts, intervalMs }) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const state = await check();
    if (state.done) return;
    if (state.failed) throw new Error(`${platformName} could not process the media: ${state.failed}`);
    await timing.sleep(typeof state.waitMs === "number" ? state.waitMs : intervalMs);
  }
  throw new Error(`${platformName} is still processing the media. Check your ${platformName} account in a few minutes before posting again.`);
}

const MAX_MEDIA_BYTES = 200 * 1024 * 1024;

/** Downloads a public media URL for platforms that need the bytes uploaded (LinkedIn, X). */
async function downloadMedia(url) {
  const response = await axios.get(url, {
    responseType: "arraybuffer",
    timeout: 120_000,
    maxContentLength: MAX_MEDIA_BYTES,
    maxBodyLength: MAX_MEDIA_BYTES,
  });
  const contentType = String(response.headers?.["content-type"] || "").split(";")[0].trim().toLowerCase();
  return { buffer: Buffer.from(response.data), contentType };
}

// ---------------------------------------------------------------------------------------------
// Facebook Pages: posts with the Page's own token (pages_manage_posts). Meta offers no API for
// personal profiles, so a login without a Page cannot publish.
// ---------------------------------------------------------------------------------------------
async function publishFacebook(account, config, postData, text) {
  const pages = account.providerData?.pages || [];
  let targetPageIds = Array.isArray(postData.pageIds) && postData.pageIds.length > 0
    ? postData.pageIds.map(String)
    : postData.pageId
      ? [String(postData.pageId)]
      : [];
  if (targetPageIds.length === 0 && pages.length === 1) targetPageIds = [String(pages[0].id)];
  if (pages.length === 0) {
    throw new Error("Your Facebook login has no Facebook Page to post to. Facebook only allows apps to post to Pages, not personal profiles. Create a Page, then reconnect Facebook and tick it.");
  }
  if (targetPageIds.length === 0) throw new Error("Select at least one Facebook Page before posting");

  const posted = [];
  for (const targetId of targetPageIds) {
    const page = pages.find((item) => String(item.id) === targetId);
    if (!page?.access_token) {
      throw new Error(`Facebook Page (${targetId}) is no longer connected. Reconnect Facebook and tick this Page.`);
    }
    const pageToken = await decryptStoredToken(account, config, page.access_token);
    let response;
    if (postData.videoUrl) {
      response = await axios.post(`https://graph.facebook.com/${page.id}/videos`,
        { file_url: postData.videoUrl, description: text, access_token: pageToken }, { timeout: 60_000 });
    } else if (postData.imageUrl) {
      response = await axios.post(`https://graph.facebook.com/${page.id}/photos`,
        { url: postData.imageUrl, caption: text, access_token: pageToken }, { timeout: 60_000 });
    } else {
      response = await axios.post(`https://graph.facebook.com/${page.id}/feed`,
        { message: text, ...(postData.linkUrl ? { link: postData.linkUrl } : {}) },
        { params: { access_token: pageToken }, timeout: 30_000 });
    }
    posted.push({ pageId: page.id, pageName: page.name, postId: response.data.post_id || response.data.id });
  }
  return { postId: posted.map((r) => r.postId).join(", "), pages: posted };
}

// ---------------------------------------------------------------------------------------------
// Instagram (Instagram API with Instagram Login): create a container, wait until Instagram has
// fetched and processed the media, then publish. Publishing before the container is FINISHED is
// what produced "Media ID is not available".
// ---------------------------------------------------------------------------------------------
async function publishInstagram(account, token, postData, text) {
  if (!postData.imageUrl && !postData.videoUrl) {
    throw new Error("Instagram posts need a photo or video");
  }
  const base = `https://graph.instagram.com/${account.providerAccountId}`;
  const isVideo = Boolean(postData.videoUrl);
  const container = await requestWithRetry(() => axios.post(`${base}/media`, {
    ...(isVideo ? { video_url: postData.videoUrl, media_type: "REELS" } : { image_url: postData.imageUrl }),
    caption: text,
    access_token: token,
  }, { timeout: 30_000 }));
  const containerId = container.data.id;

  await waitUntilReady("Instagram", async () => {
    const { data } = await axios.get(`https://graph.instagram.com/${containerId}`, {
      params: { fields: "status_code,status", access_token: token },
      timeout: 15_000,
    });
    if (["FINISHED", "PUBLISHED"].includes(data.status_code)) return { done: true };
    if (["ERROR", "EXPIRED"].includes(data.status_code)) return { failed: data.status || data.status_code };
    return {};
  }, isVideo ? { attempts: 20, intervalMs: 10_000 } : { attempts: 15, intervalMs: 2_000 });

  const published = await axios.post(`${base}/media_publish`,
    { creation_id: containerId, access_token: token }, { timeout: 30_000 });
  return { postId: published.data.id };
}

// ---------------------------------------------------------------------------------------------
// Threads: same container → status → publish pattern as Instagram.
// ---------------------------------------------------------------------------------------------
async function publishThreads(account, token, postData, text) {
  const body = { text, access_token: token };
  if (postData.videoUrl) {
    body.media_type = "VIDEO";
    body.video_url = postData.videoUrl;
  } else if (postData.imageUrl) {
    body.media_type = "IMAGE";
    body.image_url = postData.imageUrl;
  } else {
    body.media_type = "TEXT";
  }
  const base = `https://graph.threads.net/v1.0/${account.providerAccountId}`;
  const container = await requestWithRetry(() => axios.post(`${base}/threads`, body, { timeout: 30_000 }));
  const containerId = container.data.id;

  if (body.media_type !== "TEXT") {
    await waitUntilReady("Threads", async () => {
      const { data } = await axios.get(`https://graph.threads.net/v1.0/${containerId}`, {
        params: { fields: "status,error_message", access_token: token },
        timeout: 15_000,
      });
      if (["FINISHED", "PUBLISHED"].includes(data.status)) return { done: true };
      if (["ERROR", "EXPIRED"].includes(data.status)) return { failed: data.error_message || data.status };
      return {};
    }, body.media_type === "VIDEO" ? { attempts: 20, intervalMs: 10_000 } : { attempts: 15, intervalMs: 2_000 });
  }

  const published = await axios.post(`${base}/threads_publish`,
    { creation_id: containerId, access_token: token }, { timeout: 30_000 });
  return { postId: published.data.id };
}

// ---------------------------------------------------------------------------------------------
// LinkedIn (Share on LinkedIn, w_member_social): posts to the member's own feed.
// ---------------------------------------------------------------------------------------------

/**
 * LinkedIn's `commentary` is "little text format": the reserved characters must be escaped or the
 * post is cut off or rejected (e.g. at the first parenthesis). Hashtags become hashtag templates
 * so they stay clickable.
 */
function toLinkedInCommentary(text) {
  const escape = (value) => value.replace(/[\\|{}@[\]()<>#*_~]/g, "\\$&");
  let out = "";
  let last = 0;
  for (const match of String(text || "").matchAll(/(^|\s)#([\p{L}\p{N}_]+)/gu)) {
    const start = match.index + match[1].length;
    out += `${escape(text.slice(last, start))}{hashtag|\\#|${escape(match[2])}}`;
    last = start + 1 + match[2].length;
  }
  return out + escape(String(text || "").slice(last));
}

function linkedInHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    "LinkedIn-Version": LINKEDIN_API_VERSION,
    "X-Restli-Protocol-Version": "2.0.0",
    "Content-Type": "application/json",
  };
}

async function uploadLinkedInImage(owner, token, imageUrl) {
  const headers = linkedInHeaders(token);
  const init = await requestWithRetry(() => axios.post(
    "https://api.linkedin.com/rest/images?action=initializeUpload",
    { initializeUploadRequest: { owner } },
    { headers, timeout: 15_000 }
  ));
  const { uploadUrl, image } = init.data?.value || {};
  if (!uploadUrl || !image) throw new Error("LinkedIn did not return an image upload URL");
  const { buffer, contentType } = await downloadMedia(imageUrl);
  await axios.put(uploadUrl, buffer, {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": contentType || "application/octet-stream" },
    timeout: 60_000,
    maxBodyLength: MAX_MEDIA_BYTES,
  });
  return image;
}

async function uploadLinkedInVideo(owner, token, videoUrl) {
  const headers = linkedInHeaders(token);
  const { buffer } = await downloadMedia(videoUrl);
  const init = await requestWithRetry(() => axios.post(
    "https://api.linkedin.com/rest/videos?action=initializeUpload",
    { initializeUploadRequest: { owner, fileSizeBytes: buffer.length, uploadCaptions: false, uploadThumbnail: false } },
    { headers, timeout: 15_000 }
  ));
  const { video, uploadToken = "", uploadInstructions = [] } = init.data?.value || {};
  if (!video || uploadInstructions.length === 0) throw new Error("LinkedIn did not return video upload instructions");

  const partIds = [];
  for (const part of uploadInstructions) {
    const chunk = buffer.subarray(Number(part.firstByte), Number(part.lastByte) + 1);
    const res = await axios.put(part.uploadUrl, chunk, {
      headers: { "Content-Type": "application/octet-stream" },
      timeout: 120_000,
      maxBodyLength: MAX_MEDIA_BYTES,
    });
    partIds.push(res.headers?.etag || res.headers?.ETag);
  }
  await axios.post(
    "https://api.linkedin.com/rest/videos?action=finalizeUpload",
    { finalizeUploadRequest: { video, uploadToken, uploadedPartIds: partIds } },
    { headers, timeout: 30_000 }
  );

  // w_member_social is write-only for some media reads; if LinkedIn won't show the status, post
  // anyway (LinkedIn shows the video once processing finishes).
  try {
    await waitUntilReady("LinkedIn", async () => {
      const { data } = await axios.get(`https://api.linkedin.com/rest/videos/${encodeURIComponent(video)}`, { headers, timeout: 15_000 });
      if (data.status === "AVAILABLE") return { done: true };
      if (data.status === "PROCESSING_FAILED") return { failed: data.processingFailureReason || "processing failed" };
      return {};
    }, { attempts: 30, intervalMs: 4_000 });
  } catch (error) {
    if (error.response && [403, 404].includes(error.response.status)) {
      logger.warn("linkedin.video.status_unreadable", { status: error.response.status });
    } else if (!error.response && /still processing/.test(error.message)) {
      logger.warn("linkedin.video.still_processing", { video });
    } else {
      throw error;
    }
  }
  return video;
}

async function publishLinkedIn(account, token, postData, text) {
  const owner = `urn:li:person:${account.providerAccountId}`;
  const payload = {
    author: owner,
    commentary: toLinkedInCommentary(text),
    visibility: "PUBLIC",
    distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
    lifecycleState: "PUBLISHED",
    isReshareDisabledByAuthor: false,
  };
  if (postData.videoUrl) {
    payload.content = { media: { id: await uploadLinkedInVideo(owner, token, postData.videoUrl), title: text.slice(0, 100) || "Video" } };
  } else if (postData.imageUrl) {
    payload.content = { media: { id: await uploadLinkedInImage(owner, token, postData.imageUrl), title: text.slice(0, 100) || "Image" } };
  }

  const response = await axios.post("https://api.linkedin.com/rest/posts", payload, {
    headers: linkedInHeaders(token),
    timeout: 30_000,
  });
  return { postId: response.headers?.["x-restli-id"] || response.data?.id };
}

// ---------------------------------------------------------------------------------------------
// X: OAuth 2.0 user token. Media goes through the v2 media upload endpoints (media.write scope),
// images in one request, videos in chunks with processing status polling.
// ---------------------------------------------------------------------------------------------
const X_CHUNK_BYTES = 4 * 1024 * 1024;

function blobOf(buffer, contentType) {
  return new Blob([buffer], { type: contentType || "application/octet-stream" });
}

async function uploadXMedia(token, url, isVideo) {
  const auth = { Authorization: `Bearer ${token}` };
  const { buffer, contentType } = await downloadMedia(url);

  if (!isVideo) {
    const form = new FormData();
    form.append("media", blobOf(buffer, contentType), "image");
    form.append("media_category", "tweet_image");
    const res = await requestWithRetry(() => axios.post(`${X_API}/media/upload`, form, { headers: auth, timeout: 60_000 }));
    return res.data?.data?.id;
  }

  const init = await requestWithRetry(() => axios.post(`${X_API}/media/upload/initialize`, {
    media_type: contentType && contentType.startsWith("video/") ? contentType : "video/mp4",
    total_bytes: buffer.length,
    media_category: "tweet_video",
  }, { headers: auth, timeout: 30_000 }));
  const mediaId = init.data?.data?.id;
  if (!mediaId) throw new Error("X did not return a media id");

  for (let index = 0, offset = 0; offset < buffer.length; index += 1, offset += X_CHUNK_BYTES) {
    const form = new FormData();
    form.append("segment_index", String(index));
    form.append("media", blobOf(buffer.subarray(offset, offset + X_CHUNK_BYTES)), "chunk");
    await requestWithRetry(() => axios.post(`${X_API}/media/upload/${mediaId}/append`, form, { headers: auth, timeout: 120_000 }));
  }
  const finalized = await axios.post(`${X_API}/media/upload/${mediaId}/finalize`, null, { headers: auth, timeout: 30_000 });
  let info = finalized.data?.data?.processing_info;
  if (info) {
    await waitUntilReady("X", async () => {
      if (info.state === "succeeded") return { done: true };
      if (info.state === "failed") return { failed: info.error?.message || "processing failed" };
      const waitMs = Math.min(Number(info.check_after_secs || 3), 10) * 1000;
      await timing.sleep(waitMs);
      const status = await axios.get(`${X_API}/media/upload`, {
        params: { command: "STATUS", media_id: mediaId },
        headers: auth,
        timeout: 15_000,
      });
      info = status.data?.data?.processing_info || { state: "succeeded" };
      return info.state === "succeeded" ? { done: true } : { waitMs: 0 };
    }, { attempts: 40, intervalMs: 0 });
  }
  return mediaId;
}

async function publishX(account, token, postData, text) {
  const body = { text };
  const mediaUrl = postData.videoUrl || postData.imageUrl;
  if (mediaUrl) {
    if (!(account.scopes || []).includes("media.write")) {
      throw new Error("Reconnect X once to allow photo and video posts (X now asks for a separate media permission).");
    }
    body.media = { media_ids: [await uploadXMedia(token, mediaUrl, Boolean(postData.videoUrl))] };
  }
  const response = await axios.post(`${X_API}/tweets`, body, {
    headers: { Authorization: `Bearer ${token}` },
    timeout: 30_000,
  });
  const id = response.data?.data?.id;
  return { postId: id, postUrl: id && account.providerUsername ? `https://x.com/${account.providerUsername}/status/${id}` : null };
}

/**
 * Turns a provider failure into a message the business owner can act on. Problems only the site
 * operator can fix (X credits, app enrolment) say so instead of asking the owner to reconnect.
 */
function publishFailureMessage(config, error) {
  const status = error.response?.status;
  const message = providerMessageOf(error);
  if (config.platform === "twitter") {
    if (status === 402) {
      return "X refused the post because this site's X API credits have run out (X charges per post). The site administrator needs to add credits in the X Developer Console.";
    }
    if (status === 403 && /client-not-enrolled|not enrolled|client-forbidden/i.test(JSON.stringify(error.response?.data || {}))) {
      return "This site's X app is not enrolled for posting. The site administrator needs to enable pay-per-use access in the X Developer Console.";
    }
    if (status === 403 && /duplicate/i.test(message)) return "X rejected this post because it duplicates one you already posted.";
    if (/too long|280/i.test(message)) return "X allows 280 characters per post (more only for X Premium accounts). Shorten the text for X.";
  }
  if (status === 429) return `${config.name} is limiting posts right now (rate limit). Try again later.`;
  return `Failed to publish to ${config.name}: ${message}`;
}

async function verifyOrPostToPlatform(user, platform, postData = {}) {
  const config = getPlatformConfig(platform);
  const account = await findConnection(user, config.platform);
  if (!account || account.status !== "connected") {
    throw new RevokedPermissionError(config.platform, `${config.name} isn't connected. Connect it to post there.`);
  }
  const text = String(postData.text || "").trim();
  if (!text && !postData.imageUrl && !postData.videoUrl) {
    throw new Error("Post must contain text or supported media");
  }

  let result;
  try {
    if (config.platform === "facebook") {
      result = await publishFacebook(account, config, postData, text);
    } else {
      const token = await getValidAccessToken(user, config.platform, account);
      if (config.platform === "instagram") result = await publishInstagram(account, token, postData, text);
      else if (config.platform === "threads") result = await publishThreads(account, token, postData, text);
      else if (config.platform === "linkedin") result = await publishLinkedIn(account, token, postData, text);
      else if (config.platform === "twitter") result = await publishX(account, token, postData, text);
    }
  } catch (error) {
    if (error instanceof RevokedPermissionError) throw error;
    const providerMessage = providerMessageOf(error);
    logger.error("social.publish.failed", {
      userId: user?._id,
      tenantId: user?.tenantId,
      platform: config.platform,
      status: error.response?.status,
      error: providerMessage,
    });
    // 401, or Meta's OAuthException 190 (sent with HTTP 400, e.g. after a password change), means
    // the saved sign-in no longer works. A 403 is usually about the post itself or the site's app
    // access, so it never disconnects the account.
    const metaCode = Number(error.response?.data?.error?.code);
    if (error.response?.status === 401 || metaCode === 190) {
      account.status = metaCode === 190 ? "expired" : "revoked";
      account.lastError = providerMessage;
      await saveConnection(account);
      throw new RevokedPermissionError(config.platform, `${config.name} no longer accepts the saved sign-in (${providerMessage}). Click Reconnect ${config.name} to keep posting.`);
    }
    throw new Error(error.response ? publishFailureMessage(config, error) : `Failed to publish to ${config.name}: ${error.message}`);
  }

  return {
    success: true,
    platform: config.platform,
    platformName: config.name,
    postId: result?.postId,
    ...(result?.postUrl ? { postUrl: result.postUrl } : {}),
    status: "published",
  };
}

module.exports = {
  SUPPORTED_PLATFORMS,
  RevokedPermissionError,
  ConnectError,
  getPlatformConfig,
  buildAuthorizationUrl,
  getAuthUrl,
  createAuthorizationRequest,
  cancelAuthorizationRequest,
  connectFromCallback,
  exchangeCodeAndFetchProfile,
  getValidAccessToken,
  disconnectAccount,
  listAccounts,
  listAvailability,
  isAvailable,
  verifyOrPostToPlatform,
  toLinkedInCommentary,
  redact,
  _timing: timing,
};
