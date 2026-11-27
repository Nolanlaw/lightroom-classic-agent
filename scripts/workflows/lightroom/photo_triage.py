#!/usr/bin/env python3
"""
Standalone Lightroom Classic local batch photo grouping, anomaly, duplicate,
sharpness, and conservative OpenCV face-crop eye inspection module.

Design invariants:
- Offline/local pure analysis on exported/preview images + metadata JSON / EXIF.
- Never modifies catalog or original photos.
- Face/eye inspection extracts per-face crops to disk (`face_crops/`), attaches explicit
  Agent/Human review labels, flags uncertain/low-res/profile/unavailable-model cases as `gray_zone`,
  and NEVER treats `no_face_detected` or missing detector weights as `eyes_open`.
"""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import re
from typing import Any
import warnings

import numpy as np
from PIL import ExifTags, Image, ImageOps

CV2_IMPORT_WARNING = None
try:
    import cv2  # type: ignore
    CV2_AVAILABLE = True
    CV2_VERSION = getattr(cv2, "__version__", "unknown")
    CV2_CASCADES_DIR = getattr(getattr(cv2, "data", None), "haarcascades", None)
    CV2_HAS_CASCADE = hasattr(cv2, "CascadeClassifier")
    CV2_HAS_YUNET = hasattr(cv2, "FaceDetectorYN_create")
except Exception as error:
    CV2_IMPORT_WARNING = f"{type(error).__name__}: {error}"
    cv2 = None  # type: ignore
    CV2_AVAILABLE = False
    CV2_VERSION = None
    CV2_CASCADES_DIR = None
    CV2_HAS_CASCADE = False
    CV2_HAS_YUNET = False


SUPPORTED_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".tif", ".tiff", ".webp"}


def diagnostic(stage: str, code: str, detail: str | Exception) -> dict[str, str]:
    if isinstance(detail, Exception):
        detail = f"{type(detail).__name__}: {detail}"
    return {"stage": stage, "code": code, "detail": detail}


def safe_filename(raw: str) -> str:
    return re.sub(r"[^a-zA-Z0-9._-]", "_", raw)


def norm_win_path(p: str | None) -> str:
    if not p:
        return ""
    return os.path.normpath(p.strip()).lower()


def parse_timestamp_seconds(val: Any) -> float | None:
    if val is None or val == "":
        return None
    text = str(val).strip()
    try:
        seconds = float(text)
    except ValueError:
        seconds = None
    if seconds is not None:
        return seconds if math.isfinite(seconds) else None
    try:
        match = re.fullmatch(r"(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?", text)
        if match:
            y, m, d, hh, mm, ss, fraction = match.groups()
            micro = int((fraction or "0").ljust(6, "0")[:6])
            dt = datetime(int(y), int(m), int(d), int(hh), int(mm), int(ss), micro, tzinfo=timezone.utc)
        else:
            dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.timestamp()
    except ValueError:
        return None


def parse_positive_float(val: Any) -> float | None:
    if val is None:
        return None
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        return float(val) if math.isfinite(val) and val > 0 else None
    text = str(val).strip().lower()
    frac = re.search(r"(\d+(?:\.\d+)?)\s*/\s*(\d+(?:\.\d+)?)", text)
    if frac:
        num, den = float(frac.group(1)), float(frac.group(2))
        return num / den if den > 0 and num > 0 else None
    num_m = re.search(r"(\d+(?:\.\d+)?)", text)
    if num_m:
        v = float(num_m.group(1))
        return v if v > 0 else None
    return None


def compute_ev100(aperture: Any, shutter: Any, iso: Any) -> float | None:
    n = parse_positive_float(aperture)
    t = parse_positive_float(shutter)
    s = parse_positive_float(iso)
    if n is None or t is None or s is None:
        return None
    try:
        return round(math.log2((n * n) / t) - math.log2(s / 100.0), 3)
    except (ValueError, ZeroDivisionError):
        return None


def read_exif_fields(img: Image.Image, diagnostics: list[dict[str, str]]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    raw = img.info.get("exif")
    if isinstance(raw, bytes) and raw:
        tiff = raw.removeprefix(b"Exif\x00\x00")
        if len(tiff) < 8 or not tiff.startswith((b"II\x2a\x00", b"MM\x00\x2a")):
            diagnostics.append(diagnostic("exif", "exif_parse_failed", "Invalid EXIF TIFF header"))
            return out
    try:
        exif = img.getexif()
        if not exif:
            return out
        tag_map = ExifTags.TAGS
        raw_named = {tag_map.get(k, str(k)): v for k, v in exif.items()}
        if hasattr(exif, "get_ifd"):
            try:
                exif_ifd = exif.get_ifd(0x8769)
                for k, v in exif_ifd.items():
                    raw_named[tag_map.get(k, str(k))] = v
            except Exception as error:
                diagnostics.append(diagnostic("exif", "exif_ifd_read_failed", error))
        if "DateTimeOriginal" in raw_named:
            out["dateTimeOriginal"] = str(raw_named["DateTimeOriginal"])
        if "Model" in raw_named:
            out["cameraModel"] = str(raw_named["Model"]).strip()
        if "LensModel" in raw_named:
            out["lens"] = str(raw_named["LensModel"]).strip()
        if "FNumber" in raw_named:
            out["aperture"] = float(raw_named["FNumber"])
        if "ExposureTime" in raw_named:
            out["shutterSpeed"] = float(raw_named["ExposureTime"])
        if "ISOSpeedRatings" in raw_named:
            iso_val = raw_named["ISOSpeedRatings"]
            if isinstance(iso_val, (tuple, list)) and iso_val:
                iso_val = iso_val[0]
            out["isoSpeedRating"] = int(iso_val)
        elif "PhotographicSensitivity" in raw_named:
            out["isoSpeedRating"] = int(raw_named["PhotographicSensitivity"])
        if "FocalLength" in raw_named:
            out["focalLength"] = float(raw_named["FocalLength"])
        if "Flash" in raw_named:
            out["flash"] = int(raw_named["Flash"])
        if "WhiteBalance" in raw_named:
            out["whiteBalance"] = str(raw_named["WhiteBalance"])
    except Exception as error:
        diagnostics.append(diagnostic("exif", "exif_parse_failed", error))
    return out


def extract_exif_dict(
    img: Image.Image, diagnostics: list[dict[str, str]] | None = None,
) -> dict[str, Any]:
    events: list[dict[str, str]] = []
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always", UserWarning)
        fields = read_exif_fields(img, events)
    events.extend(diagnostic("exif", "exif_parse_failed", str(item.message)) for item in caught
                  if issubclass(item.category, UserWarning))
    if diagnostics is not None:
        diagnostics.extend(events)
    else:
        for event in events:
            warnings.warn(f"{event['code']}: {event['detail']}", stacklevel=2)
    return fields


def preview_rgb(image: Image.Image, diagnostics: list[dict[str, str]]) -> np.ndarray:
    image.load()
    try:
        oriented = ImageOps.exif_transpose(image)
    except Exception as error:
        diagnostics.append(diagnostic("exif", "exif_orientation_failed", error))
        oriented = image
    return np.asarray(oriented.convert("RGB"), dtype=np.uint8)


def compute_dhash64(rgb: np.ndarray) -> int:
    gray = 0.2126 * rgb[:, :, 0] + 0.7152 * rgb[:, :, 1] + 0.0722 * rgb[:, :, 2]
    pil_g = Image.fromarray(np.clip(gray, 0, 255).astype(np.uint8), mode="L")
    resampling = Image.Resampling.BILINEAR if hasattr(Image, "Resampling") else Image.BILINEAR
    small = np.asarray(pil_g.resize((9, 8), resample=resampling), dtype=np.int16)
    bits = (small[:, 1:] > small[:, :-1]).flatten()
    h = 0
    for idx, b in enumerate(bits):
        if b:
            h |= 1 << (63 - idx)
    return h


def hamming_distance64(a: int, b: int) -> int:
    return (a ^ b).bit_count()


def rgb_to_lab_numpy(rgb: np.ndarray) -> np.ndarray:
    if CV2_AVAILABLE:
        lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB)
        return lab.astype(np.float32)
    arr = rgb.astype(np.float32) / 255.0
    l_ch = (0.2126 * arr[:, :, 0] + 0.7152 * arr[:, :, 1] + 0.0722 * arr[:, :, 2]) * 255.0
    a_ch = (arr[:, :, 0] - arr[:, :, 1]) * 127.0 + 128.0
    b_ch = (0.5 * (arr[:, :, 0] + arr[:, :, 1]) - arr[:, :, 2]) * 127.0 + 128.0
    return np.stack([l_ch, a_ch, b_ch], axis=2)


