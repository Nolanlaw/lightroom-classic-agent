#!/usr/bin/env python3
"""Advanced local Lightroom batch culling engine.

Design goals:
- Capture-ID-first roster binding (capture_id, photo_id, source_path, filename).
- Multi-metric blur/sharpness evaluation (Laplacian variance @512px, Tenengrad Sobel energy,
  FFT high-frequency ratio, skimage.measure.blur_effect, noise sigma) with subject-vs-surround
  bokeh separation so shallow-DOF portraits are not falsely condemned as motion-blurred.
- Vetted model-availability reporting & conservative 5-state portrait ocular/pose analysis
  (open, likely_closed, uncertain, head_turn, unknown, plus no_face_detected when detector
  cleanly sees 0 faces). Never guesses open or closed on profile turns, tiny/soft faces,
  occlusions, or missing face detectors.
- Group-aware near-duplicate and burst quality rankings with Lightroom staging manifest output
  and human review queue generation. No catalog edits, no moving originals, zero downloads.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import cv2
import numpy as np
from PIL import Image, ImageOps
from skimage.measure import blur_effect
from skimage.restoration import estimate_sigma

try:
    import onnxruntime as ort
except Exception:  # pragma: no cover
    ort = None

SUPPORTED_IMAGE_EXTENSIONS = {
    ".jpg", ".jpeg", ".png", ".tif", ".tiff", ".webp", ".bmp",
}
RAW_EXTENSIONS = {
    ".arw", ".cr2", ".cr3", ".dng", ".nef", ".orf", ".raf", ".rw2", ".pef", ".srw",
}

EYE_STATE_OPEN = "open"
EYE_STATE_CLOSED = "likely_closed"
EYE_STATE_UNCERTAIN = "uncertain"
EYE_STATE_HEAD_TURN = "head_turn"
EYE_STATE_UNKNOWN = "unknown"
EYE_STATE_NO_FACE = "no_face_detected"


def _compute_dhash64(gray: np.ndarray) -> str:
    small = cv2.resize(gray, (9, 8), interpolation=cv2.INTER_AREA)
    diff = small[:, 1:] > small[:, :-1]
    bits = 0
    for val in diff.flatten():
        bits = (bits << 1) | int(bool(val))
    return f"{bits:016x}"


def _hamming_hex(h1: str, h2: str) -> int:
    return (int(h1, 16) ^ int(h2, 16)).bit_count()


def _hsv_histogram(rgb: np.ndarray) -> np.ndarray:
    hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV)
    hist = cv2.calcHist([hsv], [0, 1], None, [16, 8], [0, 180, 0, 256]).astype(np.float32)
    s = float(hist.sum())
    if s > 0:
        hist /= s
    return hist.flatten()


def _hist_similarity(h1: np.ndarray, h2: np.ndarray) -> float:
    denom = float(np.linalg.norm(h1) * np.linalg.norm(h2))
    if denom <= 1e-12:
        return 0.0
    return float(np.dot(h1, h2) / denom)


def _laplacian_var_512(gray: np.ndarray) -> float:
    h, w = gray.shape[:2]
    long_edge = max(h, w)
    if long_edge <= 0:
        return 0.0
    scale = 512.0 / float(long_edge)
    nh = max(8, int(round(h * scale)))
    nw = max(8, int(round(w * scale)))
    resized = cv2.resize(gray, (nw, nh), interpolation=cv2.INTER_AREA)
    lap = cv2.Laplacian(resized.astype(np.float32), cv2.CV_32F, ksize=1)
    return float(np.var(lap))


def _tenengrad_energy(gray_f: np.ndarray) -> float:
    """Mean squared Sobel gradient magnitude scaled to [0, ~1000] range."""
    gx = cv2.Sobel(gray_f, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray_f, cv2.CV_32F, 0, 1, ksize=3)
    mag2 = (gx * gx + gy * gy) * 100.0
    return float(np.mean(mag2))


def _fft_high_freq_ratio(gray_512_f: np.ndarray) -> float:
    """Fraction of non-DC DFT spectrum magnitude outside inner 20% radius."""
    h, w = gray_512_f.shape[:2]
    if h < 16 or w < 16:
        return 0.0
    win_y = np.hanning(h)[:, None].astype(np.float32)
    win_x = np.hanning(w)[None, :].astype(np.float32)
    windowed = (gray_512_f - float(np.mean(gray_512_f))) * (win_y * win_x)
    fshift = np.fft.fftshift(np.fft.fft2(windowed))
    mag = np.abs(fshift)
    cy, cx = h // 2, w // 2
    yy, xx = np.ogrid[:h, :w]
    dist = np.sqrt((yy - cy) ** 2 + (xx - cx) ** 2)
    r_cut = 0.20 * min(h, w)
    total = float(np.sum(mag))
    if total <= 1e-9:
        return 0.0
    high = float(np.sum(mag[dist >= r_cut]))
    return float(high / total)


def analyze_focus_and_exposure(
    rgb: np.ndarray,
    *,
    subject_boxes: list[tuple[int, int, int, int]] | None = None,
    sharpness_subject_min: float = 2.0,
) -> dict[str, Any]:
    """Compute multi-metric focus, shallow-DOF separation, noise sigma, and exposure stats."""
    h, w = rgb.shape[:2]
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    gray_f = gray.astype(np.float32) / 255.0

    long_edge = max(h, w)
    scale512 = 512.0 / float(max(long_edge, 1))
    nh = max(16, int(round(h * scale512)))
    nw = max(16, int(round(w * scale512)))
    gray512_u8 = cv2.resize(gray, (nw, nh), interpolation=cv2.INTER_AREA)
    gray512_f = gray512_u8.astype(np.float32) / 255.0

    lap_512 = _laplacian_var_512(gray)
    tenengrad_global = _tenengrad_energy(gray512_f)
    fft_hf = _fft_high_freq_ratio(gray512_f)

    try:
        be = float(blur_effect(gray512_f, h_size=11))
        if not math.isfinite(be):
            be = 1.0
    except Exception:
        be = 1.0

    try:
        sigma = float(estimate_sigma(rgb.astype(np.float32) / 255.0, channel_axis=-1, average_sigmas=True))
        if not math.isfinite(sigma):
            sigma = 0.0
    except Exception:
        sigma = 0.0

    # Center vs periphery regions (on 512-normalized canvas so scale matches global metrics)
    y0, y1 = int(round(nh * 0.30)), int(round(nh * 0.70))
    x0, x1 = int(round(nw * 0.30)), int(round(nw * 0.70))
    center_patch = gray512_f[y0:y1, x0:x1]
    center_tenengrad = _tenengrad_energy(center_patch) if center_patch.size >= 64 else tenengrad_global

    periph_mask = np.ones((nh, nw), dtype=bool)
    periph_mask[y0:y1, x0:x1] = False
    gx = cv2.Sobel(gray512_f, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(gray512_f, cv2.CV_32F, 0, 1, ksize=3)
    mag2 = (gx * gx + gy * gy) * 100.0
    periphery_tenengrad = float(np.mean(mag2[periph_mask])) if np.any(periph_mask) else tenengrad_global

    # Face / explicit subject box Tenengrad on original-res-capped ROI + 512 mapped comparison
    subject_tenengrad = max(center_tenengrad, tenengrad_global)
    subject_source = "center_or_frame"
    if subject_boxes:
        best_face_ten = 0.0
        for bx, by, bw, bh in subject_boxes:
            x_a = max(0, int(bx))
            y_a = max(0, int(by))
            x_b = min(w, int(bx + bw))
            y_b = min(h, int(by + bh))
            if x_b - x_a >= 16 and y_b - y_a >= 16:
                roi_u8 = gray[y_a:y_b, x_a:x_b]
                # Resample face to ~192px long edge so distance does not distort Sobel scale
                r_long = max(roi_u8.shape[:2])
                if r_long > 0:
                    s_r = 192.0 / float(r_long)
                    rw = max(16, int(round(roi_u8.shape[1] * s_r)))
                    rh = max(16, int(round(roi_u8.shape[0] * s_r)))
                    roi_norm = cv2.resize(roi_u8, (rw, rh), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
                    ft = _tenengrad_energy(roi_norm)
                    if ft > best_face_ten:
                        best_face_ten = ft
        if best_face_ten > 0.0:
            subject_tenengrad = best_face_ten
            subject_source = "detected_subject_box"

    isolation_ratio = float(subject_tenengrad / max(periphery_tenengrad, 0.05))
    subject_is_crisp = subject_tenengrad >= sharpness_subject_min
    shallow_dof_bokeh = bool(subject_is_crisp and isolation_ratio >= 2.0 and periphery_tenengrad < subject_tenengrad * 0.55)

    # Global blur classification incorporating multi-metric evidence + bokeh separation
    if shallow_dof_bokeh:
        blur_state = "shallow_dof_sharp"
    elif subject_tenengrad >= max(sharpness_subject_min * 1.4, 2.5) and lap_512 >= 35.0 and be <= 0.54:
        blur_state = "sharp"
    elif (not subject_is_crisp and lap_512 < 25.0 and be >= 0.52) or (subject_tenengrad < 0.8 and be >= 0.58):
        blur_state = "genuine_blur"
    else:
        blur_state = "soft_borderline"

    # Exposure & Lab color cast
    luma_rec709 = (
        0.2126 * rgb[:, :, 0].astype(np.float32)
        + 0.7152 * rgb[:, :, 1].astype(np.float32)
        + 0.0722 * rgb[:, :, 2].astype(np.float32)
    )
    mean_luma = float(np.mean(luma_rec709))
    shadow_clip = float(np.mean(luma_rec709 <= 1.0))
    highlight_clip = float(np.mean(luma_rec709 >= 254.0))
    p05, p95 = float(np.percentile(luma_rec709, 5)), float(np.percentile(luma_rec709, 95))

    lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
    cast_a = float(np.mean(lab[:, :, 1]) - 128.0)
    cast_b = float(np.mean(lab[:, :, 2]) - 128.0)
    color_cast_mag = float(math.hypot(cast_a, cast_b))

    return {
        "width": int(w),
        "height": int(h),
        "laplacian_var_512": round(lap_512, 3),
        "tenengrad_global": round(tenengrad_global, 3),
        "tenengrad_center": round(center_tenengrad, 3),
        "tenengrad_periphery": round(periphery_tenengrad, 3),
        "tenengrad_subject": round(subject_tenengrad, 3),
        "subject_source": subject_source,
        "subject_isolation_ratio": round(isolation_ratio, 3),
        "shallow_dof_bokeh": shallow_dof_bokeh,
        "fft_high_freq_ratio": round(fft_hf, 4),
        "skimage_blur_effect": round(be, 4),
        "noise_sigma": round(sigma, 5),
        "blur_state": blur_state,
        "mean_luminance": round(mean_luma, 2),
        "shadow_clip_fraction": round(shadow_clip, 4),
        "highlight_clip_fraction": round(highlight_clip, 4),
        "dynamic_range_p95_p05": round(p95 - p05, 2),
        "exposure_ev_proxy": round(math.log2(max(mean_luma, 1.0) / 128.0), 3),
        "color_cast_lab_mag": round(color_cast_mag, 2),
        "dhash64": _compute_dhash64(gray),
        "hsv_hist": _hsv_histogram(rgb),
    }


def _score_eye_patch(eye_gray_u8: np.ndarray, *, eye_onnx_session: Any = None) -> dict[str, Any]:
    """Extract conservative physical eye-openness metrics from a single eye patch."""
    if eye_gray_u8.size < 64 or min(eye_gray_u8.shape[:2]) < 8:
        return {"valid": False, "reason": "eye_patch_too_small"}

    patch = cv2.resize(eye_gray_u8, (48, 28), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.0
    contrast_span = float(np.percentile(patch, 92) - np.percentile(patch, 8))
    if contrast_span < 0.045:
        return {
            "valid": False,
            "reason": "occluded_or_low_contrast",
            "contrast_span": round(contrast_span, 4),
        }

    # Vertical borders (iris vs sclera left/right edges) vs horizontal lid crease (Gy)
    # Focus on central vertical band (rows 6..22, cols 8..40) to avoid eyebrow contamination
    inner = patch[6:22, 8:40]
    gx = cv2.Sobel(inner, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(inner, cv2.CV_32F, 0, 1, ksize=3)
    gx_energy = float(np.mean(np.abs(gx)))
    gy_energy = float(np.mean(np.abs(gy)))
    gx_over_gy = float(gx_energy / max(gy_energy, 1e-4))

    # Lateral bright sclera vs central dark iris/pupil contrast in central horizontal strip
    band = patch[8:20, 6:42]
    col_means = np.mean(band, axis=0)
    bw = len(col_means)
    left_sclera = float(np.percentile(col_means[: bw // 3], 75))
    right_sclera = float(np.percentile(col_means[2 * bw // 3 :], 75))
    center_iris = float(np.percentile(col_means[bw // 3 : 2 * bw // 3], 25))
    flank_sclera = 0.5 * (left_sclera + right_sclera)
    iris_sclera_diff = max(0.0, flank_sclera - center_iris)

    # Normalized vertical variation inside center columns (pupil + upper/lower white/catchlight)
    center_col_patch = band[:, bw // 3 : 2 * bw // 3]
    row_means = np.mean(center_col_patch, axis=1)
    # Closed eye has a single horizontal dip across whole width; open eye has central circular iris darker than flanks
    full_row_means = np.mean(band, axis=1)
    full_row_min = float(np.min(full_row_means))
    flanks_band = np.concatenate([band[:, : bw // 3], band[:, 2 * bw // 3 :]], axis=1)
    flank_min_row = float(np.min(np.mean(flanks_band, axis=1)))
    crease_continuity = max(0.0, 1.0 - (flank_min_row - full_row_min) / max(contrast_span, 1e-4))

    # Combine calibrated physical heuristics into [0, 1] openness likelihood
    geom_score = (
        0.45 * min(1.0, max(0.0, (gx_over_gy - 0.45) / 0.65))
        + 0.40 * min(1.0, max(0.0, iris_sclera_diff / 0.22))
        + 0.15 * min(1.0, max(0.0, 1.0 - crease_continuity))
    )

    onnx_prob = None
    model_disagreement = False
    combined_score = geom_score
    if eye_onnx_session is not None:
        inp = eye_onnx_session.get_inputs()[0]
        arr = cv2.resize(eye_gray_u8, (inp.shape[3] if isinstance(inp.shape[3], int) else 48, inp.shape[2] if isinstance(inp.shape[2], int) else 28)).astype(np.float32) / 255.0
        c = inp.shape[1] if isinstance(inp.shape[1], int) else 1
        tensor = np.repeat(arr[None, None, :, :], c, axis=1).astype(np.float32) if c > 1 else arr[None, None, :, :].astype(np.float32)
        out = eye_onnx_session.run(None, {inp.name: tensor})[0]
        raw_val = float(np.ravel(out)[0])
        onnx_prob = 1.0 / (1.0 + math.exp(-max(-20.0, min(20.0, raw_val)))) if out.size == 1 else float(np.ravel(out)[1])
        onnx_prob = max(0.0, min(1.0, onnx_prob))
        if abs(onnx_prob - geom_score) >= 0.45:
            model_disagreement = True
        combined_score = 0.5 * geom_score + 0.5 * onnx_prob

    return {
        "valid": True,
        "contrast_span": round(contrast_span, 4),
        "gx_energy": round(gx_energy, 4),
        "gy_energy": round(gy_energy, 4),
        "gx_over_gy": round(gx_over_gy, 4),
        "iris_sclera_diff": round(iris_sclera_diff, 4),
        "crease_continuity": round(float(crease_continuity), 4),
        "geom_open_score": round(float(geom_score), 4),
        "onnx_open_prob": round(onnx_prob, 4) if onnx_prob is not None else None,
        "model_disagreement": model_disagreement,
        "combined_open_score": round(float(combined_score), 4),
    }


class ConservativePortraitInspector:
    """Inspect faces, head turns, and eye states without false open/closed claims."""

    def __init__(
        self,
        *,
        yunet_model_path: str | Path | None = None,
        eye_onnx_model_path: str | Path | None = None,
        min_face_px: int = 64,
        min_face_sharpness: float = 18.0,
        open_threshold: float = 0.60,
        closed_threshold: float = 0.34,
        yaw_turn_threshold: float = 0.42,
        roll_turn_deg: float = 30.0,
    ) -> None:
        self.min_face_px = int(min_face_px)
        self.min_face_sharpness = float(min_face_sharpness)
        self.open_threshold = float(open_threshold)
        self.closed_threshold = float(closed_threshold)
        self.yaw_turn_threshold = float(yaw_turn_threshold)
        self.roll_turn_deg = float(roll_turn_deg)

        self.yunet_model_path = Path(yunet_model_path) if yunet_model_path else None
        self.eye_onnx_model_path = Path(eye_onnx_model_path) if eye_onnx_model_path else None
        self.yunet_available = bool(
            self.yunet_model_path
            and self.yunet_model_path.exists()
            and hasattr(cv2, "FaceDetectorYN_create")
        )
        self.eye_onnx_session = None
        if self.eye_onnx_model_path and self.eye_onnx_model_path.exists() and ort is not None:
            self.eye_onnx_session = ort.InferenceSession(
                str(self.eye_onnx_model_path), providers=["CPUExecutionProvider"]
            )

    def capability_report(self) -> dict[str, Any]:
        return {
            "cv2_version": getattr(cv2, "__version__", "unknown"),
            "opencv_cascade_classifier_available": hasattr(cv2, "CascadeClassifier"),
            "opencv_yunet_api_available": hasattr(cv2, "FaceDetectorYN_create"),
            "yunet_weights_loaded": self.yunet_available,
            "yunet_model_path": str(self.yunet_model_path) if self.yunet_model_path else None,
            "onnxruntime_available": ort is not None,
            "eye_onnx_loaded": self.eye_onnx_session is not None,
            "eye_onnx_model_path": str(self.eye_onnx_model_path) if self.eye_onnx_model_path else None,
        }

    def _detect_with_yunet(self, bgr: np.ndarray) -> list[dict[str, Any]]:
        h, w = bgr.shape[:2]
        detector = cv2.FaceDetectorYN_create(str(self.yunet_model_path), "", (w, h), 0.72, 0.3, 50)
        _, raw_faces = detector.detect(bgr)
        faces: list[dict[str, Any]] = []
        if raw_faces is None:
            return faces
        for row in raw_faces:
            vals = [float(x) for x in row]
            faces.append(
                {
                    "box": [int(round(vals[0])), int(round(vals[1])), int(round(vals[2])), int(round(vals[3]))],
                    "landmarks": {
                        "right_eye": [vals[4], vals[5]],
                        "left_eye": [vals[6], vals[7]],
                        "nose_tip": [vals[8], vals[9]],
                        "right_mouth": [vals[10], vals[11]],
                        "left_mouth": [vals[12], vals[13]],
                    },
                    "confidence": vals[14],
                    "source": "yunet_onnx",
                }
            )
        return faces

    def inspect(
        self,
        rgb: np.ndarray,
        *,
        provided_faces: list[dict[str, Any]] | None = None,
        image_id: str = "frame",
        crops_dir: Path | None = None,
    ) -> dict[str, Any]:
        h, w = rgb.shape[:2]
        gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)

        backend = "none"
        raw_detections: list[dict[str, Any]] = []
        if provided_faces is not None:
            backend = "provided_face_boxes"
            for entry in provided_faces:
                raw_detections.append(dict(entry))
        elif self.yunet_available:
            backend = "yunet_onnx"
            bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
            raw_detections = self._detect_with_yunet(bgr)
        else:
            return {
                "backend": "none",
                "face_count": 0,
                "faces": [],
                "eye_summary": EYE_STATE_UNKNOWN,
                "human_review_required": True,
                "gray_zone_reason": "no_face_detector_available",
                "review_labels": ["no_face_detector_available"],
            }

        if len(raw_detections) == 0:
            return {
                "backend": backend,
                "face_count": 0,
                "faces": [],
                "eye_summary": EYE_STATE_NO_FACE,
                "human_review_required": False,
                "gray_zone_reason": None,
                "review_labels": [],
            }

        evaluated_faces: list[dict[str, Any]] = []
        review_labels: list[str] = []
        any_closed = False
        any_uncertain = False
        any_head_turn = False
        any_unknown = False
        all_open = True

        for idx, det in enumerate(raw_detections):
            bx, by, bw, bh = [int(round(v)) for v in det["box"]]
            x0 = max(0, bx)
            y0 = max(0, by)
            x1 = min(w, bx + bw)
            y1 = min(h, by + bh)
            cw, ch = x1 - x0, y1 - y0
            face_crop = gray[y0:y1, x0:x1]
            face_rgb_crop = rgb[y0:y1, x0:x1]

            crop_saved = None
            if crops_dir is not None and cw >= 16 and ch >= 16:
                crops_dir.mkdir(parents=True, exist_ok=True)
                crop_path = crops_dir / f"{image_id}_face{idx}.jpg"
                Image.fromarray(face_rgb_crop).save(crop_path, quality=92)
                crop_saved = str(crop_path)

            if cw < self.min_face_px or ch < self.min_face_px:
                any_unknown = True
                all_open = False
                review_labels.append("tiny_face")
                evaluated_faces.append(
                    {
                        "index": idx,
                        "box": [x0, y0, cw, ch],
                        "eye_state": EYE_STATE_UNKNOWN,
                        "reason": "tiny_face",
                        "crop_path": crop_saved,
                    }
                )
                continue

            # Face sharpness gate (on normalized 128px crop so scale doesn't amplify pixel size)
            face_norm = cv2.resize(face_crop, (128, 128), interpolation=cv2.INTER_AREA)
            face_lap = float(np.var(cv2.Laplacian(face_norm.astype(np.float32), cv2.CV_32F, ksize=1)))
            if face_lap < self.min_face_sharpness:
                any_unknown = True
                all_open = False
                review_labels.append("blurry_or_soft_face")
                evaluated_faces.append(
                    {
                        "index": idx,
                        "box": [x0, y0, cw, ch],
                        "face_sharpness": round(face_lap, 2),
                        "eye_state": EYE_STATE_UNKNOWN,
                        "reason": "blurry_or_soft_face",
                        "crop_path": crop_saved,
                    }
                )
                continue

            # Explicit metadata pose override (if supplied by detector/test) or landmark geometry
            landmarks = det.get("landmarks")
            pose_info: dict[str, Any] = {}
            is_head_turn = bool(det.get("profile") or abs(float(det.get("pose_yaw_deg", 0.0))) >= 30.0)
            left_eye_patch = None
            right_eye_patch = None

            if isinstance(landmarks, dict) and "right_eye" in landmarks and "left_eye" in landmarks:
                re_x, re_y = [float(v) for v in landmarks["right_eye"]]
                le_x, le_y = [float(v) for v in landmarks["left_eye"]]
                iod = float(math.hypot(le_x - re_x, le_y - re_y))
                roll_deg = float(abs(math.degrees(math.atan2(le_y - re_y, le_x - re_x))))
                iod_ratio = float(iod / max(cw, 1))
                yaw_proxy = 0.0
                if "nose_tip" in landmarks:
                    nx, _ = [float(v) for v in landmarks["nose_tip"]]
                    d_r = nx - min(re_x, le_x)
                    d_l = max(re_x, le_x) - nx
                    yaw_proxy = float(abs(d_r - d_l) / max(iod, 1e-6))
                eye_edge_margin = min(re_x - x0, x1 - le_x, le_x - x0, x1 - re_x) / max(cw, 1)
                pose_info = {
                    "iod_ratio": round(iod_ratio, 3),
                    "yaw_proxy": round(yaw_proxy, 3),
                    "roll_deg": round(roll_deg, 2),
                    "min_edge_margin_ratio": round(float(eye_edge_margin), 3),
                }
                if (
                    yaw_proxy >= self.yaw_turn_threshold
                    or iod_ratio < 0.22
                    or roll_deg >= self.roll_turn_deg
                    or eye_edge_margin < 0.07
                ):
                    is_head_turn = True

                ew = max(14, int(round(max(iod * 0.42, cw * 0.22))))
                eh = max(10, int(round(ew * 0.60)))
                ry0, ry1 = max(0, int(round(re_y - eh // 2))), min(h, int(round(re_y + eh // 2)))
                rx0, rx1 = max(0, int(round(re_x - ew // 2))), min(w, int(round(re_x + ew // 2)))
                ly0, ly1 = max(0, int(round(le_y - eh // 2))), min(h, int(round(le_y + eh // 2)))
                lx0, lx1 = max(0, int(round(le_x - ew // 2))), min(w, int(round(le_x + ew // 2)))
                right_eye_patch = gray[ry0:ry1, rx0:rx1]
                left_eye_patch = gray[ly0:ly1, lx0:lx1]
            else:
                # Without 5-point landmarks, extract left/right upper-mid anthropometric ROIs
                ey0 = y0 + int(round(ch * 0.24))
                ey1 = y0 + int(round(ch * 0.46))
                rx0, rx1 = x0 + int(round(cw * 0.16)), x0 + int(round(cw * 0.44))
                lx0, lx1 = x0 + int(round(cw * 0.56)), x0 + int(round(cw * 0.84))
                right_eye_patch = gray[ey0:ey1, rx0:rx1]
                left_eye_patch = gray[ey0:ey1, lx0:lx1]

            if is_head_turn:
                any_head_turn = True
                all_open = False
                review_labels.append("head_turn_profile")
                evaluated_faces.append(
                    {
                        "index": idx,
                        "box": [x0, y0, cw, ch],
                        "face_sharpness": round(face_lap, 2),
                        "pose": pose_info,
                        "eye_state": EYE_STATE_HEAD_TURN,
                        "reason": "head_turn_profile",
                        "crop_path": crop_saved,
                    }
                )
                continue

            right_metrics = _score_eye_patch(right_eye_patch, eye_onnx_session=self.eye_onnx_session)
            left_metrics = _score_eye_patch(left_eye_patch, eye_onnx_session=self.eye_onnx_session)

            if not right_metrics.get("valid") or not left_metrics.get("valid"):
                any_uncertain = True
                all_open = False
                review_labels.append("eye_occluded_or_low_contrast")
                evaluated_faces.append(
                    {
                        "index": idx,
                        "box": [x0, y0, cw, ch],
                        "face_sharpness": round(face_lap, 2),
                        "pose": pose_info,
                        "right_eye": right_metrics,
                        "left_eye": left_metrics,
                        "eye_state": EYE_STATE_UNCERTAIN,
                        "reason": "eye_occluded_or_low_contrast",
                        "crop_path": crop_saved,
                    }
                )
                continue

            sr = float(right_metrics["combined_open_score"])
            sl = float(left_metrics["combined_open_score"])
            score_gap = abs(sr - sl)

            # Check bilateral occlusion / wink / model disagreement
            if (
                right_metrics.get("model_disagreement")
                or left_metrics.get("model_disagreement")
                or score_gap >= 0.30
            ):
                eye_state = EYE_STATE_UNCERTAIN
                reason = "asymmetric_eyes_or_model_disagreement"
                any_uncertain = True
                all_open = False
                review_labels.append(reason)
            elif sr >= self.open_threshold and sl >= self.open_threshold:
                eye_state = EYE_STATE_OPEN
                reason = "both_eyes_open"
            elif sr <= self.closed_threshold and sl <= self.closed_threshold:
                eye_state = EYE_STATE_CLOSED
                reason = "both_eyes_closed"
                any_closed = True
                all_open = False
            else:
                eye_state = EYE_STATE_UNCERTAIN
                reason = "borderline_eye_openness"
                any_uncertain = True
                all_open = False
                review_labels.append(reason)

            evaluated_faces.append(
                {
                    "index": idx,
                    "box": [x0, y0, cw, ch],
                    "face_sharpness": round(face_lap, 2),
                    "pose": pose_info,
                    "right_eye": right_metrics,
                    "left_eye": left_metrics,
                    "eye_state": eye_state,
                    "reason": reason,
                    "crop_path": crop_saved,
                }
            )

        if any_closed:
            eye_summary = EYE_STATE_CLOSED
        elif all_open:
            eye_summary = EYE_STATE_OPEN
        elif any_head_turn and not any_uncertain and not any_unknown:
            eye_summary = EYE_STATE_HEAD_TURN
        elif any_uncertain or any_head_turn:
            eye_summary = EYE_STATE_UNCERTAIN if any_uncertain else EYE_STATE_HEAD_TURN
        elif any_unknown:
            eye_summary = EYE_STATE_UNKNOWN
        else:
            eye_summary = EYE_STATE_UNCERTAIN

        human_review_required = bool(any_uncertain or any_head_turn or any_unknown)
        unique_reasons = list(dict.fromkeys(review_labels))
        return {
            "backend": backend,
            "face_count": len(evaluated_faces),
            "faces": evaluated_faces,
            "eye_summary": eye_summary,
            "human_review_required": human_review_required,
            "gray_zone_reason": unique_reasons[0] if unique_reasons else None,
            "review_labels": unique_reasons,
        }


def _parse_iso_ts(value: Any) -> float | None:
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)):
        return float(value)
    s = str(value).strip()
    for fmt in ("%Y-%m-%dT%H:%M:%S%z", "%Y-%m-%dT%H:%M:%S", "%Y:%m:%d %H:%M:%S", "%Y-%m-%d %H:%M:%S"):
        try:
            dt = datetime.strptime(s, fmt)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.timestamp()
        except ValueError:
            pass
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


def load_roster_records(
    *,
    roster_json: str | Path | None = None,
    images_dir: str | Path | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Build normalized photo records with strict capture_id / photo_id / source_path validation."""
    records: list[dict[str, Any]] = []
    errors: list[str] = []
    warnings: list[str] = []

    if roster_json:
        raw = json.loads(Path(roster_json).read_text(encoding="utf-8"))
        entries = raw.get("photos", raw) if isinstance(raw, dict) else raw
        if not isinstance(entries, list):
            raise ValueError("roster_json must be a list or { photos: [...] } object")
        seen_capture_ids: set[str] = set()
        seen_photo_ids: set[str] = set()
        for idx, item in enumerate(entries):
            if not isinstance(item, dict):
                errors.append(f"Row {idx}: non-object entry")
                continue
            cap_id = str(item.get("capture_id") or item.get("photo_id") or item.get("id") or "").strip()
            if not cap_id:
                errors.append(f"Row {idx}: missing capture_id / photo_id")
                continue
            if cap_id in seen_capture_ids:
                errors.append(f"Duplicate capture_id={cap_id!r}")
                continue
            seen_capture_ids.add(cap_id)

            lr_id = item.get("photo_id") if item.get("photo_id") is not None else item.get("id")
            if lr_id is not None:
                lr_key = str(lr_id)
                if lr_key in seen_photo_ids:
                    errors.append(f"Duplicate Lightroom photo_id={lr_key!r}")
                    continue
                seen_photo_ids.add(lr_key)

            analysis_path = item.get("analysis_path") or item.get("preview_path") or item.get("source_path")
            src_path = item.get("source_path") or analysis_path
            if not analysis_path:
                errors.append(f"Capture {cap_id}: missing analysis_path / source_path")
                continue
            records.append(
                {
                    "capture_id": cap_id,
                    "photo_id": lr_id if lr_id is not None else cap_id,
                    "source_path": str(src_path),
                    "analysis_path": str(analysis_path),
                    "filename": item.get("filename") or Path(str(src_path)).name,
                    "capture_time": item.get("capture_time") or item.get("dateTimeOriginal"),
                    "existing_rating": item.get("existing_rating", item.get("rating", 0)),
                    "existing_pick_status": item.get("existing_pick_status", item.get("pickStatus", 0)),
                    "existing_ai_score": item.get("existing_ai_score", item.get("aiScore")),
                    "existing_ai_reason": item.get("existing_ai_reason", item.get("aiReason")),
                    "is_virtual_copy": bool(item.get("is_virtual_copy", item.get("isVirtualCopy", False))),
                    "iso": item.get("iso"),
                    "aperture": item.get("aperture"),
                    "provided_faces": item.get("provided_faces"),
                }
            )
    elif images_dir:
        root = Path(images_dir)
        files = sorted(
            p for p in root.iterdir()
            if p.is_file() and p.suffix.lower() in SUPPORTED_IMAGE_EXTENSIONS
        )
        for p in files:
            cap_id = hashlib.sha1(str(p.resolve()).encode("utf-8")).hexdigest()[:12]
            records.append(
                {
                    "capture_id": cap_id,
                    "photo_id": p.stem,
                    "source_path": str(p.resolve()),
                    "analysis_path": str(p.resolve()),
                    "filename": p.name,
                    "capture_time": datetime.fromtimestamp(p.stat().st_mtime, tz=timezone.utc).isoformat(),
                    "existing_rating": 0,
                    "existing_pick_status": 0,
                    "existing_ai_score": None,
                    "existing_ai_reason": None,
                    "is_virtual_copy": False,
                    "provided_faces": None,
                }
            )
        warnings.append("No --roster-json supplied; using file paths and stems as provisional capture IDs.")
    else:
        raise ValueError("Provide either --roster-json or --images-dir")

    return records, {
        "valid": len(errors) == 0,
        "errors": errors,
        "warnings": warnings,
        "total_input_records": len(records),
    }


