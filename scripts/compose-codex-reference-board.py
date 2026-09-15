#!/usr/bin/env python3
"""把超出 Codex/image_gen 附件上限的参考图合成一张有编号的资产板。"""

from __future__ import annotations

import json
import math
import os
import sys
import uuid
from pathlib import Path

from PIL import Image, ImageDraw, ImageOps


def compose(output_path: Path, start_index: int, sources: list[Path]) -> dict:
    if not sources:
        raise ValueError("reference board needs at least one source image")
    columns = 2 if len(sources) <= 4 else 3
    rows = math.ceil(len(sources) / columns)
    tile_width, tile_height, label_height, gap = 640, 640, 54, 16
    canvas = Image.new(
        "RGB",
        (columns * tile_width + (columns + 1) * gap, rows * tile_height + (rows + 1) * gap),
        "#111827",
    )
    draw = ImageDraw.Draw(canvas)

    for offset, source_path in enumerate(sources):
        with Image.open(source_path) as source:
            image = ImageOps.exif_transpose(source).convert("RGB")
            fitted = ImageOps.contain(image, (tile_width - 24, tile_height - label_height - 24), Image.Resampling.LANCZOS)
        column, row = offset % columns, offset // columns
        left = gap + column * tile_width
        top = gap + row * tile_height
        draw.rectangle((left, top, left + tile_width - 1, top + tile_height - 1), fill="#f8fafc", outline="#64748b", width=3)
        image_left = left + (tile_width - fitted.width) // 2
        image_top = top + label_height + (tile_height - label_height - fitted.height) // 2
        canvas.paste(fitted, (image_left, image_top))
        draw.rectangle((left, top, left + tile_width - 1, top + label_height), fill="#0f172a")
        draw.text((left + 18, top + 17), f"REF {start_index + offset}", fill="white")

    output_path.parent.mkdir(parents=True, exist_ok=True)
    temporary_path = output_path.with_name(
        f"{output_path.stem}.{os.getpid()}.{uuid.uuid4().hex}.tmp.jpg"
    )
    try:
        canvas.save(
            temporary_path,
            "JPEG",
            quality=94,
            subsampling=0,
            progressive=False,
            optimize=False,
        )
        with Image.open(temporary_path) as verified:
            verified.load()
            width, height = verified.size
        os.replace(temporary_path, output_path)
    finally:
        temporary_path.unlink(missing_ok=True)
    return {"ok": True, "output": str(output_path), "width": width, "height": height, "count": len(sources)}


def main() -> int:
    if len(sys.argv) < 5:
        print(json.dumps({"ok": False, "error": "expected output, start index and source paths"}))
        return 2
    try:
        result = compose(Path(sys.argv[1]), int(sys.argv[2]), [Path(path) for path in sys.argv[3:]])
    except Exception as error:  # noqa: BLE001 - CLI 需要返回具体图片问题
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
