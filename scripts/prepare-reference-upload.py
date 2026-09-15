#!/usr/bin/env python3
"""把参考图压成适合公网传输的 JPEG 副本。

原始资产仍保持原图不变；这里只处理上传给外部模型供应商的副本。
Quick Tunnel 等穿透通道吞吐较低，6 张 2–3MB PNG 很容易触发供应商下载超时。
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from PIL import Image, ImageOps


def prepare(input_path: Path, output_path: Path, max_dim: int, quality: int) -> dict:
    with Image.open(input_path) as source:
        image = ImageOps.exif_transpose(source)

        # JPEG 不支持透明通道，透明区域统一铺白，避免出现黑底。
        if image.mode in ("RGBA", "LA") or (image.mode == "P" and "transparency" in image.info):
            rgba = image.convert("RGBA")
            background = Image.new("RGB", rgba.size, "white")
            background.paste(rgba, mask=rgba.getchannel("A"))
            image = background
        else:
            image = image.convert("RGB")

        if max(image.size) > max_dim:
            image.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)

        output_path.parent.mkdir(parents=True, exist_ok=True)
        image.save(
            output_path,
            "JPEG",
            quality=max(1, min(quality, 100)),
            optimize=True,
            progressive=True,
        )

    return {
        "ok": True,
        "input": str(input_path),
        "output": str(output_path),
        "bytes": output_path.stat().st_size,
    }


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("input", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--max-dim", type=int, default=1600)
    parser.add_argument("--quality", type=int, default=88)
    args = parser.parse_args()

    try:
        result = prepare(args.input, args.output, args.max_dim, args.quality)
    except Exception as error:  # noqa: BLE001 - CLI 需要把原因原样交给 Node
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
