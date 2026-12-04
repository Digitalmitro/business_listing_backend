"use strict";

/**
 * Moves business logo / photo uploads to permanent storage (Cloudinary).
 *
 * The business routes still receive files through the disk uploader (config/multerConfig.js
 * `upload`), but the local /uploads directory is not durable on the hosting platform: it is
 * wiped on every redeploy/restart, after which the stored file names point at nothing.
 *
 * Runs after the multer middleware. For each file in the given fields it uploads the bytes
 * with services/imageStorageService.js and replaces `file.filename` with the Cloudinary
 * secure URL. Controllers already persist `file.filename`, and every client already treats a
 * value starting with "http" as a full URL, so no controller or client change is needed.
 *
 * Never fails the request: when Cloudinary is not configured, or an upload fails, the file
 * keeps its local name (the previous behaviour) and the problem is logged.
 */

const fs = require("node:fs/promises");
const logger = require("../utils/logger");
const imageStorage = require("../services/imageStorageService");

function persistBusinessImages(fields = ["businessLogo", "photos"]) {
  return async (req, _res, next) => {
    const files = fields.flatMap((field) => (req.files && Array.isArray(req.files[field]) ? req.files[field] : []));
    if (files.length === 0) return next();
    if (!imageStorage.isConfigured()) {
      logger.warn("business_images.cloudinary_not_configured", "Business images kept on local disk (Cloudinary not configured)", { count: files.length });
      return next();
    }

    await Promise.all(
      files.map(async (file) => {
        try {
          const buffer = await fs.readFile(file.path);
          const { asset } = await imageStorage.uploadImage(buffer, {
            kind: "business",
            filename: file.originalname,
            mimetype: file.mimetype,
            tags: [file.fieldname],
          });
          file.filename = asset.url;
          file.cloudinaryAsset = asset;
          // The local copy is no longer referenced.
          fs.unlink(file.path).catch(() => {});
        } catch (error) {
          logger.error("business_images.upload_failed", "Could not move a business image to Cloudinary; keeping the local file", {
            field: file.fieldname,
            filename: file.filename,
            error,
          });
        }
      })
    );
    return next();
  };
}

module.exports = { persistBusinessImages };
