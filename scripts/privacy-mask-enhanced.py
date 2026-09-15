#!/usr/bin/env python3
"""隐私审核回退：对已经被拦截的人脸参考图做增强局部遮罩。

只在方舟返回 InputImageSensitiveContentDetected.PrivacyInformation 后调用；
正常请求仍使用原来的轻量井字机制。
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
MODEL_NAME = "face_detection_yunet_2023mar.onnx"


def model_path() -> str:
    source = ROOT / ".tools" / MODEL_NAME
    if not source.exists():
        raise FileNotFoundError(str(source))
    cache_dir = Path(r"C:\Windows\Temp") if os.name == "nt" else source.parent
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache = cache_dir / ("starforge_" + MODEL_NAME)
    if not cache.exists() or cache.stat().st_size != source.stat().st_size:
        shutil.copyfile(source, cache)
    return str(cache)


def detect_faces(image: Image.Image) -> list:
    import cv2
    import numpy as np

    bgr = cv2.cvtColor(np.asarray(image.convert("RGB")), cv2.COLOR_RGB2BGR)
    h, w = bgr.shape[:2]
    detector = cv2.FaceDetectorYN.create(model_path(), "", (w, h), 0.4, 0.3, 5000)
    detector.setInputSize((w, h))
    _, faces = detector.detect(bgr)
    return [] if faces is None else faces


def with_grid(image: Image.Image, faces: list, opacity: int, line_scale: float, divisions: int) -> Image.Image:
    overlay = Image.new("RGBA", image.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    for face in faces:
        x, y, fw, fh = (int(v) for v in face[:4])
        if fw < 24 or fh < 24:
            continue
        line_width = max(3, round(min(fw, fh) * line_scale))
        color = (255, 255, 255, min(255, opacity))
        for i in range(1, divisions):
            gx = round(x + fw * i / divisions)
            draw.line((gx, y, gx, y + fh), fill=color, width=line_width)
        for i in range(1, divisions):
            gy = round(y + fh * i / divisions)
            draw.line((x, gy, x + fw, gy), fill=color, width=line_width)
    return Image.alpha_composite(image.convert("RGBA"), overlay).convert("RGB")


def with_mosaic(image: Image.Image, faces: list, blocks: int) -> Image.Image:
    result = image.copy()
    for face in faces:
        x, y, fw, fh = (int(v) for v in face[:4])
        if fw < 24 or fh < 24:
            continue
        region = result.crop((x, y, x + fw, y + fh))
        mosaic = region.resize((blocks, blocks), Image.Resampling.BILINEAR).resize(
            (fw, fh), Image.Resampling.NEAREST,
        )
        result.paste(mosaic, (x, y))
    return result


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    try:
        source = Image.open(args.input).convert("RGB")
        faces = detect_faces(source)
        if len(faces) == 0:
            return_code = 1
            print(json.dumps({"ok": False, "error": "未检测到可用于增强遮罩的人脸"}, ensure_ascii=False))
            return return_code

        variants = [
            ("强井字", lambda im: with_grid(im, detect_faces(im), 220, 0.06, 5)),
            ("加密强井字", lambda im: with_grid(im, detect_faces(im), 255, 0.08, 7)),
            ("人脸马赛克", lambda im: with_mosaic(im, detect_faces(im), 12)),
        ]
        chosen = None
        for name, make in variants:
            candidate = make(source)
            remaining = detect_faces(candidate)
            if len(remaining) == 0:
                chosen = (name, candidate, 0)
                break
            chosen = (name, candidate, len(remaining))

        assert chosen is not None
        args.output.parent.mkdir(parents=True, exist_ok=True)
        chosen[1].save(args.output, format="PNG", optimize=True)
        print(json.dumps({
            "ok": True,
            "variant": chosen[0],
            "remainingFaces": chosen[2],
            "output": str(args.output),
            "bytes": args.output.stat().st_size,
        }, ensure_ascii=False))
        return 0
    except Exception as error:  # noqa: BLE001
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
