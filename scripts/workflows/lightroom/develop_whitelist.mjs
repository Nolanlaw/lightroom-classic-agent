import path from "node:path";

/**
 * Exact allowlist mirrored from installed plugin HandlerDevelop.lua (v0.27.0).
 * Crop keys are tracked separately so batch develop sync never copies crop geometry.
 */
export const CROP_KEYS = Object.freeze([
  "CropTop",
  "CropLeft",
  "CropBottom",
  "CropRight",
  "CropAngle",
]);

export const PERSPECTIVE_KEYS = Object.freeze([
  "PerspectiveVertical",
  "PerspectiveHorizontal",
  "PerspectiveRotate",
  "PerspectiveScale",
  "PerspectiveAspect",
  "PerspectiveUpright",
]);

export const LENS_KEYS = Object.freeze([
  "LensProfileEnable",
  "LensManualDistortionAmount",
]);

export const NON_CROP_ALLOWED_DEVELOP_KEYS = Object.freeze([
  "WhiteBalance",
  "Temperature",
  "Tint",
  "Exposure2012",
  "Contrast2012",
  "Highlights2012",
  "Shadows2012",
  "Whites2012",
  "Blacks2012",
  "Texture",
  "Clarity2012",
  "Dehaze",
  "Vibrance",
  "Saturation",
  "SaturationAdjustmentRed",
  "SaturationAdjustmentOrange",
  "SaturationAdjustmentYellow",
  "SaturationAdjustmentGreen",
  "SaturationAdjustmentAqua",
  "SaturationAdjustmentBlue",
  "SaturationAdjustmentPurple",
  "SaturationAdjustmentMagenta",
  "HueAdjustmentRed",
  "HueAdjustmentOrange",
  "HueAdjustmentYellow",
  "HueAdjustmentGreen",
  "HueAdjustmentAqua",
  "HueAdjustmentBlue",
  "HueAdjustmentPurple",
  "HueAdjustmentMagenta",
  "LuminanceAdjustmentRed",
  "LuminanceAdjustmentOrange",
  "LuminanceAdjustmentYellow",
  "LuminanceAdjustmentGreen",
  "LuminanceAdjustmentAqua",
  "LuminanceAdjustmentBlue",
  "LuminanceAdjustmentPurple",
  "LuminanceAdjustmentMagenta",
  "ParametricShadows",
  "ParametricDarks",
  "ParametricLights",
  "ParametricHighlights",
  "ParametricShadowSplit",
  "ParametricMidtoneSplit",
  "ParametricHighlightSplit",
  "ToneCurvePV2012",
  "ToneCurvePV2012Red",
  "ToneCurvePV2012Green",
  "ToneCurvePV2012Blue",
  "ToneCurveName2012",
  "ConvertToGrayscale",
  "Sharpness",
  "SharpenRadius",
  "SharpenDetail",
  "SharpenEdgeMasking",
  "LuminanceSmoothing",
  "LuminanceNoiseReductionDetail",
  "LuminanceNoiseReductionContrast",
  "ColorNoiseReduction",
  "ColorNoiseReductionDetail",
  "ColorNoiseReductionSmoothness",
  "LensProfileEnable",
  "LensManualDistortionAmount",
  "PerspectiveVertical",
  "PerspectiveHorizontal",
  "PerspectiveRotate",
  "PerspectiveScale",
  "PerspectiveAspect",
  "PerspectiveUpright",
  "PostCropVignetteAmount",
  "PostCropVignetteMidpoint",
  "PostCropVignetteRoundness",
  "PostCropVignetteFeather",
  "PostCropVignetteStyle",
  "GrainAmount",
  "GrainSize",
  "GrainFrequency",
]);

export const ALL_ALLOWED_DEVELOP_KEYS = Object.freeze([
  ...NON_CROP_ALLOWED_DEVELOP_KEYS,
  ...CROP_KEYS,
]);

/**
 * Recommended preset whitelist profiles for batch sync without Crop or AI Masks.
 * Passing an explicit whitelist avoids omitting `settings` in copy_develop_settings,
 * which on LrC 15.0 + v0.27.0 would hit GuardedMaskWrite.preflight when source has masks.
 */
