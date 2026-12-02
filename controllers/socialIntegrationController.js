"use strict";

const logger = require("../utils/logger");
const service = require("../services/socialIntegrationService");
const { oauthResultUrl } = require("../utils/oauthRedirect");

const DEFAULT_RETURN = "/settings/integrations";
// Provider error codes that mean the person closed or declined the consent screen.
const CANCEL_ERRORS = /access_denied|user_cancelled|user_denied|cancel/i;

exports.getAuthUrl = async (req, res) => {
  try {
    const platform = String(req.query.platform || "").toLowerCase();
    const url = await service.createAuthorizationRequest(req.user, platform, req.query.returnTo);
    return res.json({ success: true, platform, url });
  } catch (error) {
    logger.error("social.oauth.start.failed", { userId: req.user?._id, error: error.message });
    return res.status(400).json({ success: false, reason: error.reason || "start_failed", message: error.message });
  }
};

/**
 * Provider redirect after consent. Always sends the browser back to the page that started the
 * connect (returnTo), with social=connected|error, the platform and a reason code.
 */
exports.handleCallback = async (req, res) => {
  const platform = String(req.params.platform || "").toLowerCase();
  const { code, state } = req.query;
  const providerError = req.query.error || req.query.error_reason;

  if (providerError) {
    const pending = await service.cancelAuthorizationRequest(platform, state);
    const cancelled = CANCEL_ERRORS.test(`${providerError} ${req.query.error_reason || ""}`);
    logger.warn("social.oauth.callback.provider_error", { platform, error: providerError });
    return res.redirect(oauthResultUrl(pending?.returnTo || DEFAULT_RETURN, {
      social: "error",
      platform,
      reason: cancelled ? "cancelled" : "provider_error",
    }));
  }

  try {
    if (!code || !state) throw Object.assign(new Error("OAuth callback requires code and state"), { reason: "state_expired" });
    const result = await service.connectFromCallback(platform, code, state);
    return res.redirect(oauthResultUrl(result.returnTo, {
      social: "connected",
      platform,
      ...(platform === "facebook" && result.pageCount === 0 ? { warning: "no_pages" } : {}),
    }));
  } catch (error) {
    logger.error("social.oauth.callback.failed", { platform, reason: error.reason, error: error.message });
    return res.redirect(oauthResultUrl(error.returnTo || DEFAULT_RETURN, {
      social: "error",
      platform,
      reason: error.reason || "oauth_failed",
    }));
  }
};

exports.connectAccount = (_req, res) => res.status(410).json({ success: false, message: "Direct code exchange is disabled; start OAuth with GET /auth-url and follow the provider callback" });

exports.disconnectAccount = async (req, res) => {
  try {
    await service.disconnectAccount(req.user, req.body.platform || req.params.platform);
    return res.json({ success: true });
  } catch (error) {
    logger.error("social.disconnect.failed", { userId: req.user?._id, error: error.message });
    return res.status(400).json({ success: false, message: error.message });
  }
};

exports.getAccounts = async (req, res) => {
  try {
    return res.json({ success: true, accounts: await service.listAccounts(req.user) });
  } catch (error) {
    return res.status(500).json({ success: false, message: "Could not list social connections" });
  }
};

/** Which platforms this site can connect; read-only (app keys live in the server environment). */
exports.getAvailability = (_req, res) => res.json({ success: true, credentials: service.listAvailability() });

exports.refreshAccountToken = async (req, res) => {
  try {
    await service.getValidAccessToken(req.user, req.body.platform);
    const accounts = await service.listAccounts(req.user);
    return res.json({ success: true, account: accounts[String(req.body.platform).toLowerCase()] });
  } catch (error) {
    return res.status(error.name === "RevokedPermissionError" ? 403 : 400).json({ success: false, status: error.status || "error", message: error.message });
  }
};

exports.verifyOrPost = async (req, res) => {
  try {
    return res.json({ success: true, result: await service.verifyOrPostToPlatform(req.user, req.body.platform, req.body.postData) });
  } catch (error) {
    return res.status(error.name === "RevokedPermissionError" ? 403 : 400).json({ success: false, message: error.message });
  }
};