def compute_hsv_signature(rgb: np.ndarray) -> np.ndarray:
    if CV2_AVAILABLE:
        hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV)
        h = hsv[:, :, 0].astype(np.float32) / 180.0
        s = hsv[:, :, 1].astype(np.float32) / 255.0
        v = hsv[:, :, 2].astype(np.float32) / 255.0
    else:
        pil_hsv = Image.fromarray(rgb, mode="RGB").convert("HSV")
        hsv = np.asarray(pil_hsv, dtype=np.float32) / 255.0
        h, s, v = hsv[:, :, 0], hsv[:, :, 1], hsv[:, :, 2]

    h_hist, _ = np.histogram(h, bins=16, range=(0.0, 1.0001))
    s_hist, _ = np.histogram(s, bins=8, range=(0.0, 1.0001))
    v_hist, _ = np.histogram(v, bins=8, range=(0.0, 1.0001))
    vec = np.concatenate([h_hist, s_hist, v_hist]).astype(np.float32)
    norm = float(np.linalg.norm(vec))
    return vec / norm if norm > 0 else vec


def cosine_sim(v1: np.ndarray, v2: np.ndarray) -> float:
    denom = float(np.linalg.norm(v1) * np.linalg.norm(v2))
    if denom <= 1e-12:
        return 0.0
    return float(np.dot(v1, v2) / denom)


def laplacian_variance_gray(gray: np.ndarray) -> float:
    g = gray.astype(np.float32)
    if g.shape[0] < 3 or g.shape[1] < 3:
        return 0.0
    lap = g[:-2, 1:-1] + g[2:, 1:-1] + g[1:-1, :-2] + g[1:-1, 2:] - 4.0 * g[1:-1, 1:-1]
    return float(np.var(lap))


def compute_preview_metrics(rgb: np.ndarray) -> dict[str, Any]:
    h, w, _ = rgb.shape
    luma_f = 0.2126 * rgb[:, :, 0] + 0.7152 * rgb[:, :, 1] + 0.0722 * rgb[:, :, 2]
    luma_u8 = np.clip(np.round(luma_f), 0, 255).astype(np.uint8)
    total_px = float(luma_u8.size)

    mean_luma = float(np.mean(luma_f))
    p05, p50, p95 = [float(x) for x in np.percentile(luma_f, [5, 50, 95])]
    shadow_clip = float(np.sum(luma_u8 <= 1) / total_px)
    deep_shadow = float(np.sum(luma_u8 <= 8) / total_px)
    highlight_clip = float(np.sum(luma_u8 >= 254) / total_px)
    near_highlight = float(np.sum(luma_u8 >= 248) / total_px)

    scale = 512.0 / float(max(h, w))
    new_w = max(8, int(round(w * scale)))
    new_h = max(8, int(round(h * scale)))
    resamp = Image.Resampling.BOX if hasattr(Image, "Resampling") and scale < 1.0 else (
        Image.Resampling.BILINEAR if hasattr(Image, "Resampling") else Image.BILINEAR
    )
    gray_512 = np.asarray(Image.fromarray(luma_u8, mode="L").resize((new_w, new_h), resample=resamp), dtype=np.float32)
    sharpness = laplacian_variance_gray(gray_512)

    lab = rgb_to_lab_numpy(rgb)
    a_signed = lab[:, :, 1] - 128.0
    b_signed = lab[:, :, 2] - 128.0
    mean_a = float(np.mean(a_signed))
    mean_b = float(np.mean(b_signed))
    mid_mask = (luma_u8 >= 25) & (luma_u8 <= 230)
    if np.any(mid_mask):
        mid_a = float(np.mean(a_signed[mid_mask]))
        mid_b = float(np.mean(b_signed[mid_mask]))
    else:
        mid_a, mid_b = mean_a, mean_b

    mean_r = float(np.mean(rgb[:, :, 0]))
    mean_g = float(np.mean(rgb[:, :, 1]))
    mean_bl = float(np.mean(rgb[:, :, 2]))
    r_over_g = round(mean_r / max(1.0, mean_g), 4)
    b_over_g = round(mean_bl / max(1.0, mean_g), 4)

    return {
        "width": w,
        "height": h,
        "mean_luminance": round(mean_luma, 3),
        "median_luminance": round(p50, 3),
        "p05_luminance": round(p05, 3),
        "p95_luminance": round(p95, 3),
        "dynamic_range": round(p95 - p05, 3),
        "shadow_clip_fraction": round(shadow_clip, 5),
        "deep_shadow_fraction": round(deep_shadow, 5),
        "highlight_clip_fraction": round(highlight_clip, 5),
        "near_highlight_fraction": round(near_highlight, 5),
        "sharpness": round(sharpness, 3),
        "lab_a_mean": round(mean_a, 3),
        "lab_b_mean": round(mean_b, 3),
        "lab_mid_a": round(mid_a, 3),
        "lab_mid_b": round(mid_b, 3),
        "rgb_r_over_g": r_over_g,
        "rgb_b_over_g": b_over_g,
    }


def nms_boxes(boxes: list[tuple[int, int, int, int, str]], iou_thresh: float = 0.4) -> list[tuple[int, int, int, int, str]]:
    if not boxes:
        return []
    ordered = sorted(boxes, key=lambda b: b[2] * b[3], reverse=True)
    kept: list[tuple[int, int, int, int, str]] = []
    for box in ordered:
        x1, y1, w1, h1, _ = box
        overlap = False
        for kx, ky, kw, kh, _ in kept:
            ix1 = max(x1, kx)
            iy1 = max(y1, ky)
            ix2 = min(x1 + w1, kx + kw)
            iy2 = min(y1 + h1, ky + kh)
            if ix2 > ix1 and iy2 > iy1:
                inter = (ix2 - ix1) * (iy2 - iy1)
                union = (w1 * h1) + (kw * kh) - inter
                if union > 0 and (inter / union) >= iou_thresh:
                    overlap = True
                    break
        if not overlap:
            kept.append(box)
    return kept


