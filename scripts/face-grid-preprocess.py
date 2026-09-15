#!/usr/bin/env python3
"""生产用的人脸局部井字预处理：stdin JSON -> 派生 PNG + stdout JSON。"""

from __future__ import annotations

import json
import os
import shutil
import sys
import urllib.request
from pathlib import Path

from PIL import Image, ImageDraw

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8")

ROOT = Path(__file__).resolve().parents[1]
MODEL_NAME = "face_detection_yunet_2023mar.onnx"
MODEL_URL = "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/" + MODEL_NAME


def ensure_model() -> str:
    source = ROOT / ".tools" / MODEL_NAME
    if not source.exists():
        source.parent.mkdir(parents=True, exist_ok=True)
        urllib.request.urlretrieve(MODEL_URL, source)
    cache_dir = Path(r"C:\Windows\Temp") if os.name == "nt" else source.parent
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache = cache_dir / ("starforge_" + MODEL_NAME)
    if not cache.exists() or cache.stat().st_size != source.stat().st_size:
        shutil.copyfile(source, cache)
    return str(cache)


def grid_settings(item_type: str) -> tuple[int, float, int]:
    if item_type in {"keyframe-board", "identity-face", "stage-outfit", "character-reference-board"}:
        return 96, 0.020, 5
    return 64, 0.018, 5


def add_face_grid(image: Image.Image, item_type: str) -> tuple[Image.Image, list[dict]]:
    import cv2
    import numpy as np

    opacity, line_scale, divisions = grid_settings(item_type)
    rgb = image.convert("RGB")
    bgr = cv2.cvtColor(np.asarray(rgb), cv2.COLOR_RGB2BGR)
    h, w = bgr.shape[:2]
    detector = cv2.FaceDetectorYN.create(ensure_model(), "", (w, h), 0.4, 0.3, 5000)
    detector.setInputSize((w, h))
    _, faces = detector.detect(bgr)

    overlay = Image.new("RGBA", rgb.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    applied: list[dict] = []
    if faces is not None:
        for face in faces:
            x, y, fw, fh = (int(v) for v in face[:4])
            if fw < 40 or fh < 40:
                continue
            left_eye = face[4:6]
            right_eye = face[6:8]
            nose = face[8:10]
            eye_mid = (left_eye + right_eye) / 2.0
            eye_distance = float(((right_eye - left_eye) ** 2).sum() ** 0.5)
            yaw = abs(float(nose[0] - eye_mid[0])) / max(1.0, eye_distance)
            if yaw > 0.2:
                continue
            x0, y0, x1, y1 = x, y, min(w, x + fw), min(h, y + fh)
            bw, bh = x1 - x0, y1 - y0
            if bw <= 0 or bh <= 0:
                continue
            line_width = max(2, round(min(bw, bh) * line_scale))
            color = (255, 255, 255, opacity)
            for i in range(1, divisions):
                gx = round(x0 + bw * i / divisions)
                draw.line((gx, y0, gx, y1), fill=color, width=line_width)
            for i in range(1, divisions):
                gy = round(y0 + bh * i / divisions)
                draw.line((x0, gy, x1, gy), fill=color, width=line_width)
            applied.append({
                "x": x0, "y": y0, "width": bw, "height": bh,
                "yaw": round(yaw, 4), "opacity": opacity, "lineWidth": line_width,
            })

    return Image.alpha_composite(rgb.convert("RGBA"), overlay).convert("RGB"), applied


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "missing payload JSON path"}, ensure_ascii=False), file=sys.stderr)
        return 2
    try:
        payload = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    except Exception as error:
        print(json.dumps({"ok": False, "error": f"invalid payload JSON: {error}"}, ensure_ascii=False), file=sys.stderr)
        return 2

    output_dir = Path(payload["outputDir"])
    refs = payload.get("references") or []
    output_dir.mkdir(parents=True, exist_ok=True)
    results: list[dict] = []
    for index, ref in enumerate(refs, start=1):
        source = Path(str(ref.get("path") or ""))
        if not source.exists():
            raise FileNotFoundError(str(source))
        item_type = str(ref.get("itemType") or "")
        image = Image.open(source).convert("RGB")
        processed, faces = add_face_grid(image, item_type)
        if faces:
            destination = output_dir / f"{index:02d}-{source.stem}-facegrid.png"
            processed.save(destination, format="PNG", optimize=True)
            results.append({"index": index - 1, "processedPath": str(destination), "faceCount": len(faces), "faces": faces})
        else:
            results.append({"index": index - 1, "processedPath": None, "faceCount": 0, "faces": []})

    print(json.dumps({"ok": True, "references": results}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
