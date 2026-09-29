import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RecapTemplate } from "../shared/recap-template.ts";

function fontFor(template: RecapTemplate): string {
  const ancient = template.id === "ancient";
  const configured = process.env[ancient ? "KERNEL_RECAP_FONT_ANCIENT" : "KERNEL_RECAP_FONT_SCIFI"];
  const windows = join(process.env.WINDIR ?? "C:/Windows", "Fonts");
  const candidates = [configured, ...(!ancient
    ? ["Source Han Serif SC Heavy (TrueType).ttf", "msyhbd.ttc", "simhei.ttf"]
    : ["STXINGKA.TTF", "STKAITI.TTF", "simkai.ttf"]).map(name => join(windows, name)),
    "/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc",
    "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc"];
  const font = candidates.find(path => path && existsSync(path));
  if (!font || /['\r\n]/u.test(font)) throw new Error("包装模板缺少中文字体，请配置 KERNEL_RECAP_FONT_SCIFI / KERNEL_RECAP_FONT_ANCIENT");
  return font.replaceAll("\\", "/").replaceAll(":", "\\:");
}

/** 本地确定性包装；随代码发行的无字底纹不是剧情素材，不调用模型或混入其他剧画面。 */
export function recapPackagingFilters(template: RecapTemplate, kind: "recap" | "preview", canvas: { width: number; height: number; fps: number }) {
  if (template.id === "original") return null;
  const { width: w, height: h, fps } = canvas;
  const scale = Math.min(w, h) / 1080;
  const px = (n: number) => Math.max(1, Math.round(n * scale));
  const ancient = template.id === "ancient";
  const font = fontFor(template);
  const seconds = template.transitionMs / 1000;
  const backgroundPath = fileURLToPath(new URL(`./template-assets/${ancient ? "ancient-ink" : "scifi-atmosphere"}-v2.png`, import.meta.url));
  if (!existsSync(backgroundPath)) throw new Error(`包装底纹缺失，请检查发布包：${backgroundPath}`);
  const text = kind === "recap" ? "前情回顾" : "下集预告";
  const title = kind === "recap" ? "本集正片" : "下集预告";
  const draw = (value: string, size: number, xpos: string, ypos: string, color: string, extra = "") =>
    `drawtext=fontfile='${font}':text='${value}':fontcolor=${color}:fontsize=${px(size)}:x='${xpos}':y='${ypos}'${extra}`;
  const x = px(48), y = px(56), bw = px(292), bh = px(82), edge = px(2);
  const badge = [
    `drawbox=x=${x}:y=${y}:w=${bw}:h=${bh}:color=${ancient ? "0x071410" : "0x06101f"}@0.66:t=fill`,
    ...(ancient ? [
      // 小朱印和行书；不用贯穿横线 / 商务标题栏。
      `drawbox=x=${x + bw - px(34)}:y=${y + px(30)}:w=${px(22)}:h=${px(22)}:color=0x9c3d32@0.88:t=fill`,
      `drawbox=x=${x + bw - px(31)}:y=${y + px(33)}:w=${px(16)}:h=${px(16)}:color=0xd6a879@0.55:t=${edge}`,
    ] : [
      `drawbox=x=${x}:y=${y}:w=${px(22)}:h=${edge}:color=0xbce9fa@0.8:t=fill`,
      `drawbox=x=${x}:y=${y}:w=${edge}:h=${px(18)}:color=0xbce9fa@0.8:t=fill`,
      `drawbox=x=${x + bw - px(22)}:y=${y + bh - edge}:w=${px(22)}:h=${edge}:color=0xbce9fa@0.6:t=fill`,
    ]),
    draw(text, 48, String(x + px(16)), String(y + px(18)), ancient ? "0xe6c991" : "0xe5f2fa",
      `:shadowcolor=black@0.8:shadowx=${px(2)}:shadowy=${px(3)}`),
  ].join(",");

  // 在高分辨率底纹上做小幅推近：保留质感，避免把源集画面强模糊成灰黑背景。
  // zoompan 按输出帧计算，兼容源图尺寸、横竖画布和不同帧率。
  const frames = Math.max(1, Math.round(seconds * fps));
  const background = `scale=${w * 2}:${h * 2}:force_original_aspect_ratio=increase,crop=${w * 2}:${h * 2},` +
    `zoompan=z='1.015+0.025*on/${frames}':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=1:s=${w}x${h}:fps=${fps},` +
    `trim=duration=${seconds},setsar=1,format=yuv420p,setpts=PTS-STARTPTS`;
  const alpha = `min(1,min(t/0.14,(${seconds}-t)/0.13))`;
  const size = ancient ? 202 : 174;
  const titleX = "(w-tw)/2";
  const titleY = ancient ? "(h-th)/2-4" : "(h-th)/2";
  const card = [
    // 冷光边缘 / 古风墨金字的层次是真实视频图层，不是示意图里烘焙的错字。
    draw(title, size, titleX, titleY, ancient ? "0x967042" : "0x5798c0",
      `:borderw=${px(ancient ? 2 : 5)}:bordercolor=${ancient ? "0x07110d@0.8" : "0x7bc5ec@0.16"}:alpha='${alpha}'`),
    draw(title, size, titleX, titleY, ancient ? "0xe1be78" : "0xdce8f1",
      `:shadowcolor=${ancient ? "0x03100b@0.9" : "0x040b18@0.9"}:shadowx=${px(2)}:shadowy=${px(5)}:alpha='${alpha}'`),
    ...(ancient ? [
      `drawbox=x=${Math.round(w * 0.88)}:y=${Math.round(h * 0.54)}:w=${px(25)}:h=${px(33)}:color=0x90352a@0.9:t=fill`,
      `drawbox=x=${Math.round(w * 0.88) + px(4)}:y=${Math.round(h * 0.54) + px(4)}:w=${px(17)}:h=${px(25)}:color=0xe2be7a@0.55:t=${edge}`,
    ] : [
      // 短促光学闪耀，不再在标题下画直线。
      `drawtext=fontfile='${font}':text='${title}':fontcolor=white:fontsize=${px(size)}:x='${titleX}':y='${titleY}':alpha='0.42*exp(-pow((t-0.3)/0.09,2))*(${alpha})'`,
    ]),
    `fade=t=in:st=0:d=0.1,fade=t=out:st=${seconds - 0.13}:d=0.13,setpts=PTS-STARTPTS`,
  ].join(",");
  return { badge, backgroundPath, background, card, seconds };
}