class OpenCvFaceEyeInspector:
    """
    Conservative local face + eye inspector supporting:
    1. OpenCV FaceDetectorYN (`--yunet-model <onnx>` / `OPENCV_YUNET_MODEL` env),
    2. OpenCV 4.x Haar `CascadeClassifier` (when present in installed `cv2`),
    3. Pre-supplied `face_boxes` on manifest items (extracts crops + evaluates eye band).

    Invariant: When no local detector model is available OR zero faces are found,
    NEVER treat the photo as eyes-open — always emit `gray_zone` + review labels.
    """

    def __init__(
        self,
        *,
        yunet_model_path: str | None = None,
        min_face_px: int = 64,
        min_face_sharpness: float = 32.0,
    ):
        self.min_face_px = min_face_px
        self.min_face_sharpness = min_face_sharpness
        self.backend = "none"
        self.available = False
        self.reason = "opencv_unavailable"
        self.warnings: list[dict[str, str]] = []
        self.cascades_loaded: dict[str, str] = {}
        self.yunet_model = yunet_model_path or os.environ.get("OPENCV_YUNET_MODEL")
        self.face_primary = None
        self.face_alt = None
        self.profile = None
        self.eye_primary = None
        self.eye_glasses = None

        if not CV2_AVAILABLE:
            return

        # Priority 1: Local YuNet ONNX if present on disk
        if self.yunet_model and os.path.exists(self.yunet_model) and CV2_HAS_YUNET:
            self.backend = "yunet_onnx"
            self.available = True
            self.reason = "ok"
            return

        # Priority 2: OpenCV 4.x CascadeClassifier if exposed
        if CV2_HAS_CASCADE and CV2_CASCADES_DIR:
            def load_cascade(filename: str):
                p = os.path.join(CV2_CASCADES_DIR, filename)
                if not os.path.exists(p):
                    return None
                try:
                    clf = cv2.CascadeClassifier(p)
                except Exception as error:
                    self.warnings.append(diagnostic("face_detector", "cascade_load_failed", f"{filename}: {error}"))
                    return None
                if clf.empty():
                    return None
                self.cascades_loaded[filename] = p
                return clf

            self.face_primary = load_cascade("haarcascade_frontalface_default.xml")
            self.face_alt = load_cascade("haarcascade_frontalface_alt2.xml")
            self.profile = load_cascade("haarcascade_profileface.xml")
            self.eye_primary = load_cascade("haarcascade_eye.xml")
            self.eye_glasses = load_cascade("haarcascade_eye_tree_eyeglasses.xml")
            if self.face_primary is not None:
                self.backend = "opencv_haar_cascade"
                self.available = True
                self.reason = "ok"
                return

        self.backend = "none"
        self.available = False
        if not CV2_HAS_CASCADE:
            self.reason = "no_local_face_model_cv2_5_lacks_cascade_classifier_and_no_yunet_onnx"
        else:
            self.reason = "haar_cascades_missing_and_no_yunet_onnx"

    def _inspect_eye_band_gray(
        self,
        face_gray: np.ndarray,
        landmarks: tuple[tuple[float, float], tuple[float, float]] | None = None,
    ) -> dict[str, Any]:
        """
        Inspects ocular state inside a normalized 200x200 cropped frontal face.
        Uses Haar eye cascades if exposed OR sclera/pupil ocular gradient analysis around eye sockets.
        """
        face_200 = np.asarray(
            Image.fromarray(face_gray, mode="L").resize(
                (200, 200),
                resample=Image.Resampling.BICUBIC if hasattr(Image, "Resampling") else Image.BICUBIC,
            ),
            dtype=np.uint8,
        )

        # Eye socket patches (either centered on YuNet landmarks or standard normalized frontal face geometry)
        if landmarks is not None:
            (rx, ry), (lx, ly) = landmarks
            def patch_around(px: float, py: float):
                ix, iy = int(round(px)), int(round(py))
                x1, x2 = max(0, ix - 24), min(200, ix + 24)
                y1, y2 = max(0, iy - 16), min(200, iy + 16)
                return face_200[y1:y2, x1:x2]
            left_socket = patch_around(lx, ly)
            right_socket = patch_around(rx, ry)
        else:
            left_socket = face_200[52:96, 28:92]
            right_socket = face_200[52:96, 108:172]

        def socket_metrics(patch: np.ndarray) -> dict[str, float]:
            if patch.size < 25:
                return {"v_energy": 0.0, "contrast_iqr": 0.0, "sclera_bright_frac": 0.0, "pupil_dark_frac": 0.0}
            f = patch.astype(np.float32)
            v_diff = np.diff(f, axis=0)
            v_energy = float(np.var(v_diff))
            p95 = float(np.percentile(f, 95))
            p05 = float(np.percentile(f, 5))
            p50 = float(np.percentile(f, 50))
            sclera_frac = float(np.mean(f >= max(p50 + 30.0, 200.0)))
            pupil_frac = float(np.mean(f <= min(p50 - 30.0, 70.0)))
            return {
                "v_energy": v_energy,
                "contrast_iqr": p95 - p05,
                "sclera_bright_frac": sclera_frac,
                "pupil_dark_frac": pupil_frac,
            }

        lm = socket_metrics(left_socket)
        rm = socket_metrics(right_socket)
        avg_v = 0.5 * (lm["v_energy"] + rm["v_energy"])

        # If OpenCV Haar eye cascades are present, combine with ocular geometry
        eye_hits_nms: list[tuple[int, int, int, int, str]] = []
        if CV2_AVAILABLE and (self.eye_primary is not None or self.eye_glasses is not None):
            face_eq = cv2.equalizeHist(face_200)
            ocular_band = face_eq[30:115, :]
            raw_e: list[tuple[int, int, int, int, str]] = []
            for e_name, e_clf in [("eye_default", self.eye_primary), ("eye_eyeglasses", self.eye_glasses)]:
                if e_clf is None:
                    continue
                found_e = e_clf.detectMultiScale(ocular_band, scaleFactor=1.08, minNeighbors=4, minSize=(22, 16), maxSize=(85, 85))
                for (ex, ey, ew, eh) in (found_e if len(found_e) > 0 else []):
                    raw_e.append((int(ex), int(ey), int(ew), int(eh), e_name))
            eye_hits_nms = nms_boxes(raw_e, iou_thresh=0.35)

        left_eyes = [b for b in eye_hits_nms if (b[0] + b[2] * 0.5) < 100]
        right_eyes = [b for b in eye_hits_nms if (b[0] + b[2] * 0.5) >= 100]

        if self.eye_primary is not None:
            if left_eyes and right_eyes and avg_v >= 28.0:
                return {
                    "eye_status": "open",
                    "gray_zone_reason": None,
                    "eyes_detected_count": len(eye_hits_nms),
                    "ocular_vertical_energy": round(avg_v, 2),
                    "review_label": "spot_check_optional",
                }
            if not left_eyes and not right_eyes and avg_v < 80.0:
                return {
                    "eye_status": "likely_closed",
                    "gray_zone_reason": None,
                    "eyes_detected_count": 0,
                    "ocular_vertical_energy": round(avg_v, 2),
                    "review_label": "human_review_required",
                }
            return {
                "eye_status": "gray_zone",
                "gray_zone_reason": "single_eye_or_ambiguous_haar_evidence",
                "eyes_detected_count": len(eye_hits_nms),
                "ocular_vertical_energy": round(avg_v, 2),
                "review_label": "human_or_agent_review_required",
            }

        # When Haar eye cascades aren't present (e.g. YuNet landmarks or provided face_boxes in cv2 5.0):
        # Use conservative sclera+pupil+vertical-energy bounds, defaulting uncertain regions to gray_zone!
        both_high_contrast = (
            lm["sclera_bright_frac"] >= 0.04 and rm["sclera_bright_frac"] >= 0.04
            and lm["pupil_dark_frac"] >= 0.03 and rm["pupil_dark_frac"] >= 0.03
            and lm["v_energy"] >= 180.0 and rm["v_energy"] >= 180.0
        )
        both_flat_closed = (
            lm["sclera_bright_frac"] < 0.015 and rm["sclera_bright_frac"] < 0.015
            and lm["pupil_dark_frac"] < 0.015 and rm["pupil_dark_frac"] < 0.015
            and lm["contrast_iqr"] < 95.0 and rm["contrast_iqr"] < 95.0
            and avg_v < 260.0
        )
        if both_high_contrast:
            return {
                "eye_status": "open",
                "gray_zone_reason": None,
                "eyes_detected_count": 2,
                "ocular_vertical_energy": round(avg_v, 2),
                "review_label": "agent_or_human_spot_check",
            }
        if both_flat_closed:
            return {
                "eye_status": "likely_closed",
                "gray_zone_reason": None,
                "eyes_detected_count": 0,
                "ocular_vertical_energy": round(avg_v, 2),
                "review_label": "human_review_required",
            }
        return {
            "eye_status": "gray_zone",
            "gray_zone_reason": "ocular_contrast_ambiguous_requires_visual_review",
            "eyes_detected_count": 0,
            "ocular_vertical_energy": round(avg_v, 2),
            "review_label": "human_or_agent_review_required",
        }

    def inspect_photo(
        self,
        photo_id: str,
        rgb: np.ndarray,
        crops_dir: Path,
        provided_face_boxes: list[dict[str, Any] | list[int]] | None = None,
    ) -> dict[str, Any]:
        h, w, _ = rgb.shape
        detections: list[dict[str, Any]] = []
        used_backend = self.backend

        # Explicit manifest-provided face boxes override/assist when supplied (or empty [] means 0 faces explicitly tested)
        if provided_face_boxes is not None:
            used_backend = "provided_face_boxes"
            for fb in provided_face_boxes:
                if isinstance(fb, dict):
                    x, y, fw, fh = int(fb["x"]), int(fb["y"]), int(fb["w"]), int(fb["h"])
                    det_name = str(fb.get("detector", "provided"))
                    is_prof = bool(fb.get("is_profile", False))
                    lms = fb.get("eye_landmarks")
                else:
                    x, y, fw, fh = int(fb[0]), int(fb[1]), int(fb[2]), int(fb[3])
                    det_name = "provided"
                    is_prof = False
                    lms = None
                detections.append({
                    "bbox": (x, y, fw, fh),
                    "detector": det_name,
                    "is_profile": is_prof,
                    "eye_landmarks": lms,
                })
        elif not self.available:
            return unavailable_eye_report(used_backend, self.reason)
        elif self.backend == "yunet_onnx":
            detector = cv2.FaceDetectorYN_create(self.yunet_model, "", (w, h), 0.6, 0.3, 5000)
            bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
            _, raw_faces = detector.detect(bgr)
            if raw_faces is not None:
                for row in raw_faces:
                    x, y, fw, fh = [int(round(v)) for v in row[:4]]
                    rx, ry, lx, ly = float(row[4]), float(row[5]), float(row[6]), float(row[7])
                    detections.append({
                        "bbox": (x, y, fw, fh),
                        "detector": "yunet_onnx",
                        "is_profile": False,
                        "eye_landmarks": ((rx, ry), (lx, ly)),
                    })
        elif self.backend == "opencv_haar_cascade":
            scale = 1.0
            max_dim = max(h, w)
            if max_dim < 600:
                scale = 800.0 / float(max_dim)
            elif max_dim > 1600:
                scale = 1280.0 / float(max_dim)
            work_rgb = rgb if abs(scale - 1.0) < 0.05 else cv2.resize(
                rgb, (max(32, int(round(w * scale))), max(32, int(round(h * scale)))),
                interpolation=cv2.INTER_CUBIC if scale > 1.0 else cv2.INTER_AREA,
            )
            gray_eq = cv2.equalizeHist(cv2.cvtColor(work_rgb, cv2.COLOR_RGB2GRAY))
            raw_frontal: list[tuple[int, int, int, int, str]] = []
            for dname, clf in [("frontal_default", self.face_primary), ("frontal_alt2", self.face_alt)]:
                if clf is None:
                    continue
                found = clf.detectMultiScale(gray_eq, scaleFactor=1.1, minNeighbors=4, minSize=(36, 36))
                for (x, y, fw, fh) in (found if len(found) > 0 else []):
                    raw_frontal.append((int(x), int(y), int(fw), int(fh), dname))
            frontal = nms_boxes(raw_frontal, iou_thresh=0.4)
            for (wx, wy, wfw, wfh, dname) in frontal:
                detections.append({
                    "bbox": (
                        max(0, int(round(wx / scale))),
                        max(0, int(round(wy / scale))),
                        max(1, int(round(wfw / scale))),
                        max(1, int(round(wfh / scale))),
                    ),
                    "detector": dname,
                    "is_profile": False,
                    "eye_landmarks": None,
                })
            if not detections and self.profile is not None:
                prof_raw: list[tuple[int, int, int, int, str]] = []
                prof = self.profile.detectMultiScale(gray_eq, scaleFactor=1.1, minNeighbors=4, minSize=(40, 40))
                for (x, y, fw, fh) in (prof if len(prof) > 0 else []):
                    prof_raw.append((int(x), int(y), int(fw), int(fh), "profile_left"))
                for (wx, wy, wfw, wfh, dname) in nms_boxes(prof_raw, iou_thresh=0.4):
                    detections.append({
                        "bbox": (
                            max(0, int(round(wx / scale))),
                            max(0, int(round(wy / scale))),
                            max(1, int(round(wfw / scale))),
                            max(1, int(round(wfh / scale))),
                        ),
                        "detector": dname,
                        "is_profile": True,
                        "eye_landmarks": None,
                    })

        if not detections:
            # STRICT INVARIANT: Never mark no-face-detected as eyes open!
            return {
                "detector_backend": used_backend,
                "face_detector_available": True,
                "face_count": 0,
                "faces": [],
                "eye_summary": "gray_zone",
                "gray_zone_reason": "no_face_detected",
                "review_labels": {
                    "agent_review_required": True,
                    "human_review_required": True,
                    "inspect_crops": [],
                    "suggested_action": "No face detected; never treat as eyes open — review frame manually or via vision agent.",
                },
            }

        crops_dir.mkdir(parents=True, exist_ok=True)
        face_reports: list[dict[str, Any]] = []

        for idx, det in enumerate(detections):
            ox, oy, ofw, ofh = det["bbox"]
            ox = max(0, min(w - 1, ox))
            oy = max(0, min(h - 1, oy))
            ofw = max(1, min(w - ox, ofw))
            ofh = max(1, min(h - oy, ofh))

            pad_x = int(round(ofw * 0.18))
            pad_y = int(round(ofh * 0.18))
            cx1, cy1 = max(0, ox - pad_x), max(0, oy - pad_y)
            cx2, cy2 = min(w, ox + ofw + pad_x), min(h, oy + ofh + pad_y)

            face_crop_rgb = rgb[cy1:cy2, cx1:cx2]
            crop_name = f"{safe_filename(photo_id)}_face{idx}.jpg"
            crop_path = str(crops_dir / crop_name)
            Image.fromarray(face_crop_rgb, mode="RGB").save(crop_path, format="JPEG", quality=92)

            tight_rgb = rgb[oy:oy + ofh, ox:ox + ofw]
            tight_gray = np.clip(
                np.round(0.2126 * tight_rgb[:, :, 0] + 0.7152 * tight_rgb[:, :, 1] + 0.0722 * tight_rgb[:, :, 2]),
                0,
                255,
            ).astype(np.uint8)
            g160 = np.asarray(
                Image.fromarray(tight_gray, mode="L").resize(
                    (160, 160),
                    resample=Image.Resampling.BILINEAR if hasattr(Image, "Resampling") else Image.BILINEAR,
                ),
                dtype=np.float32,
            )
            face_sharpness = round(laplacian_variance_gray(g160), 3)

            if det["is_profile"]:
                face_reports.append({
                    "face_index": idx,
                    "detector": det["detector"],
                    "is_profile": True,
                    "bbox_px": [ox, oy, ofw, ofh],
                    "crop_path": crop_path,
                    "face_sharpness": face_sharpness,
                    "eye_status": "gray_zone",
                    "gray_zone_reason": "profile_face",
                    "eyes_detected_count": 0,
                    "review_label": "human_or_agent_review_required",
                })
                continue

            if min(ofw, ofh) < self.min_face_px:
                face_reports.append({
                    "face_index": idx,
                    "detector": det["detector"],
                    "is_profile": False,
                    "bbox_px": [ox, oy, ofw, ofh],
                    "crop_path": crop_path,
                    "face_sharpness": face_sharpness,
                    "eye_status": "gray_zone",
                    "gray_zone_reason": "small_face",
                    "eyes_detected_count": 0,
                    "review_label": "human_or_agent_review_required",
                })
                continue

            if face_sharpness < self.min_face_sharpness:
                face_reports.append({
                    "face_index": idx,
                    "detector": det["detector"],
                    "is_profile": False,
                    "bbox_px": [ox, oy, ofw, ofh],
                    "crop_path": crop_path,
                    "face_sharpness": face_sharpness,
                    "eye_status": "gray_zone",
                    "gray_zone_reason": "low_face_sharpness",
                    "eyes_detected_count": 0,
                    "review_label": "human_or_agent_review_required",
                })
                continue

            norm_landmarks = None
            if det["eye_landmarks"] is not None:
                (rx, ry), (lx, ly) = det["eye_landmarks"]
                norm_landmarks = (
                    ((rx - ox) * 200.0 / float(ofw), (ry - oy) * 200.0 / float(ofh)),
                    ((lx - ox) * 200.0 / float(ofw), (ly - oy) * 200.0 / float(ofh)),
                )

            eye_res = self._inspect_eye_band_gray(tight_gray, landmarks=norm_landmarks)
            face_reports.append({
                "face_index": idx,
                "detector": det["detector"],
                "is_profile": False,
                "bbox_px": [ox, oy, ofw, ofh],
                "crop_path": crop_path,
                "face_sharpness": face_sharpness,
                **eye_res,
            })

        statuses = [f["eye_status"] for f in face_reports]
        if any(s == "likely_closed" for s in statuses):
            summary_status = "attention_likely_closed"
            gz_top = None
        elif any(s == "gray_zone" for s in statuses):
            summary_status = "gray_zone"
            gz_top = next((f["gray_zone_reason"] for f in face_reports if f["eye_status"] == "gray_zone"), "ambiguous")
        else:
            summary_status = "all_faces_eyes_open"
            gz_top = None

        needs_review = summary_status != "all_faces_eyes_open"
        return {
            "detector_backend": used_backend,
            "face_detector_available": True,
            "face_count": len(face_reports),
            "faces": face_reports,
            "eye_summary": summary_status,
            "gray_zone_reason": gz_top,
            "review_labels": {
                "agent_review_required": needs_review,
                "human_review_required": needs_review,
                "inspect_crops": [f["crop_path"] for f in face_reports],
                "suggested_action": (
                    "All detected large sharp faces passed local ocular check; face crops saved for audit."
                    if not needs_review
                    else "Inspect saved face crop(s) before final cull decision."
                ),
            },
        }


