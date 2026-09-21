#!/usr/bin/env python3
"""关键帧分格精修：把 2×2 关键帧总图里的某一格裁出来，或把精修后的分格原位贴回去。

只做裁切、缩放与合成，不重绘像素；参数走 JSON 清单，避免 Windows 路径转义问题。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

from PIL import Image


def _rect(payload: dict) -> tuple[int, int, int, int]:
    rect = payload.get("rect") or {}
    left = int(rect.get("left", 0))
    top = int(rect.get("top", 0))
    width = int(rect.get("width", 0))
    height = int(rect.get("height", 0))
    if width <= 0 or height <= 0:
        raise ValueError("rect 宽高必须为正数")
    return left, top, width, height


def crop(payload: dict) -> dict:
    source = Path(payload["sourcePath"])
    output = Path(payload["outputPath"])
    left, top, width, height = _rect(payload)
    with Image.open(source) as image:
        image = image.convert("RGB")
        if left + width > image.width or top + height > image.height:
            raise ValueError(f"裁切范围超出底图：底图 {image.width}x{image.height}，请求 {left},{top},{width},{height}")
        cropped = image.crop((left, top, left + width, top + height))
        output.parent.mkdir(parents=True, exist_ok=True)
        cropped.save(output, format="PNG")
        return {"ok": True, "outputPath": str(output), "width": cropped.width, "height": cropped.height}


def paste(payload: dict) -> dict:
    base = Path(payload["basePath"])
    panel = Path(payload["panelPath"])
    output = Path(payload["outputPath"])
    left, top, width, height = _rect(payload)
    with Image.open(base) as base_image:
        composed = base_image.convert("RGB")
        with Image.open(panel) as panel_image:
            resized = panel_image.convert("RGB")
            if resized.size != (width, height):
                resized = resized.resize((width, height), Image.LANCZOS)
            if left + width > composed.width or top + height > composed.height:
                raise ValueError("回贴范围超出底图")
            composed.paste(resized, (left, top))
        output.parent.mkdir(parents=True, exist_ok=True)
        composed.save(output, format="PNG")
        return {"ok": True, "outputPath": str(output), "width": composed.width, "height": composed.height}


def main() -> int:
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "需要 JSON 清单路径"}, ensure_ascii=False))
        return 2
    payload = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    mode = payload.get("mode")
    try:
        result = crop(payload) if mode == "crop" else paste(payload) if mode == "paste" else None
        if result is None:
            raise ValueError(f"未知模式：{mode}")
    except Exception as error:  # noqa: BLE001 - CLI 需要把失败原因交给调用方
        print(json.dumps({"ok": False, "error": str(error)}, ensure_ascii=False))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())