import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts" / "workflows" / "lightroom"))
from photo_triage import extract_exif_dict, run_triage


class PhotoTriageTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="triage-phase0-")
        self.addCleanup(temp.cleanup)
        self.dir = Path(temp.name)
        self.out = self.dir / "out"

    def write_manifest(self, rows):
        manifest = self.dir / "manifest.json"
        manifest.write_text(json.dumps({"photos": rows}), encoding="utf-8")
        return str(manifest)

    def image(self, name, **options):
        path = self.dir / name
        image = Image.new("RGB", (128, 128), (100, 150, 80))
        image.paste((200, 30, 80), (22, 20, 96, 110))
        image.save(path, **options)
        return path

    def test_groups_valid_photos_and_reports_face_detection(self):
        rows = []
        for index in range(3):
            path = self.image(f"series-{index}.png")
            rows.append({
                "photo_id": str(index), "image_path": str(path), "capture_time": 1700000000 + index,
                "aperture": 4, "shutterSpeed": "1/125", "isoSpeedRating": 200,
                "face_boxes": [[14, 15, 80, 80]],
            })
        report = run_triage(manifest_json=self.write_manifest(rows), out_dir=str(self.out))
        self.assertEqual(report["summary"]["analyzed_valid_photos"], 3)
        self.assertEqual(report["summary"]["shutter_burst_group_count"], 1)
        self.assertEqual(report["summary"]["duplicate_group_count"], 1)
        self.assertEqual(report["summary"]["warning_photo_count"], 0)
        for photo in report["photos"]:
            self.assertEqual(photo["eye_face"]["detector_backend"], "provided_face_boxes")
            self.assertEqual(photo["eye_face"]["face_count"], 1)
            self.assertEqual(photo["warnings"], [])
        persisted = json.loads((self.out / "triage_report.json").read_text(encoding="utf-8"))
        self.assertEqual(persisted["summary"], report["summary"])
        self.assertIn("Diagnostic warnings", (self.out / "triage_summary.md").read_text(encoding="utf-8"))

    def test_io_and_exif_failures_leave_structured_diagnostics(self):
        self.image("bad-exif.jpg", exif=b"Exif\x00\x00bad")
        (self.dir / "bad-decode.jpg").write_bytes(b"not a JPEG")
        with patch("photo_triage.CV2_AVAILABLE", False), patch("photo_triage.CV2_IMPORT_WARNING", "ImportError: injected"):
            report = run_triage(
                manifest_json=self.write_manifest([
                    {"photo_id": name, "image_path": str(self.dir / f"{name}.jpg")}
                    for name in ("bad-exif", "bad-decode", "missing")
                ]), out_dir=str(self.out),
            )
        photos = {photo["photo_id"]: photo for photo in report["photos"]}
        self.assertEqual(report["summary"]["analyzed_valid_photos"], 1)
        self.assertEqual(report["summary"]["warning_photo_count"], 3)
        self.assertNotIn("error", photos["bad-exif"])
        self.assertIn("exif_parse_failed", {warning["code"] for warning in photos["bad-exif"]["warnings"]})
        self.assertEqual(photos["bad-decode"]["error"], "image_decode_failed")
        self.assertEqual(photos["missing"]["error"], "image_file_not_found")
        self.assertEqual(report["environment"]["warnings"][0]["code"], "opencv_unavailable")
        warnings = report["environment"]["warnings"] + [warning for photo in photos.values() for warning in photo["warnings"]]
        self.assertEqual(report["summary"]["total_warnings"], len(warnings))
        for warning in warnings:
            self.assertEqual(set(warning), {"stage", "code", "detail"})
            self.assertTrue(all(warning.values()))

    def test_ifd_failure_preserves_readable_root_exif(self):
        exif = Image.Exif()
        exif[272] = "Test Camera"
        path = self.image("ifd.jpg", exif=exif)
        diagnostics = []
        with Image.open(path) as image, patch.object(Image.Exif, "get_ifd", side_effect=OSError("injected IFD error")):
            fields = extract_exif_dict(image, diagnostics)
            report = run_triage(images_dir=str(self.dir), out_dir=str(self.out))
        self.assertEqual(fields["cameraModel"], "Test Camera")
        self.assertEqual(diagnostics, [{"stage": "exif", "code": "exif_ifd_read_failed", "detail": "OSError: injected IFD error"}])
        self.assertEqual(report["photos"][0]["cameraModel"], "Test Camera")
        self.assertIn(diagnostics[0], report["photos"][0]["warnings"])


if __name__ == "__main__":
    unittest.main()