def unavailable_eye_report(backend: str, reason: str) -> dict[str, Any]:
    return {
        "detector_backend": backend,
        "face_detector_available": False,
        "reason": reason,
        "face_count": 0,
        "faces": [],
        "eye_summary": "gray_zone",
        "gray_zone_reason": reason,
        "review_labels": {
            "agent_review_required": True,
            "human_review_required": True,
            "inspect_crops": [],
            "suggested_action": "Local face model unavailable in runtime; inspect full preview manually or provide --yunet-model ONNX weights.",
        },
    }


def load_input_records(
    images_dir: str | None,
    metadata_json: str | None,
    manifest_json: str | None,
    diagnostics: list[dict[str, str]] | None = None,
) -> list[dict[str, Any]]:
    meta_by_id: dict[str, dict[str, Any]] = {}
    meta_by_path: dict[str, dict[str, Any]] = {}
    meta_by_name: dict[str, dict[str, Any]] = {}

    def index_meta_rows(rows: list[dict[str, Any]]):
        for row in rows:
            pid = str(row.get("id") or row.get("photo_id") or "")
            if pid:
                meta_by_id[pid] = row
            p = row.get("path") or row.get("source_path") or row.get("image_path")
            if p:
                meta_by_path[norm_win_path(p)] = row
                meta_by_name[Path(p).name.lower()] = row
            fn = row.get("filename")
            if fn:
                meta_by_name[str(fn).lower()] = row

    if metadata_json:
        raw_meta = json.loads(Path(metadata_json).read_text(encoding="utf-8"))
        rows = raw_meta.get("photos", raw_meta) if isinstance(raw_meta, dict) else raw_meta
        if isinstance(rows, list):
            index_meta_rows(rows)
        elif diagnostics is not None:
            diagnostics.append(diagnostic("input", "metadata_rows_unavailable", "Expected a list of Lightroom photo metadata records"))

    records: list[dict[str, Any]] = []
    if manifest_json:
        raw_man = json.loads(Path(manifest_json).read_text(encoding="utf-8"))
        items = raw_man.get("photos", raw_man) if isinstance(raw_man, dict) else raw_man
        for idx, item in enumerate(items):
            p = item.get("preview_path") or item.get("image_path") or item.get("path") or item.get("source_path")
            pid = str(item.get("photo_id") or item.get("id") or (Path(p).stem if p else f"item_{idx}"))
            merged = {}
            matched = meta_by_id.get(pid) or (meta_by_path.get(norm_win_path(p)) if p else None) or (
                meta_by_name.get(Path(p).name.lower()) if p else None
            )
            if matched:
                merged.update(matched)
            merged.update(item)
            merged["photo_id"] = pid
            merged["image_path"] = str(Path(p)) if p else None
            records.append(merged)

    if images_dir:
        seen_paths = {norm_win_path(r.get("image_path")) for r in records if r.get("image_path")}
        root = Path(images_dir)
        files = sorted(
            [f for f in root.iterdir() if f.is_file() and f.suffix.lower() in SUPPORTED_IMAGE_EXTS],
            key=lambda p: p.name.lower(),
        )
        for fp in files:
            if norm_win_path(str(fp)) in seen_paths:
                continue
            stem_match = meta_by_id.get(fp.stem) or meta_by_name.get(fp.name.lower()) or meta_by_path.get(norm_win_path(str(fp)))
            merged = dict(stem_match) if stem_match else {}
            pid = str(merged.get("id") or merged.get("photo_id") or fp.stem)
            merged["photo_id"] = pid
            merged["image_path"] = str(fp)
            merged.setdefault("filename", fp.name)
            records.append(merged)

    if not records:
        raise ValueError("No input photos loaded; supply --images-dir and/or --manifest.")
    return records


