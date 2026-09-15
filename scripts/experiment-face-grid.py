#!/usr/bin/env python3
"""
方案2的独立实验：人脸局部井字预处理。
1. 从 SQLite 按真实参考图顺序找出当前会传给视频 API 的图片；
2. 支持全图网格、人脸局部网格、只处理正脸三种模式；
3. 原图不覆盖，派生图写入 experiments/.../upload-ready；
4. 正脸阈值、网格密度、线宽、透明度、图片级强度都可配置；
5. 可选 --submit，直接把派生图提交视频 API 做验证。

最终验证规格：docs/scheme2-face-grid.preset.json
完整机制说明：docs/方案2-人脸井字预处理.md

该脚本不写 kernel.sqlite，不创建 jobs，不修改现有生成机制。
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import os
import shutil
import sqlite3
import sys
import time
import urllib.request
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
DB_PATH = ROOT / "data" / "kernel.sqlite"
DEFAULT_SHOT_ID = "sht_On2GK-en"
DEFAULT_OUTPUT = ROOT / "experiments" / "E01-SH001-face-grid"


def sqlite_rows(db: Path, sql: str, params: tuple = ()) -> list[sqlite3.Row]:
    con = sqlite3.connect(db)
    con.row_factory = sqlite3.Row
    try:
        return con.execute(sql, params).fetchall()
    finally:
        con.close()


def load_reference_plan(shot_id: str) -> tuple[list[dict], str]:
    selected = sqlite_rows(
        DB_PATH,
        """
        SELECT id, path, width, height
          FROM assets
         WHERE shot_id = ? AND kind = 'image' AND selected = 1
         ORDER BY created_at DESC
         LIMIT 1
        """,
        (shot_id,),
    )
    if not selected:
        raise RuntimeError("当前分镜没有已优选的关键帧图")

    refs: list[dict] = [{
        "order": 1,
        "role": "keyframe",
        "title": "本镜关键帧总图",
        "purpose": "整镜动作推进和构图控制（左上 First / 右上 过渡1 / 左下 过渡2 / 右下 Last）",
        "asset_id": selected[0]["id"],
        "path": selected[0]["path"],
        "width": selected[0]["width"],
        "height": selected[0]["height"],
    }]

    rows = sqlite_rows(
        DB_PATH,
        """
        SELECT sar.role, ai.title, ai.item_type, a.id AS asset_id, a.path, a.width, a.height
          FROM shot_asset_refs sar
          JOIN asset_items ai ON ai.id = sar.item_id
          LEFT JOIN assets a ON a.id = ai.approved_asset_id
         WHERE sar.shot_id = ?
         ORDER BY sar.created_at ASC
        """,
        (shot_id,),
    )
    for row in rows:
        if not row["path"]:
            raise RuntimeError(f"资产 {row['title']} 没有已批准图片")
        refs.append({
            "order": len(refs) + 1,
            "role": row["role"],
            "title": row["title"],
            "purpose": row["item_type"],
            "asset_id": row["asset_id"],
            "path": row["path"],
            "width": row["width"],
            "height": row["height"],
        })

    prompt_row = sqlite_rows(DB_PATH, "SELECT video_prompt FROM shots WHERE id = ?", (shot_id,))
    if not prompt_row or not prompt_row[0]["video_prompt"]:
        raise RuntimeError("当前分镜没有 video_prompt")
    return refs, prompt_row[0]["video_prompt"]


def ensure_face_model() -> str:
    source = ROOT / "experiments" / "models" / "face_detection_yunet_2023mar.onnx"
    source.parent.mkdir(parents=True, exist_ok=True)
    if not source.exists():
        urllib.request.urlretrieve(
            "https://github.com/opencv/opencv_zoo/raw/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx",
            source,
        )
    cache_dir = Path(r"C:\Windows\Temp") if os.name == "nt" else source.parent
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache = cache_dir / "starforge_face_detection_yunet_2023mar.onnx"
    if not cache.exists() or cache.stat().st_size != source.stat().st_size:
        shutil.copyfile(source, cache)
    return str(cache)


def add_face_grid_only(
    src: Path,
    dst: Path,
    opacity: int,
    width_scale: float,
    divisions: int,
    score_threshold: float,
    min_face: int,
    max_yaw: float,
    face_pad: float,
) -> list[dict]:
    # cv2.imread 在 Windows 中文路径下不稳定，统一从 bytes 解码。
    import cv2
    import numpy as np

    image = Image.open(src).convert("RGB")
    w, h = image.size
    bgr = cv2.cvtColor(np.asarray(image), cv2.COLOR_RGB2BGR)
    detector = cv2.FaceDetectorYN.create(
        ensure_face_model(), "", (w, h), score_threshold, 0.3, 5000
    )
    detector.setInputSize((w, h))
    _, faces = detector.detect(bgr)

    overlay = Image.new("RGBA", image.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    boxes: list[dict] = []
    if faces is not None:
        for face in faces:
            x, y, fw, fh = (int(v) for v in face[:4])
            if fw < min_face or fh < min_face:
                continue
            # 五个关键点：双眼、鼻尖、左右嘴角。鼻尖相对双眼中点的横向偏移
            # 越小，脸越接近完全正面；偏移过大的侧脸直接跳遮挡。
            left_eye = face[4:6]
            right_eye = face[6:8]
            nose = face[8:10]
            eye_mid = (left_eye + right_eye) / 2.0
            eye_distance = float(((right_eye - left_eye) ** 2).sum() ** 0.5)
            yaw = abs(float(nose[0] - eye_mid[0])) / max(1.0, eye_distance)
            if yaw > max_yaw:
                continue

            pad_x = round(fw * face_pad)
            pad_y = round(fh * face_pad)
            x0 = max(0, x - pad_x)
            y0 = max(0, y - pad_y)
            x1 = min(w, x + fw + pad_x)
            y1 = min(h, y + fh + pad_y)
            if x1 <= x0 or y1 <= y0:
                continue
            bw, bh = x1 - x0, y1 - y0
            line_width = max(2, round(min(bw, bh) * width_scale))
            color = (255, 255, 255, opacity)
            for index in range(1, divisions):
                gx = round(x0 + bw * index / divisions)
                draw.line((gx, y0, gx, y1), fill=color, width=line_width)
            for index in range(1, divisions):
                gy = round(y0 + bh * index / divisions)
                draw.line((x0, gy, x1, gy), fill=color, width=line_width)
            boxes.append({
                "x": x0, "y": y0, "width": bw, "height": bh,
                "score": round(float(face[-1]), 4),
                "yaw": round(yaw, 4),
                "frontal": True,
                "line_width": line_width,
            })

    output = Image.alpha_composite(image.convert("RGBA"), overlay).convert("RGB")
    output.save(dst, format="PNG", optimize=True)
    return boxes


def add_inner_grid(src: Path, dst: Path, opacity: int, width_scale: float, divisions: int) -> None:
    image = Image.open(src).convert("RGBA")
    w, h = image.size
    overlay = Image.new("RGBA", image.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    line_width = max(1, round(min(w, h) * width_scale))
    color = (255, 255, 255, opacity)
    for index in range(1, divisions):
        x = round(w * index / divisions)
        draw.line((x, 0, x, h), fill=color, width=line_width)
    for index in range(1, divisions):
        y = round(h * index / divisions)
        draw.line((0, y, w, y), fill=color, width=line_width)
    output = Image.alpha_composite(image, overlay).convert("RGB")
    output.save(dst, format="PNG", optimize=True)

def make_contact_sheet(rows: list[dict], output: Path) -> None:
    thumb_w, thumb_h = 320, 220
    label_h = 28
    row_h = thumb_h + label_h
    sheet = Image.new("RGB", (thumb_w * 2, row_h * len(rows)), (18, 20, 24))
    draw = ImageDraw.Draw(sheet)
    for index, row in enumerate(rows):
        y = index * row_h
        for col, key in enumerate(("original_path", "grid_path")):
            image = Image.open(row[key]).convert("RGB")
            image.thumbnail((thumb_w, thumb_h))
            x = col * thumb_w + (thumb_w - image.width) // 2
            yy = y + (thumb_h - image.height) // 2
            sheet.paste(image, (x, yy))
            draw.text((col * thumb_w + 8, y + thumb_h + 6), f"{index + 1:02d} {key.upper()}", fill=(220, 225, 232))
    sheet.save(output, format="PNG", optimize=True)


def request_json(url: str, method: str, headers: dict, payload: dict | None = None) -> dict:
    body = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=180) as response:
        return json.loads(response.read().decode("utf-8"))


def submit_experiment(refs: list[dict], prompt: str, output: Path, ratio: str, duration: int, model_override: str | None = None) -> int:
    profiles = sqlite_rows(
        DB_PATH,
        """
        SELECT config_json, secret_value
          FROM provider_profiles
         WHERE capability = 'video' AND adapter = 'volcengine-ark-video'
         ORDER BY priority ASC
         LIMIT 1
        """,
    )
    if not profiles:
        raise RuntimeError("找不到火山方舟视频组合")
    profile = profiles[0]
    config = json.loads(profile["config_json"] or "{}")
    secret = profile["secret_value"]
    if not secret:
        raise RuntimeError("火山方舟密钥未配置")

    base = str(config.get("baseUrl", "https://ark.cn-beijing.volces.com/api/v3")).rstrip("/")
    model = model_override or str(config.get("model", "doubao-seedance-1-0-pro-250528"))
    submit_path = str(config.get("submitPath", "/contents/generations/tasks"))
    submit_url = base + submit_path

    import base64
    content = [{"type": "text", "text": f"{prompt} --ratio {ratio} --duration {duration}"}]
    for row in refs:
        image_path = Path(row["grid_path"])
        mime = mimetypes.guess_type(image_path.name)[0] or "image/png"
        data_url = f"data:{mime};base64,{base64.b64encode(image_path.read_bytes()).decode('ascii')}"
        content.append({"type": "image_url", "image_url": {"url": data_url}, "role": "reference_image"})

    payload = {"model": model, "content": content}
    summary = {
        "submit_url": submit_url,
        "model": model,
        "image_order": [
            {"order": row["order"], "title": row["title"], "grid_path": row["grid_path"]}
            for row in refs
        ],
        "ratio": ratio,
        "duration": duration,
    }
    (output / "api-request-summary.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    headers = {"content-type": "application/json", "authorization": f"Bearer {secret}"}
    try:
        submitted = request_json(submit_url, "POST", headers, payload)
    except urllib.error.HTTPError as error:
        body = error.read().decode("utf-8", errors="replace")
        result = {"ok": False, "stage": "submit", "http_status": error.code, "body": body}
        (output / "api-result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 2

    task_id = submitted.get("id")
    if not task_id:
        result = {"ok": False, "stage": "submit", "response": submitted}
        (output / "api-result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 2

    print(f"[experiment] submitted task={task_id}")
    poll_url = f"{submit_url}/{task_id}"
    final = None
    for _ in range(120):
        time.sleep(5)
        try:
            current = request_json(poll_url, "GET", headers)
        except urllib.error.HTTPError as error:
            final = {"ok": False, "stage": "poll", "http_status": error.code, "body": error.read().decode("utf-8", errors="replace")}
            break
        status = str(current.get("status", "")).lower()
        print(f"[experiment] status={status} progress={current.get('progress')}")
        if status == "succeeded":
            final = {"ok": True, "stage": "succeeded", "task_id": task_id, "response": current}
            break
        if status in {"failed", "cancelled"}:
            final = {"ok": False, "stage": status, "task_id": task_id, "response": current}
            break

    if final and final.get("ok") and final["response"].get("content", {}).get("video_url"):
        video_url = final["response"]["content"]["video_url"]
        with urllib.request.urlopen(video_url, timeout=180) as response:
            (output / "result.mp4").write_bytes(response.read())
        final["saved_video"] = str(output / "result.mp4")
    elif final is None:
        final = {"ok": False, "stage": "timeout", "task_id": task_id}

    (output / "api-result.json").write_text(json.dumps(final, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(final, ensure_ascii=False, indent=2))
    return 0 if final.get("ok") else 2

def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--shot-id", default=DEFAULT_SHOT_ID)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    parser.add_argument("--opacity", type=int, default=34, help="0-255，默认 34（约百分之 13）")
    parser.add_argument("--line-scale", type=float, default=0.0022, help="线宽相对短边比例")
    parser.add_argument("--divisions", type=int, default=3, help="每边分几段；5 表示 5×5 密集内网格")
    parser.add_argument("--face-only", action="store_true", help="只在检测到的人脸框内部绘制网格")
    parser.add_argument("--face-score", type=float, default=0.4, help="人脸检测置信度阈值")
    parser.add_argument("--min-face", type=int, default=40, help="最小人脸边长（像素）")
    parser.add_argument("--face-max-yaw", type=float, default=0.2, help="最大正面偏航值；超过视为侧脸，不打遮挡")
    parser.add_argument("--face-pad", type=float, default=-0.03, help="人脸框扩展比例；负数表示向内收缩")
    parser.add_argument("--strong-index", type=int, action="append", default=[], help="需要单独加强的第 N 张图，可重复")
    parser.add_argument("--strong-divisions", type=int, default=6, help="加强图的网格分段")
    parser.add_argument("--strong-opacity", type=int, default=96, help="加强图的白色不透明度")
    parser.add_argument("--strong-line-scale", type=float, default=0.012, help="加强图的线宽比例")
    parser.add_argument("--submit", action="store_true", help="直接提交火山方舟做一次性实验")
    parser.add_argument("--ratio", default="3:4")
    parser.add_argument("--duration", type=int, default=12)
    parser.add_argument("--model", help="显式指定视频模型，绕过当前默认组合配置")
    args = parser.parse_args()

    refs, prompt = load_reference_plan(args.shot_id)
    output = args.output.resolve()
    upload_dir = output / "upload-ready"
    original_dir = output / "originals"
    upload_dir.mkdir(parents=True, exist_ok=True)
    original_dir.mkdir(parents=True, exist_ok=True)

    manifest_rows: list[dict] = []
    for row in refs:
        src = Path(row["path"])
        if not src.exists():
            raise FileNotFoundError(src)
        number = int(row["order"])
        stem = f"{number:02d}-{row['role']}-{row['title']}".replace("/", "-").replace("\\", "-")
        original_path = original_dir / f"{stem}.png"
        grid_path = upload_dir / f"{stem}-GRID.png"
        image = Image.open(src).convert("RGB")
        image.save(original_path, format="PNG", optimize=True)
        is_strong = number in args.strong_index
        applied_opacity = args.strong_opacity if is_strong else args.opacity
        applied_line_scale = args.strong_line_scale if is_strong else args.line_scale
        applied_divisions = args.strong_divisions if is_strong else args.divisions
        if args.face_only:
            face_boxes = add_face_grid_only(
                src, grid_path, applied_opacity, applied_line_scale, applied_divisions,
                args.face_score, args.min_face, args.face_max_yaw, args.face_pad,
            )
        else:
            add_inner_grid(src, grid_path, applied_opacity, applied_line_scale, applied_divisions)
            face_boxes = []
        manifest_rows.append({
            **row,
            "source_path": str(src),
            "original_path": str(original_path),
            "grid_path": str(grid_path),
            "applied_opacity": applied_opacity,
            "applied_line_scale": applied_line_scale,
            "applied_divisions": applied_divisions,
            "strong_profile": is_strong,
            "face_boxes": face_boxes,
        })

    manifest = {
        "shot_id": args.shot_id,
        "experiment": "inner-white-grid-no-outer-border",
        "face_only": args.face_only,
        "face_score": args.face_score,
        "min_face": args.min_face,
        "face_max_yaw": args.face_max_yaw,
        "face_pad": args.face_pad,
        "strong_indices": args.strong_index,
        "strong_profile": {
            "divisions": args.strong_divisions,
            "opacity": args.strong_opacity,
            "line_scale": args.strong_line_scale,
        },
        "divisions": args.divisions,
        "opacity": args.opacity,
        "line_scale": args.line_scale,
        "upload_order": manifest_rows,
    }
    (output / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    make_contact_sheet(manifest_rows, output / "before-after-contact-sheet.png")
    print(json.dumps({
        "ok": True,
        "output": str(output),
        "upload_ready": str(upload_dir),
        "image_count": len(manifest_rows),
        "contact_sheet": str(output / "before-after-contact-sheet.png"),
    }, ensure_ascii=False, indent=2))

    if args.submit:
        return submit_experiment(manifest_rows, prompt, output, args.ratio, args.duration, args.model)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
