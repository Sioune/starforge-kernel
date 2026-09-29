import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RecapTemplate } from "../shared/recap-template.ts";

function fontFor(template: RecapTemplate): string {
  const ancient = template.id === "ancient";
  const configured = process.env[ancient ? "KERNEL_RECAP_FONT_ANCIENT" : "KERNEL_RECAP_FONT_SCIFI"];
  const windows = join(process.env.WINDIR ?? "C:/Windows", "Fonts");
  const candidates = [configured, join(windows, ancient ? "simkai.ttf" : "simsun.ttc"), join(windows, "simhei.ttf"),
    "/usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc"];
  const font = candidates.find(path => path && existsSync(path));
  if (!font || /['\r\n]/u.test(font)) throw new Error("包装模板缺少中文字体，请配置 KERNEL_RECAP_FONT_SCIFI / KERNEL_RECAP_FONT_ANCIENT");
  return font.replaceAll("\\", "/").replaceAll(":", "\\:");
}

/** 本地确定性包装：不调用 AI，不增造场景、道具或剧情画面。 */
export function recapPackagingFilters(template: RecapTemplate, kind: "recap" | "preview", canvas: { width: number; height: number; fps: number }) {
  if (template.id === "original") return null;
  const { width: w, height: h, fps } = canvas;
  const scale = Math.min(w, h) / 1080;
  const px = (n: number) => Math.max(1, Math.round(n * scale));
  const x = px(52), y = px(64), bw = px(322), bh = px(84), edge = px(2);
  const ancient = template.id === "ancient";
  const font = fontFor(template);
  const ink = ancient ? "0x121713" : "0x08121e";
  const gold = ancient ? "0xd7b77b" : "0xcbdde9";
  const line = ancient ? "0x9b8051" : "0x9ec8df";
  const text = kind === "recap" ? "前情回顾" : "下集预告";
  const title = kind === "recap" ? "本集正片" : "下集预告";
  const draw = (value: string, size: number, xpos: string, ypos: string, extra = "") =>
    `drawtext=fontfile='${font}':text='${value}':fontcolor=${gold}:fontsize=${px(size)}:x=${xpos}:y=${ypos}:shadowcolor=black@0.7:shadowx=${px(2)}:shadowy=${px(2)}${extra}`;
  const badge = [
    `drawbox=x=${x}:y=${y}:w=${bw}:h=${bh}:color=${ink}@0.78:t=fill`,
    `drawbox=x=${x}:y=${y}:w=${bw}:h=${edge}:color=${line}@0.7:t=fill`,
    `drawbox=x=${x}:y=${y + bh - edge}:w=${bw}:h=${edge}:color=${line}@0.55:t=fill`,
    ancient
      ? `drawbox=x=${x + bw - px(40)}:y=${y + px(28)}:w=${px(23)}:h=${px(23)}:color=0x983e30@0.9:t=fill`
      : `drawbox=x=${x}:y=${y}:w=${edge}:h=${bh}:color=${line}@0.9:t=fill`,
    draw(text, 48, String(x + px(23)), String(y + px(15))),
  ].join(",");
  const seconds = template.transitionMs / 1000;
  // 小尺寸程序纹理再放大；古风纵向绢纹 / 帘幕、科幻短促光扫。没有故事性背景。
  const sw = 216, sh = Math.max(2, Math.round(sw * h / w / 2) * 2);
  const texture = ancient
    ? "3*sin(X/2.4)*sin(Y/34)+2*sin(X/22+Y/31)+5*exp(-pow((X/W-0.5)/0.4,2))"
    : "2*sin(X/41+Y/53)+12*exp(-pow((Y/H-0.48)/0.2,2))";
  const light = ancient
    ? `9*exp(-pow((abs(X/W-0.5)-(0.5-abs(T/${seconds}-0.5)))/0.05,2))`
    : `24*exp(-pow((Y/H-(T/${seconds}*1.4-0.2))/0.035,2))`;
  const color = ancient ? [12, 17, 15] : [5, 12, 22];
  const bg = `nullsrc=s=${sw}x${sh}:r=${fps}:d=${seconds},geq=r='${color[0]}+${texture}+${light}':g='${color[1]}+${texture}+${light}':b='${color[2]}+${texture}+${light}',scale=${w}:${h},setsar=1,format=yuv420p`;
  const card = [
    `drawbox=x=${Math.round(w * 0.16)}:y=${Math.round(h * 0.58)}:w=${Math.round(w * 0.68)}:h=${edge}:color=${line}@0.5:t=fill`,
    draw(title, 132, "(w-tw)/2", "(h-th)/2", ":alpha='min(1,min(t/0.16,({D}-t)/0.16))'".replace("{D}", String(seconds))),
    ancient ? `drawbox=x=${Math.round(w * 0.76)}:y=${Math.round(h * 0.54)}:w=${px(22)}:h=${px(22)}:color=0x983e30@0.75:t=fill` : "null",
    `fade=t=in:st=0:d=0.12,fade=t=out:st=${seconds - 0.12}:d=0.12`,
    `setpts=PTS-STARTPTS`,
  ].join(",");
  return { badge, background: bg, card, seconds };
}