def median_and_mad(values: list[float], min_mad: float = 1.0) -> tuple[float, float]:
    if not values:
        return 0.0, min_mad
    arr = np.asarray(values, dtype=np.float64)
    med = float(np.median(arr))
    mad = float(np.median(np.abs(arr - med)))
    return med, max(min_mad, mad)


def run_triage(
    *,
    images_dir: str | None = None,
    metadata_json: str | None = None,
    manifest_json: str | None = None,
    out_dir: str,
    yunet_model_path: str | None = None,
    burst_gap_seconds: float = 5.0,
    burst_max_hamming: int = 22,
    lighting_ev_tol: float = 1.25,
    lighting_hist_sim: float = 0.78,
    dup_time_window: float = 10.0,
    dup_max_hamming: int = 10,
    min_face_px: int = 64,
    sharpness_min_threshold: float = 45.0,
) -> dict[str, Any]:
    out_path = Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)
    crops_dir = out_path / "face_crops"

    environment_warnings: list[dict[str, str]] = []
    if not CV2_AVAILABLE:
        environment_warnings.append(diagnostic("environment", "opencv_unavailable", CV2_IMPORT_WARNING or "OpenCV did not load"))
    records = load_input_records(images_dir, metadata_json, manifest_json, environment_warnings)
    inspector = OpenCvFaceEyeInspector(yunet_model_path=yunet_model_path, min_face_px=min_face_px)
    environment_warnings.extend(inspector.warnings)
    if CV2_AVAILABLE and not inspector.available:
        environment_warnings.append(diagnostic("face_detector", "face_detector_unavailable", inspector.reason))

    analyzed: list[dict[str, Any]] = []
    dhashes: dict[str, int] = {}
    hsv_sigs: dict[str, np.ndarray] = {}

    for rec in records:
        pid = str(rec["photo_id"])
        img_path = rec.get("image_path")
        photo_warnings: list[dict[str, str]] = []
        error_code = None
        try:
            if not img_path:
                raise FileNotFoundError("No image path supplied")
            with Image.open(img_path) as im:
                exif_fallback = extract_exif_dict(im, photo_warnings)
                rgb = preview_rgb(im, photo_warnings)
        except FileNotFoundError as error:
            error_code = "image_file_not_found"
            photo_warnings.append(diagnostic("decode", error_code, error))
        except Exception as error:
            error_code = "image_decode_failed"
            photo_warnings.append(diagnostic("decode", error_code, error))
        if error_code:
            analyzed.append({"photo_id": pid, "image_path": img_path, "error": error_code,
                             "warnings": photo_warnings})
            continue

        meta = dict(exif_fallback)
        meta.update({k: v for k, v in rec.items() if v is not None})

        capture_time = meta.get("capture_time")
        if capture_time is None:
            capture_time = meta.get("dateTimeOriginal")
        ts = parse_timestamp_seconds(capture_time)
        if ts is None and capture_time not in (None, ""):
            photo_warnings.append(diagnostic("metadata", "capture_time_invalid", str(capture_time)))
        exposure = (meta.get("aperture"), meta.get("shutterSpeed"), meta.get("isoSpeedRating"))
        ev100 = compute_ev100(*exposure)
        if ev100 is None and all(value is not None for value in exposure):
            photo_warnings.append(diagnostic("metadata", "exposure_metadata_invalid", "Could not calculate EV100"))
        metrics = compute_preview_metrics(rgb)
        dhash_val = compute_dhash64(rgb)
        hsv_sig = compute_hsv_signature(rgb)
        try:
            eye_report = inspector.inspect_photo(pid, rgb, crops_dir, provided_face_boxes=meta.get("face_boxes"))
        except Exception as error:
            photo_warnings.append(diagnostic("face_detector", "face_inspection_failed", error))
            eye_report = unavailable_eye_report(inspector.backend, "face_inspection_failed")

        dhashes[pid] = dhash_val
        hsv_sigs[pid] = hsv_sig

        analyzed.append({
            "photo_id": pid,
            "filename": meta.get("filename") or Path(img_path).name,
            "image_path": str(Path(img_path).resolve()),
            "timestamp_sec": ts,
            "dateTimeOriginal": meta.get("dateTimeOriginal"),
            "cameraModel": meta.get("cameraModel"),
            "lens": meta.get("lens"),
            "focalLength": meta.get("focalLength"),
            "ev100": ev100,
            "flash": meta.get("flash"),
            "whiteBalance": meta.get("whiteBalance"),
            "existing_rating": meta.get("rating", 0),
            "existing_pickStatus": meta.get("pickStatus", 0),
            "dhash_hex": f"{dhash_val:016x}",
            "metrics": metrics,
            "eye_face": eye_report,
            "exposure_anomalies": [],
            "color_anomalies": [],
            "sharpness_anomalies": [],
            "warnings": photo_warnings,
        })

    valid = [a for a in analyzed if "error" not in a]

    timestamped = sorted([a for a in valid if a["timestamp_sec"] is not None], key=lambda x: (x["timestamp_sec"], x["photo_id"]))
    unclassified_time = [a["photo_id"] for a in valid if a["timestamp_sec"] is None]
    shutter_bursts: list[dict[str, Any]] = []
    if timestamped:
        cur_burst = [timestamped[0]]
        for item in timestamped[1:]:
            prev = cur_burst[-1]
            dt = item["timestamp_sec"] - prev["timestamp_sec"]
            same_cam = (not item["cameraModel"] or not prev["cameraModel"] or item["cameraModel"] == prev["cameraModel"])
            h_dist = hamming_distance64(dhashes[item["photo_id"]], dhashes[prev["photo_id"]])
            if dt <= burst_gap_seconds and same_cam and h_dist <= burst_max_hamming:
                cur_burst.append(item)
            else:
                shutter_bursts.append({"items": cur_burst})
                cur_burst = [item]
        shutter_bursts.append({"items": cur_burst})

    formatted_bursts: list[dict[str, Any]] = []
    for idx, b in enumerate(shutter_bursts, start=1):
        items = b["items"]
        bid = f"burst_{idx:03d}"
        for it in items:
            it["shutter_burst_id"] = bid
        formatted_bursts.append({
            "burst_id": bid,
            "count": len(items),
            "is_singleton": len(items) == 1,
            "start_timestamp_sec": items[0]["timestamp_sec"],
            "end_timestamp_sec": items[-1]["timestamp_sec"],
            "duration_seconds": round(items[-1]["timestamp_sec"] - items[0]["timestamp_sec"], 3),
            "member_ids": [x["photo_id"] for x in items],
        })

    n_valid = len(valid)
    parent = list(range(n_valid))

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    for i in range(n_valid):
        for j in range(i + 1, n_valid):
            a, b = valid[i], valid[j]
            if a["cameraModel"] and b["cameraModel"] and a["cameraModel"] != b["cameraModel"]:
                continue
            if a["flash"] is not None and b["flash"] is not None and bool(int(a["flash"]) & 1) != bool(int(b["flash"]) & 1):
                continue
            if a["ev100"] is not None and b["ev100"] is not None:
                if abs(a["ev100"] - b["ev100"]) > lighting_ev_tol:
                    continue
            sim = cosine_sim(hsv_sigs[a["photo_id"]], hsv_sigs[b["photo_id"]])
            dluma = abs(a["metrics"]["mean_luminance"] - b["metrics"]["mean_luminance"])
            d_ab = math.hypot(a["metrics"]["lab_mid_a"] - b["metrics"]["lab_mid_a"], a["metrics"]["lab_mid_b"] - b["metrics"]["lab_mid_b"])
            if sim >= lighting_hist_sim and (a["ev100"] is not None and b["ev100"] is not None or (dluma <= 42.0 and d_ab <= 18.0)):
                union(i, j)

    light_buckets: dict[int, list[dict[str, Any]]] = {}
    for idx, item in enumerate(valid):
        light_buckets.setdefault(find(idx), []).append(item)

    same_lighting_groups: list[dict[str, Any]] = []
    for _, members in sorted(light_buckets.items(), key=lambda kv: -len(kv[1])):
        gid = f"light_{len(same_lighting_groups) + 1:03d}"
        med_luma, mad_luma = median_and_mad([m["metrics"]["mean_luminance"] for m in members], min_mad=8.0)
        med_a, _ = median_and_mad([m["metrics"]["lab_mid_a"] for m in members], min_mad=2.0)
        med_b, _ = median_and_mad([m["metrics"]["lab_mid_b"] for m in members], min_mad=2.0)
        med_sharp, _ = median_and_mad([m["metrics"]["sharpness"] for m in members], min_mad=10.0)

        for m in members:
            m["lighting_group_id"] = gid
            met = m["metrics"]
            if met["highlight_clip_fraction"] >= 0.08 or met["mean_luminance"] >= 218.0:
                m["exposure_anomalies"].append("severe_overexposure_or_highlight_clipping")
            if met["shadow_clip_fraction"] >= 0.12 or met["mean_luminance"] <= 38.0:
                m["exposure_anomalies"].append("severe_underexposure_or_shadow_clipping")
            if met["dynamic_range"] < 42.0 and 38.0 < met["mean_luminance"] < 218.0:
                m["exposure_anomalies"].append("flat_low_dynamic_range")
            if len(members) >= 3 and abs(met["mean_luminance"] - med_luma) >= max(24.0, 2.8 * mad_luma):
                direction = "bright" if met["mean_luminance"] > med_luma else "dark"
                m["exposure_anomalies"].append(f"group_exposure_outlier_{direction}")

            if met["lab_mid_b"] >= 18.0 or met["lab_b_mean"] >= 22.0:
                m["color_anomalies"].append("strong_warm_yellow_cast")
            elif met["lab_mid_b"] <= -18.0 or met["lab_b_mean"] <= -22.0:
                m["color_anomalies"].append("strong_cool_blue_cast")
            if met["lab_mid_a"] >= 16.0 or met["lab_a_mean"] >= 20.0:
                m["color_anomalies"].append("strong_magenta_tint_cast")
            elif met["lab_mid_a"] <= -16.0 or met["lab_a_mean"] <= -20.0:
                m["color_anomalies"].append("strong_green_tint_cast")
            if len(members) >= 3 and math.hypot(met["lab_mid_a"] - med_a, met["lab_mid_b"] - med_b) >= 12.0:
                m["color_anomalies"].append("group_wb_drift_outlier")

            if met["sharpness"] < sharpness_min_threshold:
                m["sharpness_anomalies"].append("globally_soft_below_threshold")
            elif len(members) >= 3 and met["sharpness"] < 0.35 * med_sharp:
                m["sharpness_anomalies"].append("group_relative_soft_outlier")
            for face in m["eye_face"].get("faces", []):
                if face["face_sharpness"] < inspector.min_face_sharpness:
                    if "subject_face_soft" not in m["sharpness_anomalies"]:
                        m["sharpness_anomalies"].append("subject_face_soft")

        def score_member(m: dict[str, Any]) -> float:
            s = m["metrics"]["sharpness"]
            if m["exposure_anomalies"]:
                s *= 0.4
            if m["color_anomalies"]:
                s *= 0.6
            if m["eye_face"]["eye_summary"] == "attention_likely_closed":
                s *= 0.2
            elif m["eye_face"]["eye_summary"] == "all_faces_eyes_open":
                s *= 1.25
            return s

        best_anchor = max(members, key=score_member)
        same_lighting_groups.append({
            "lighting_group_id": gid,
            "count": len(members),
            "median_luminance": round(med_luma, 3),
            "median_lab_ab": [round(med_a, 3), round(med_b, 3)],
            "median_sharpness": round(med_sharp, 3),
            "advisory_anchor_id": best_anchor["photo_id"],
            "member_ids": [m["photo_id"] for m in members],
        })

    dup_parent = list(range(n_valid))

    def dfind(x: int) -> int:
        while dup_parent[x] != x:
            dup_parent[x] = dup_parent[dup_parent[x]]
            x = dup_parent[x]
        return x

    def dunion(a: int, b: int) -> None:
        ra, rb = dfind(a), dfind(b)
        if ra != rb:
            dup_parent[rb] = ra

    for i in range(n_valid):
        for j in range(i + 1, n_valid):
            a, b = valid[i], valid[j]
            hdist = hamming_distance64(dhashes[a["photo_id"]], dhashes[b["photo_id"]])
            if a["timestamp_sec"] is not None and b["timestamp_sec"] is not None:
                if abs(a["timestamp_sec"] - b["timestamp_sec"]) <= dup_time_window and hdist <= dup_max_hamming:
                    dunion(i, j)
            elif hdist <= min(4, dup_max_hamming):
                dunion(i, j)

    dup_buckets: dict[int, list[dict[str, Any]]] = {}
    for idx, item in enumerate(valid):
        dup_buckets.setdefault(dfind(idx), []).append(item)

    duplicate_groups: list[dict[str, Any]] = []
    for _, grp in dup_buckets.items():
        if len(grp) < 2:
            continue
        gid = f"dup_{len(duplicate_groups) + 1:03d}"
        ranked = sorted(
            grp,
            key=lambda m: (
                1 if m["eye_face"]["eye_summary"] == "all_faces_eyes_open" else (0 if m["eye_face"]["eye_summary"] == "gray_zone" else -1),
                0 if not m["exposure_anomalies"] else -1,
                m["metrics"]["sharpness"],
            ),
            reverse=True,
        )
        duplicate_groups.append({
            "duplicate_group_id": gid,
            "count": len(grp),
            "member_ids": [x["photo_id"] for x in grp],
            "advisory_best_candidate_id": ranked[0]["photo_id"],
            "advisory_only": True,
        })

    report = {
        "schema": "lightroom-photo-triage-report/v1",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "environment": {
            "opencv_available": CV2_AVAILABLE,
            "opencv_version": CV2_VERSION,
            "opencv_has_cascade_classifier": CV2_HAS_CASCADE,
            "opencv_has_yunet": CV2_HAS_YUNET,
            "active_face_detector_backend": inspector.backend,
            "face_detector_reason": inspector.reason,
            "warnings": environment_warnings,
        },
        "parameters": {
            "burst_gap_seconds": burst_gap_seconds,
            "burst_max_hamming": burst_max_hamming,
            "lighting_ev_tol": lighting_ev_tol,
            "lighting_hist_sim": lighting_hist_sim,
            "dup_time_window": dup_time_window,
            "dup_max_hamming": dup_max_hamming,
            "min_face_px": min_face_px,
            "sharpness_min_threshold": sharpness_min_threshold,
        },
        "summary": {
            "total_input_records": len(records),
            "analyzed_valid_photos": len(valid),
            "warning_photo_count": sum(bool(photo["warnings"]) for photo in analyzed),
            "total_warnings": len(environment_warnings) + sum(len(photo["warnings"]) for photo in analyzed),
            "shutter_burst_group_count": len(formatted_bursts),
            "same_lighting_group_count": len(same_lighting_groups),
            "duplicate_group_count": len(duplicate_groups),
            "exposure_anomaly_photo_count": sum(1 for a in valid if a["exposure_anomalies"]),
            "color_anomaly_photo_count": sum(1 for a in valid if a["color_anomalies"]),
            "sharpness_anomaly_photo_count": sum(1 for a in valid if a["sharpness_anomalies"]),
            "eye_open_confirmed_count": sum(1 for a in valid if a["eye_face"]["eye_summary"] == "all_faces_eyes_open"),
            "eye_likely_closed_count": sum(1 for a in valid if a["eye_face"]["eye_summary"] == "attention_likely_closed"),
            "eye_gray_zone_count": sum(1 for a in valid if a["eye_face"]["eye_summary"] == "gray_zone"),
            "unclassified_no_timestamp_ids": unclassified_time,
        },
        "shutter_burst_groups": formatted_bursts,
        "same_lighting_groups": same_lighting_groups,
        "duplicate_groups": duplicate_groups,
        "exposure_anomalies": [
            {"photo_id": a["photo_id"], "flags": a["exposure_anomalies"], "metrics": a["metrics"]}
            for a in valid if a["exposure_anomalies"]
        ],
        "color_anomalies": [
            {"photo_id": a["photo_id"], "flags": a["color_anomalies"], "metrics": a["metrics"]}
            for a in valid if a["color_anomalies"]
        ],
        "sharpness_and_eye_report": [
            {
                "photo_id": a["photo_id"],
                "sharpness": a["metrics"]["sharpness"],
                "sharpness_anomalies": a["sharpness_anomalies"],
                "eye_face": a["eye_face"],
            }
            for a in valid
        ],
        "photos": analyzed,
    }

    report_path = out_path / "triage_report.json"
    report_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")

    md_lines = [
        "# Photo Triage Report",
        "",
        f"- Face detector backend: `{inspector.backend}` ({inspector.reason})",
        f"- Valid photos analyzed: {report['summary']['analyzed_valid_photos']} / {report['summary']['total_input_records']}",
        f"- Diagnostic warnings: {report['summary']['total_warnings']} ({report['summary']['warning_photo_count']} photos with warnings)",
        f"- Shutter burst groups: {report['summary']['shutter_burst_group_count']}",
        f"- Same-lighting groups: {report['summary']['same_lighting_group_count']}",
        f"- Duplicate groups: {report['summary']['duplicate_group_count']}",
        f"- Exposure anomalies: {report['summary']['exposure_anomaly_photo_count']}",
        f"- Color anomalies: {report['summary']['color_anomaly_photo_count']}",
        f"- Sharpness anomalies: {report['summary']['sharpness_anomaly_photo_count']}",
        f"- Eye check (`all_faces_eyes_open` / `attention_likely_closed` / `gray_zone`): "
        f"{report['summary']['eye_open_confirmed_count']} / {report['summary']['eye_likely_closed_count']} / {report['summary']['eye_gray_zone_count']}",
        "",
        f"Full JSON: `{report_path}`",
    ]
    (out_path / "triage_summary.md").write_text("\n".join(md_lines) + "\n", encoding="utf-8")
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description="Standalone Lightroom photo grouping, anomaly & eye/sharpness triage module")
    parser.add_argument("--images-dir", help="Directory of exported/preview JPEG/PNG/TIFF images")
    parser.add_argument("--metadata-json", help="Optional Lightroom get_photo_metadata / export_photo_metadata JSON")
    parser.add_argument("--manifest", help="Optional photo manifest JSON")
    parser.add_argument("--out-dir", required=True, help="Output directory for triage_report.json and face_crops/")
    model_default = Path(__file__).resolve().parents[3] / "runtime/lightroom/models/face_detection_yunet_2026may.onnx"
    parser.add_argument("--yunet-model", default=str(model_default) if model_default.is_file() else None,
                        help="Path to a local YuNet model (defaults to the project copy when installed)")
    parser.add_argument("--burst-gap", type=float, default=5.0)
    parser.add_argument("--burst-hamming", type=int, default=22)
    parser.add_argument("--lighting-ev-tol", type=float, default=1.25)
    parser.add_argument("--lighting-hist-sim", type=float, default=0.78)
    parser.add_argument("--dup-window", type=float, default=10.0)
    parser.add_argument("--dup-hamming", type=int, default=10)
    parser.add_argument("--min-face-px", type=int, default=64)
    parser.add_argument("--sharpness-min", type=float, default=45.0)
    args = parser.parse_args()

    rep = run_triage(
        images_dir=args.images_dir,
        metadata_json=args.metadata_json,
        manifest_json=args.manifest,
        out_dir=args.out_dir,
        yunet_model_path=args.yunet_model,
        burst_gap_seconds=args.burst_gap,
        burst_max_hamming=args.burst_hamming,
        lighting_ev_tol=args.lighting_ev_tol,
        lighting_hist_sim=args.lighting_hist_sim,
        dup_time_window=args.dup_window,
        dup_max_hamming=args.dup_hamming,
        min_face_px=args.min_face_px,
        sharpness_min_threshold=args.sharpness_min,
    )
    print(json.dumps({"out_dir": str(Path(args.out_dir).resolve()), "summary": rep["summary"]}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
