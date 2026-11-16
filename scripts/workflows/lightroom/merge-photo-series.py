"""Merge a local photo series into a TIFF that Lightroom Classic can import."""
import argparse
import json
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageOps
import tifffile


def read_photo(path, profile_required=False):
    with Image.open(path) as photo:
        icc = photo.info.get("icc_profile")
        orientation = photo.getexif().get(274, 1)
        if photo.format == "TIFF" and orientation == 1:
            pixels = tifffile.imread(path)
        else:
            pixels = np.asarray(ImageOps.exif_transpose(photo))
    if pixels.ndim != 3 or pixels.shape[2] != 3 or pixels.dtype not in (np.uint8, np.uint16):
        raise ValueError(f"Supply an RGB TIFF, PNG or JPEG with 8-bit or 16-bit samples: {path}")
    if profile_required and not icc:
        raise ValueError(f"Missing ICC profile: {path}")
    return pixels, icc


def image_float(im):
    return im.astype(np.float32) / np.iinfo(im.dtype).max


def exposure(photos):
    if len(photos) < 3 or len({x.shape for x in photos}) != 1:
        raise ValueError("Use at least three already aligned RGB bracket exposures of equal dimensions")
    # OpenCV's Mertens implementation expects data scaled to the 0–255
    # interval. Float inputs retain the original high-bit-depth precision.
    data = [np.ascontiguousarray(image_float(im) * 255.0) for im in photos]
    fused = cv2.createMergeMertens(1.0, 1.0, 1.0).process(data)
    if not np.isfinite(fused).all() or float(np.ptp(fused)) < 1e-6:
        raise ValueError("Exposure fusion did not produce useful pixel data")
    return np.rint(fused.clip(0, 1) * 65535).astype(np.uint16)


def panorama(photos, projection):
    values = [cv2.cvtColor(np.rint(image_float(im) * 255).astype(np.uint8), cv2.COLOR_RGB2BGR)
              for im in photos]
    mode = cv2.Stitcher_SCANS if projection == "planar" else cv2.Stitcher_PANORAMA
    stitcher = cv2.Stitcher_create(mode)
    status, result = stitcher.stitch(values)
    if status != cv2.Stitcher_OK or result is None or min(result.shape[:2]) < 16:
        raise ValueError(f"OpenCV stitch status {status}. Check overlap, projection and correspondence.")
    return cv2.cvtColor(result, cv2.COLOR_BGR2RGB)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("exposure", "panorama"))
    parser.add_argument("output", type=Path)
    parser.add_argument("inputs", type=Path, nargs="+")
    parser.add_argument("--projection", choices=("planar", "panorama"), default="panorama")
    parser.add_argument("--require-icc", action="store_true")
    args = parser.parse_args()
    paths = [p.resolve(strict=True) for p in args.inputs]
    out = args.output.resolve()
    if len(set(paths)) != len(paths) or len(paths) < 2 or out.exists() or out in paths or out.suffix.lower() not in (".tif", ".tiff"):
        parser.error("Supply distinct local images and a new .tif or .tiff path")
    inputs = [read_photo(path, args.require_icc) for path in paths]
    photos, profiles = zip(*inputs)
    if len(set(profiles)) != 1:
        raise ValueError("Convert the input images to a consistent RGB profile before fusion")
    if args.operation == "exposure":
        output = exposure(photos)
    else:
        output = panorama(photos, args.projection)
    out.parent.mkdir(parents=True, exist_ok=True)
    icc = profiles[0]
    with out.open("xb") as target:
        tifffile.imwrite(target, output, photometric="rgb", metadata=None,
                         extratags=[(34675, 7, len(icc), icc, False)] if icc else None)
    print(json.dumps({"file": str(out), "operation": args.operation, "inputs": len(paths), "width": output.shape[1],
                      "height": output.shape[0], "bits": output.dtype.itemsize * 8, "embedded_icc": bool(icc)}))


if __name__ == "__main__":
    main()
