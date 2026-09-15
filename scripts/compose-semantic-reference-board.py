#!/usr/bin/env python3
"""按 JSON 清单机械拼合语义参考板；只缩放、留白和排版，不重绘输入资产。"""

from __future__ import annotations

import json
import math
import os
import sys
import uuid
from pathlib import Path

from PIL import Image, ImageDraw, ImageOps


# Provider APIs commonly reject unusually tall or wide reference images.
# Keep both height/width and its reciprocal safely inside 0.40-2.50 without
# cropping or distorting any source asset; padding is semantically neutral.
SAFE_MIN_RATIO = 0.42
SAFE_MAX_RATIO = 1 / SAFE_MIN_RATIO


def pad_to_safe_ratio(image: Image.Image, fill: str = "#111827") -> Image.Image:
    width, height = image.size
    ratio = height / width
    if SAFE_MIN_RATIO <= ratio <= SAFE_MAX_RATIO:
        return image
    if ratio > SAFE_MAX_RATIO:
        target_width = math.ceil(height / SAFE_MAX_RATIO)
        target_height = height
    else:
        target_width = width
        target_height = math.ceil(width * SAFE_MIN_RATIO)
    padded = Image.new("RGB", (target_width, target_height), fill)
    padded.paste(image, ((target_width - width) // 2, (target_height - height) // 2))
    return padded


def compose(manifest_path: Path) -> dict:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    output_path = Path(manifest["outputPath"])
    cells = manifest.get("cells", [])
    columns = max(1, min(4, int(manifest.get("columns", 2))))
    if not cells or not any(cell.get("path") for cell in cells):
        raise ValueError("reference board needs at least one source image")

    tile_width = 640
    tile_height = 760 if manifest.get("kind") == "character" else 640
    label_height = 58
    gap = 16
    rows = (len(cells) + columns - 1) // columns
    canvas = Image.new(
        "RGB",
        (columns * tile_width + (columns + 1) * gap, rows * tile_height + (rows + 1) * gap),
        "#111827",
    )
    draw = ImageDraw.Draw(canvas)

    for index, cell in enumerate(cells):
        column, row = index % columns, index // columns
        left = gap + column * tile_width
        top = gap + row * tile_height
        draw.rectangle(
            (left, top, left + tile_width - 1, top + tile_height - 1),
            fill="#f8fafc",
            outline="#64748b",
            width=3,
        )
        draw.rectangle((left, top, left + tile_width - 1, top + label_height), fill="#0f172a")
        draw.text((left + 18, top + 19), str(cell.get("label", f"CELL-{index + 1}")), fill="white")
        source_path = cell.get("path")
        if not source_path:
            draw.text((left + 18, top + label_height + 22), "RESERVED", fill="#94a3b8")
            continue
        with Image.open(source_path) as source:
            image = ImageOps.exif_transpose(source).convert("RGB")
            fitted = ImageOps.contain(
                image,
                (tile_width - 28, tile_height - label_height - 28),
                Image.Resampling.LANCZOS,
            )
        image_left = left + (tile_width - fitted.width) // 2
        image_top = top + label_height + (tile_height - label_height - fitted.height) // 2
        canvas.paste(fitted, (image_left, image_top))

    canvas = pad_to_safe_ratio(canvas)

    output_path.parent.mkdir(parents=True, exist_ok=True)
    temporary_path = output_path.with_name(
        f"{output_path.stem}.{os.getpid()}.{uuid.uuid4().hex}.tmp.jpg"
    )
    try:
        canvas.save(temporary_path, "JPEG", quality=94, subsampling=0, progressive=False, optimize=False)
        with Image.open(temporary_path) as verified:
            verified.load()
            width, height = verified.size
        os.replace(temporary_path, output_path)
    finally:
        temporary_path.unlink(missing_ok=True)
    return {"ok": True, "output": str(output_path), "width": width, "height": height, "count": len(cells)}


def main() -> int:
    if len(sys.argv) != 2:
        print(json.dumps({"ok": False, "error": "expected manifest path"}))
        return 2
    try:
        result = compose(Path(sys.argv[1]))
    except Exception as error:  # noqa: BLE001 - CLI 需要回传具体图片错误
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
