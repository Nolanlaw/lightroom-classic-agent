"""Use local face blendshapes to check both eyes before scoring a burst photo."""
from pathlib import Path
import sys

import numpy as np


class LocalEyeLandmarks:
    def __init__(self, model, min_face_px):
        deps = Path(__file__).resolve().parents[4] / "runtime/lightroom/face-landmarker-python"
        if deps.is_dir():
            sys.path.insert(0, str(deps))
        import mediapipe as mp

        options = mp.tasks.vision.FaceLandmarkerOptions(
            base_options=mp.tasks.BaseOptions(model_asset_path=str(model)),
            running_mode=mp.tasks.vision.RunningMode.IMAGE,
            num_faces=8,
            output_face_blendshapes=True,
        )
        self.model = mp.tasks.vision.FaceLandmarker.create_from_options(options)
        self.mp = mp
        self.min_face_px = min_face_px

    def close(self):
        self.model.close()

    def assess(self, rgb, prior):
        height, width = rgb.shape[:2]
        result = self.model.detect(self.mp.Image(image_format=self.mp.ImageFormat.SRGB,
                                                 data=np.ascontiguousarray(rgb)))
        if not result.face_landmarks:
            if not prior["face_count"]:
                return prior
            return dict(prior, eye_summary="uncertain", human_review_required=True,
                        review_labels=["eyelid_model_has_no_readable_face"])
        faces = []
        for shape, landmarks in zip(result.face_blendshapes, result.face_landmarks):
            x = max(0, round(min(p.x for p in landmarks) * width))
            y = max(0, round(min(p.y for p in landmarks) * height))
            w = min(width - x, round(max(p.x for p in landmarks) * width) - x)
            h = min(height - y, round(max(p.y for p in landmarks) * height) - y)
            scores = {v.category_name: v.score for v in shape}
            blink = [float(scores[key]) for key in ("eyeBlinkLeft", "eyeBlinkRight")]
            nose = (landmarks[1].x - landmarks[234].x) / max(0.001, landmarks[454].x - landmarks[234].x)
            if min(w, h) < self.min_face_px:
                state = "unknown"
            elif not 0.27 <= nose <= 0.73:
                state = "head_turn"
            elif min(blink) >= 0.45:
                state = "likely_closed"
            elif max(blink) <= 0.25:
                state = "open"
            else:
                state = "uncertain"
            faces.append({"box": [x, y, w, h], "eye_status": state,
                          "blink_score_both_eyes": blink, "nose_position": float(nose)})
        states = {f["eye_status"] for f in faces}
        if any(s in states for s in ("uncertain", "unknown", "head_turn")) or prior["face_count"] > len(faces):
            summary = "uncertain"
        else:
            summary = "likely_closed" if "likely_closed" in states else "open"
        review = summary != "open"
        return {"backend":"mediapipe_face_landmarker_cpu", "face_count":len(faces), "faces":faces,
                "eye_summary":summary, "human_review_required":review,
                "gray_zone_reason":"confirm_eyelids_from_preview" if review else None,
                "review_labels":["confirm_eyelids_from_preview"] if review else []}