export const WHITELIST_PROFILES = Object.freeze({
  tone_and_wb: [
    "WhiteBalance",
    "Temperature",
    "Tint",
    "Exposure2012",
    "Contrast2012",
    "Highlights2012",
    "Shadows2012",
    "Whites2012",
    "Blacks2012",
    "Texture",
    "Clarity2012",
    "Dehaze",
    "Vibrance",
    "Saturation",
  ],
  same_lighting_color_grade: [
    "WhiteBalance",
    "Temperature",
    "Tint",
    "Exposure2012",
    "Contrast2012",
    "Highlights2012",
    "Shadows2012",
    "Whites2012",
    "Blacks2012",
    "Texture",
    "Clarity2012",
    "Dehaze",
    "Vibrance",
    "Saturation",
    "SaturationAdjustmentRed",
    "SaturationAdjustmentOrange",
    "SaturationAdjustmentYellow",
    "SaturationAdjustmentGreen",
    "SaturationAdjustmentAqua",
    "SaturationAdjustmentBlue",
    "SaturationAdjustmentPurple",
    "SaturationAdjustmentMagenta",
    "HueAdjustmentRed",
    "HueAdjustmentOrange",
    "HueAdjustmentYellow",
    "HueAdjustmentGreen",
    "HueAdjustmentAqua",
    "HueAdjustmentBlue",
    "HueAdjustmentPurple",
    "HueAdjustmentMagenta",
    "LuminanceAdjustmentRed",
    "LuminanceAdjustmentOrange",
    "LuminanceAdjustmentYellow",
    "LuminanceAdjustmentGreen",
    "LuminanceAdjustmentAqua",
    "LuminanceAdjustmentBlue",
    "LuminanceAdjustmentPurple",
    "LuminanceAdjustmentMagenta",
    "ParametricShadows",
    "ParametricDarks",
    "ParametricLights",
    "ParametricHighlights",
    "ParametricShadowSplit",
    "ParametricMidtoneSplit",
    "ParametricHighlightSplit",
    "ToneCurvePV2012",
    "ToneCurvePV2012Red",
    "ToneCurvePV2012Green",
    "ToneCurvePV2012Blue",
    "ToneCurveName2012",
    "ConvertToGrayscale",
    "PostCropVignetteAmount",
    "PostCropVignetteMidpoint",
    "PostCropVignetteRoundness",
    "PostCropVignetteFeather",
    "PostCropVignetteStyle",
    "GrainAmount",
    "GrainSize",
    "GrainFrequency",
  ],
  all_non_crop: [...NON_CROP_ALLOWED_DEVELOP_KEYS],
});

const CROP_SET = new Set(CROP_KEYS);
const NON_CROP_SET = new Set(NON_CROP_ALLOWED_DEVELOP_KEYS);
const ALL_ALLOWED_SET = new Set(ALL_ALLOWED_DEVELOP_KEYS);

/**
 * Resolves and validates a develop setting whitelist, rejecting Crop* keys,
 * empty lists (which trigger full+mask copy), and unsupported SDK keys.
 */
export function resolveAndValidateWhitelist(spec, { allowPerspective = true } = {}) {
  let keys;
  if (typeof spec === "string") {
    if (!WHITELIST_PROFILES[spec]) {
      throw new Error(
        `Unknown whitelist profile "${spec}". Valid profiles: ${Object.keys(WHITELIST_PROFILES).join(", ")}`
      );
    }
    keys = [...WHITELIST_PROFILES[spec]];
  } else if (Array.isArray(spec)) {
    keys = [...spec];
  } else {
    throw new Error(
      "develop_whitelist must be a non-empty array of SDK keys or a profile name; omitting settings is disallowed (it copies Crop and AI masks)."
    );
  }

  if (keys.length === 0) {
    throw new Error("develop_whitelist cannot be empty.");
  }

  const deduped = [];
  const seen = new Set();
  for (const rawKey of keys) {
    if (typeof rawKey !== "string" || rawKey.trim() === "") {
      throw new Error(`Invalid key in develop_whitelist: ${JSON.stringify(rawKey)}`);
    }
    const key = rawKey.trim();
    if (CROP_SET.has(key) || key.startsWith("Crop")) {
      throw new Error(`Crop key "${key}" is forbidden in develop_whitelist (never copy crop geometry).`);
    }
    if (key === "MaskGroupBasedCorrections") {
      throw new Error(
        `MaskGroupBasedCorrections cannot be placed in copy_develop_settings whitelist (rejected by v0.27.0 SDK & LrC 15.0 GuardedMaskWrite).`
      );
    }
    if (!ALL_ALLOWED_SET.has(key) || !NON_CROP_SET.has(key)) {
      throw new Error(`Unsupported or disallowed develop setting key "${key}" in v0.27.0.`);
    }
    if (!allowPerspective && PERSPECTIVE_KEYS.includes(key)) {
      throw new Error(`Perspective key "${key}" disallowed by current group policy.`);
    }
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(key);
    }
  }
  return deduped;
}

