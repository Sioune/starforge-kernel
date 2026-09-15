#!/usr/bin/env python3
"""为 Codex/image_gen 生成兼容、可复用的基线 RGB JPEG 附件副本。

不修改原资产。Codex 的 PNG 解码器对部分完全合法的压缩流仍不稳定，因此专用附件
统一绕开 PNG，清除 ICC/EXIF 等附加块，并在落盘后再次完整解码校验。
"""

from __future__ import annotations

import json
import os
import sys
import uuid
from pathlib import Path

from PIL import Image, ImageOps


def normalize(source_path: Path, output_path: Path) -> dict:
    with Image.open(source_path) as source:
        image = ImageOps.exif_transpose(source)
        if image.mode in ("RGBA", "LA") or (image.mode == "P" and "transparency" in image.info):
            rgba = image.convert("RGBA")
            background = Image.new("RGB", rgba.size, "white")
            background.paste(rgba, mask=rgba.getchannel("A"))
            image = background
        else:
            image = image.convert("RGB")

        if max(image.size) > 2048:
            image.thumbnail((2048, 2048), Image.Resampling.LANCZOS)

        output_path.parent.mkdir(parents=True, exist_ok=True)
        temporary_path = output_path.with_name(
            f"{output_path.stem}.{os.getpid()}.{uuid.uuid4().hex}.tmp.jpg"
        )
        image.save(
            temporary_path,
            "JPEG",
            quality=95,
            subsampling=0,
            progressive=False,
            optimize=False,
        )

    try:
        # 只有重新打开并完整读取成功，才替换缓存目标，避免留下半张图。
        with Image.open(temporary_path) as verified:
            verified.load()
            width, height = verified.size
            if verified.mode != "RGB":
                raise ValueError(f"normalized image mode is {verified.mode}, expected RGB")
        os.replace(temporary_path, output_path)
    finally:
        temporary_path.unlink(missing_ok=True)
    return {
        "ok": True,
        "output": str(output_path),
        "width": width,
        "height": height,
        "bytes": output_path.stat().st_size,
    }


def main() -> int:
    if len(sys.argv) != 3:
        print(json.dumps({"ok": False, "error": "expected input and output paths"}))
        return 2
    source_path = Path(sys.argv[1])
    output_path = Path(sys.argv[2])
    try:
        result = normalize(source_path, output_path)
    except Exception as error:  # noqa: BLE001 - CLI 必须把具体解码问题交回内核
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