def run_advanced_triage(
    *,
    out_dir: str | Path,
    roster_json: str | Path | None = None,
    images_dir: str | Path | None = None,
    yunet_model_path: str | Path | None = None,
    eye_onnx_model_path: str | Path | None = None,
    face_landmarker_model: str | Path | None = None,
    dup_time_window: float = 10.0,
    dup_max_hamming: int = 10,
    burst_gap_seconds: float = 6.0,
    burst_max_hamming: int = 20,
    lighting_hist_sim: float = 0.78,
    min_face_px: int = 64,
    min_face_sharpness: float = 18.0,
    sharpness_subject_min: float = 2.0,
    save_face_crops: bool = True,
) -> dict[str, Any]:
    """Execute advanced local culling and emit JSON report, manifest, and markdown summary."""
    out_path = Path(out_dir).resolve()
    out_path.mkdir(parents=True, exist_ok=True)
    crops_dir = out_path / "face_crops" if save_face_crops else None

    records, roster_validation = load_roster_records(roster_json=roster_json, images_dir=images_dir)
    if not roster_validation["valid"]:
        report = {
            "schema": "lightroom-advanced-triage-report/v1",
            "status": "blocked_invalid_roster",
            "roster_validation": roster_validation,
            "frames": [],
            "groups": [],
        }
        (out_path / "triage_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
        return report

    inspector = ConservativePortraitInspector(
        yunet_model_path=yunet_model_path,
        eye_onnx_model_path=eye_onnx_model_path,
        min_face_px=min_face_px,
        min_face_sharpness=min_face_sharpness,
    )
    landmarker = None
    if face_landmarker_model:
        from local_eye_landmarks import LocalEyeLandmarks
        landmarker = LocalEyeLandmarks(face_landmarker_model, min_face_px)

    analyzed: list[dict[str, Any]] = []
    for rec in records:
        ap = Path(rec["analysis_path"])
        if not ap.exists():
            analyzed.append(
                {
                    **rec,
                    "status": "missing_file",
                    "human_review_required": True,
                    "review_labels": ["missing_analysis_file"],
                    "quality_score": 0.0,
                }
            )
            continue

        with Image.open(ap) as im:
            im_rgb = ImageOps.exif_transpose(im).convert("RGB")
            rgb = np.asarray(im_rgb, dtype=np.uint8)

        # First pass face boxes (provided or YuNet) so blur metric focuses on subject
        face_res = inspector.inspect(
            rgb,
            provided_faces=rec.get("provided_faces"),
            image_id=rec["capture_id"],
            crops_dir=crops_dir,
        )
        if landmarker:
            face_res = landmarker.assess(rgb, face_res)
        face_boxes = [tuple(f["box"]) for f in face_res["faces"] if f.get("box")]
        focus_res = analyze_focus_and_exposure(
            rgb,
            subject_boxes=face_boxes if face_boxes else None,
            sharpness_subject_min=sharpness_subject_min,
        )

        # Composite initial frame score [0, 100] before within-group relative scaling
        # Subject sharpness + blur_effect + dynamic exposure + noise + ocular bonus/penalty
        ten_sub = focus_res["tenengrad_subject"]
        sharp_abs = min(45.0, 45.0 * (ten_sub / (ten_sub + 4.5)))
        blur_pen = 12.0 * max(0.0, (focus_res["skimage_blur_effect"] - (0.58 if focus_res["shallow_dof_bokeh"] else 0.45)) / 0.55)
        clip_pen = min(20.0, 80.0 * (focus_res["highlight_clip_fraction"] + focus_res["shadow_clip_fraction"]))
        ev_pen = min(10.0, max(0.0, (abs(focus_res["exposure_ev_proxy"]) - 0.65) * 8.0))
        noise_pen = min(8.0, focus_res["noise_sigma"] * 80.0)
        exp_sub = max(0.0, 25.0 - clip_pen - ev_pen - noise_pen)

        eye_state = face_res["eye_summary"]
        if eye_state == EYE_STATE_OPEN:
            eye_sub = 30.0
        elif eye_state == EYE_STATE_NO_FACE:
            eye_sub = 22.0
        elif eye_state in {EYE_STATE_UNCERTAIN, EYE_STATE_HEAD_TURN, EYE_STATE_UNKNOWN}:
            eye_sub = 12.0
        elif eye_state == EYE_STATE_CLOSED:
            eye_sub = 0.0
        else:
            eye_sub = 12.0

        blur_bonus = 6.0 if focus_res["blur_state"] in {"sharp", "shallow_dof_sharp"} else (-15.0 if focus_res["blur_state"] == "genuine_blur" else 0.0)
        total_score = max(0.0, min(100.0, sharp_abs + exp_sub + eye_sub + blur_bonus - blur_pen))

        review_reasons = list(face_res["review_labels"])
        if focus_res["blur_state"] == "soft_borderline":
            review_reasons.append("soft_borderline_focus")
        if focus_res["highlight_clip_fraction"] >= 0.08:
            review_reasons.append("highlight_clipping_warning")
        review_reasons = list(dict.fromkeys(review_reasons))
        human_review = bool(face_res["human_review_required"]) or ("soft_borderline_focus" in review_reasons and eye_state != EYE_STATE_CLOSED)

        # Strip ndarray before JSON export
        hsv_hist = focus_res.pop("hsv_hist")
        analyzed.append(
            {
                **{k: v for k, v in rec.items() if k != "provided_faces"},
                "status": "analyzed",
                "timestamp": _parse_iso_ts(rec.get("capture_time")),
                "focus_exposure": focus_res,
                "portrait_eyes": face_res,
                "quality_score": round(total_score, 2),
                "human_review_required": human_review,
                "review_reasons": review_reasons,
                "_hsv_hist": hsv_hist,
            }
        )

    if landmarker:
        landmarker.close()
    # Near-duplicate & burst union-find grouping
    valid_indices = [i for i, f in enumerate(analyzed) if f["status"] == "analyzed"]
    parent = {i: i for i in valid_indices}

    def find(x: int) -> int:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union(a: int, b: int) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra

    for p_idx in range(len(valid_indices)):
        i = valid_indices[p_idx]
        fi = analyzed[i]
        for q_idx in range(p_idx + 1, len(valid_indices)):
            j = valid_indices[q_idx]
            fj = analyzed[j]
            ti, tj = fi["timestamp"], fj["timestamp"]
            gap = abs(ti - tj) if (ti is not None and tj is not None) else 0.0
            ham = _hamming_hex(fi["focus_exposure"]["dhash64"], fj["focus_exposure"]["dhash64"])
            hsim = _hist_similarity(fi["_hsv_hist"], fj["_hsv_hist"])
            is_dup = gap <= dup_time_window and ham <= dup_max_hamming
            is_burst_same_scene = gap <= burst_gap_seconds and ham <= burst_max_hamming and hsim >= lighting_hist_sim
            if is_dup or is_burst_same_scene:
                union(i, j)

    groups_map: dict[int, list[int]] = defaultdict(list)
    for i in valid_indices:
        groups_map[find(i)].append(i)

    group_reports: list[dict[str, Any]] = []
    for g_num, (_, member_indices) in enumerate(sorted(groups_map.items(), key=lambda kv: min(kv[1])), start=1):
        group_id = f"grp-{g_num:03d}"
        # Rank within group: quality_score desc, then subject tenengrad desc, then laplacian desc
        ranked = sorted(
            member_indices,
            key=lambda idx: (
                analyzed[idx]["quality_score"],
                analyzed[idx]["focus_exposure"]["tenengrad_subject"],
                analyzed[idx]["focus_exposure"]["laplacian_var_512"],
            ),
            reverse=True,
        )
        best_score = analyzed[ranked[0]]["quality_score"]
        member_summaries = []
        for rank_pos, idx in enumerate(ranked, start=1):
            fr = analyzed[idx]
            fr["group_id"] = group_id
            fr["group_size"] = len(ranked)
            fr["rank_in_group"] = rank_pos
            fr["delta_vs_group_best"] = round(fr["quality_score"] - best_score, 2)

            bstate = fr["focus_exposure"]["blur_state"]
            estate = fr["portrait_eyes"]["eye_summary"]
            if fr["human_review_required"]:
                action = "review_required"
            elif estate == EYE_STATE_CLOSED:
                action = "reject_candidate"
            elif bstate == "genuine_blur":
                action = "reject_candidate"
            elif rank_pos == 1:
                action = "pick_candidate"
            elif abs(fr["delta_vs_group_best"]) <= 3.5 and len(ranked) > 1:
                action = "review_required"
                fr["human_review_required"] = True
                fr["review_reasons"] = list(dict.fromkeys([*fr["review_reasons"], "near_tie_with_group_best"]))
            else:
                action = "keep_backup"

            fr["is_group_best"] = bool(rank_pos == 1 and action == "pick_candidate")
            fr["recommended_cull_action"] = action
            member_summaries.append(
                {
                    "rank": rank_pos,
                    "capture_id": fr["capture_id"],
                    "photo_id": fr["photo_id"],
                    "filename": fr["filename"],
                    "quality_score": fr["quality_score"],
                    "blur_state": bstate,
                    "shallow_dof_bokeh": fr["focus_exposure"]["shallow_dof_bokeh"],
                    "eye_summary": estate,
                    "recommended_cull_action": action,
                    "human_review_required": fr["human_review_required"],
                    "review_reasons": fr["review_reasons"],
                }
            )
        group_reports.append(
            {
                "group_id": group_id,
                "size": len(ranked),
                "is_duplicate_or_burst_set": len(ranked) > 1,
                "best_capture_id": analyzed[ranked[0]]["capture_id"],
                "members": member_summaries,
            }
        )

    for fr in analyzed:
        fr.pop("_hsv_hist", None)

    # Staging manifest ready for lightroom_cull_integrate.mjs
    staging_items = []
    for fr in analyzed:
        if fr["status"] != "analyzed":
            continue
        action = fr["recommended_cull_action"]
        if action == "pick_candidate":
            target_flag, target_rating = "pick", 4
        elif action == "reject_candidate":
            target_flag, target_rating = "reject", 1
        elif action == "keep_backup":
            target_flag, target_rating = "none", 3
        else:  # review_required
            target_flag, target_rating = "none", 2

        reason_parts = [
            f"grp={fr['group_id']}#{fr['rank_in_group']}/{fr['group_size']}",
            f"act={action}",
            f"blur={fr['focus_exposure']['blur_state']}",
            f"eye={fr['portrait_eyes']['eye_summary']}",
            f"ten={fr['focus_exposure']['tenengrad_subject']}",
        ]
        if fr["review_reasons"]:
            reason_parts.append("rev=" + ",".join(fr["review_reasons"]))
        ai_reason = "; ".join(reason_parts)[:980]

        staging_items.append(
            {
                "capture_id": fr["capture_id"],
                "photo_id": fr["photo_id"],
                "source_path": fr["source_path"],
                "filename": fr["filename"],
                "group_id": fr["group_id"],
                "rank_in_group": fr["rank_in_group"],
                "recommended_cull_action": action,
                "human_review_required": fr["human_review_required"],
                "review_reasons": fr["review_reasons"],
                "proposed_rating": target_rating,
                "proposed_flag": target_flag,
                "proposed_ai_score": int(round(fr["quality_score"])),
                "proposed_ai_reason": ai_reason,
                "existing_rating": fr.get("existing_rating", 0),
                "existing_pick_status": fr.get("existing_pick_status", 0),
                "existing_ai_score": fr.get("existing_ai_score"),
                "existing_ai_reason": fr.get("existing_ai_reason"),
            }
        )

    review_queue = [
        {
            "capture_id": fr["capture_id"],
            "photo_id": fr["photo_id"],
            "filename": fr["filename"],
            "group_id": fr.get("group_id"),
            "eye_summary": fr.get("portrait_eyes", {}).get("eye_summary"),
            "blur_state": fr.get("focus_exposure", {}).get("blur_state"),
            "reasons": fr.get("review_reasons", []),
        }
        for fr in analyzed
        if fr.get("human_review_required")
    ]

    model_comparison = inspector.capability_report()
    if face_landmarker_model:
        model_comparison["face_landmarker_model"] = str(Path(face_landmarker_model).resolve())
    report = {
        "schema": "lightroom-advanced-triage-report/v1",
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "status": "completed",
        "model_comparison": model_comparison,
        "roster_validation": roster_validation,
        "summary_counts": {
            "total": len(analyzed),
            "analyzed": len(valid_indices),
            "groups": len(group_reports),
            "multi_frame_groups": sum(1 for g in group_reports if g["size"] > 1),
            "pick_candidates": sum(1 for s in staging_items if s["recommended_cull_action"] == "pick_candidate"),
            "reject_candidates": sum(1 for s in staging_items if s["recommended_cull_action"] == "reject_candidate"),
            "human_review_required": len(review_queue),
        },
        "groups": group_reports,
        "review_queue": review_queue,
        "frames": analyzed,
    }
    manifest = {
        "schema": "lightroom-cull-staging/v1",
        "generated_at": report["generated_at"],
        "report_path": str((out_path / "triage_report.json").resolve()),
        "items": staging_items,
    }

    (out_path / "triage_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    (out_path / "lightroom_staging_manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")

    md_lines = [
        "# Advanced Lightroom Batch Triage Summary",
        "",
        f"- Analyzed: {report['summary_counts']['analyzed']} / {report['summary_counts']['total']}",
        f"- Duplicate/Burst Groups: {report['summary_counts']['multi_frame_groups']} (Total Groups: {report['summary_counts']['groups']})",
        f"- Pick Candidates: {report['summary_counts']['pick_candidates']} | Reject Candidates: {report['summary_counts']['reject_candidates']} | Human Review Queue: {report['summary_counts']['human_review_required']}",
        f"- Face Detector Backend: `cv2 {report['model_comparison']['cv2_version']}` (CascadeClassifier=`{report['model_comparison']['opencv_cascade_classifier_available']}`, YuNet weights=`{report['model_comparison']['yunet_weights_loaded']}`)",
        "",
        "## Near-Duplicate & Burst Group Rankings",
        "",
        "| Group | Rank | Capture ID | File | Score | Subject Tenengrad | Blur State | Eye State | Action |",
        "|---|---:|---|---|---:|---:|---|---|---|",
    ]
    for grp in group_reports:
        for m in grp["members"]:
            fr = next(x for x in analyzed if x["capture_id"] == m["capture_id"])
            md_lines.append(
                f"| {grp['group_id']} | {m['rank']} | {m['capture_id']} | {m['filename']} | "
                f"{m['quality_score']:.1f} | {fr['focus_exposure']['tenengrad_subject']:.2f} | "
                f"{m['blur_state']} | {m['eye_summary']} | {m['recommended_cull_action']} |"
            )
    if review_queue:
        md_lines.extend(["", "## Human Review Queue", ""])
        for rq in review_queue:
            md_lines.append(
                f"- **{rq['capture_id']}** (`{rq['filename']}`): eye=`{rq['eye_summary']}`, blur=`{rq['blur_state']}`, reasons={rq['reasons']}"
            )
    (out_path / "triage_summary.md").write_text("\n".join(md_lines) + "\n", encoding="utf-8")
    return report


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Advanced local Lightroom batch culling engine")
    p.add_argument("--roster-json", default=None, help="JSON capture roster with capture_id, photo_id, source_path")
    p.add_argument("--images-dir", default=None, help="Fallback directory of raster previews/images")
    p.add_argument("--out-dir", required=True, help="Output directory for triage_report.json, manifest, face_crops")
    models = Path(__file__).resolve().parents[4] / "runtime/lightroom/models"
    default_yunet = models / "face_detection_yunet_2026may.onnx"
    p.add_argument("--yunet-model", default=str(default_yunet) if default_yunet.is_file() else None,
                   help="Path to YuNet ONNX weights")
    p.add_argument("--eye-onnx-model", default=None, help="Path to optional eye openness ONNX classifier")
    default_landmarker = models / "face_landmarker.task"
    p.add_argument("--face-landmarker", type=Path, default=default_landmarker if default_landmarker.is_file() else None,
                   help="Local MediaPipe Face Landmarker model for eyelids")
    p.add_argument("--min-face-px", type=int, default=64)
    p.add_argument("--min-face-sharpness", type=float, default=18.0)
    p.add_argument("--no-face-crops", action="store_true")
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    report = run_advanced_triage(
        out_dir=args.out_dir,
        roster_json=args.roster_json,
        images_dir=args.images_dir,
        yunet_model_path=args.yunet_model,
        eye_onnx_model_path=args.eye_onnx_model,
        face_landmarker_model=args.face_landmarker,
        min_face_px=args.min_face_px,
        min_face_sharpness=args.min_face_sharpness,
        save_face_crops=not args.no_face_crops,
    )
    print(json.dumps({"status": report["status"], "summary_counts": report.get("summary_counts", {})}, indent=2))
    return 0 if report["status"] == "completed" else 2


if __name__ == "__main__":
    raise SystemExit(main())