/**
 * Validates key/value pairs for incremental set_develop_settings (forbids Crop*).
 */
export function validateDevelopSettingsObject(settings) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error("settings must be a plain non-empty object.");
  }
  const entries = Object.entries(settings);
  if (entries.length === 0) {
    throw new Error("settings object cannot be empty.");
  }
  for (const [key, value] of entries) {
    if (CROP_SET.has(key) || key.startsWith("Crop")) {
      throw new Error(`Refusing Crop key "${key}" in delta/sync settings object.`);
    }
    if (!NON_CROP_SET.has(key)) {
      throw new Error(`Unsupported develop setting key "${key}".`);
    }
    if (value === undefined || value === null) {
      throw new Error(`Develop setting "${key}" cannot be null/undefined.`);
    }
  }
  return settings;
}

/**
 * Normalizes Windows/POSIX paths for case-insensitive identity verification on Windows hosts.
 */
export function normalizeWinPath(inputPath) {
  if (typeof inputPath !== "string" || inputPath.trim() === "") return "";
  const replaced = inputPath.trim().replace(/\//g, "\\");
  const normalized = path.win32.normalize(replaced);
  return normalized.toLowerCase();
}

/**
 * Extracts normalized summary of core exposure/WB sliders and crop fields from get_photo_metadata output.
 * Mirrors HandlerMetadata.lua camelCase fields + developSettings.crop subtable.
 */
export function extractDevelopSnapshot(meta) {
  const ds = meta?.developSettings ?? {};
  const crop = ds.crop && typeof ds.crop === "object"
    ? {
        CropTop: ds.crop.CropTop ?? null,
        CropLeft: ds.crop.CropLeft ?? null,
        CropBottom: ds.crop.CropBottom ?? null,
        CropRight: ds.crop.CropRight ?? null,
        CropAngle: ds.crop.CropAngle ?? null,
      }
    : null;

  return {
    exposure: ds.exposure ?? null,
    temperature: ds.temperature ?? null,
    tint: ds.tint ?? null,
    whiteBalance: ds.whiteBalance ?? null,
    contrast: ds.contrast ?? null,
    highlights: ds.highlights ?? null,
    shadows: ds.shadows ?? null,
    whites: ds.whites ?? null,
    blacks: ds.blacks ?? null,
    crop,
  };
}

/**
 * Verifies resolved catalog photo metadata against expected source_path / photo_id.
 */
export function verifyCatalogIdentity(expected, meta) {
  const problems = [];
  if (!meta || meta.id === undefined || meta.id === null) {
    problems.push("Missing photo id in catalog metadata response.");
    return { ok: false, problems };
  }
  const actualId = String(meta.id);
  const actualPathNorm = normalizeWinPath(meta.path ?? "");

  if (expected?.photo_id !== undefined && expected.photo_id !== null) {
    if (String(expected.photo_id) !== actualId) {
      problems.push(`photo_id mismatch: expected ${expected.photo_id}, got ${actualId}`);
    }
  }
  if (expected?.source_path) {
    const expectedPathNorm = normalizeWinPath(expected.source_path);
    if (!actualPathNorm) {
      problems.push(`Catalog photo ${actualId} returned empty path.`);
    } else if (expectedPathNorm !== actualPathNorm) {
      problems.push(`source_path mismatch: expected "${expected.source_path}", got "${meta.path}"`);
    }
  }
  return {
    ok: problems.length === 0,
    problems,
    resolved_id: actualId,
    resolved_path: meta.path ?? null,
    isVirtualCopy: meta.isVirtualCopy === true,
    masterPhotoId: meta.virtualCopy?.masterPhotoId !== undefined ? String(meta.virtualCopy.masterPhotoId) : null,
  };
}
