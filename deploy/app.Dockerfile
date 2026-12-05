# 星火内核 - 带完整工具链的内核镜像
# 这个镜像只在本机用来跑项目的测试（deploy/verify-image.sh），不上线：线上只有页面容器（deploy/web.Dockerfile），
# 内核运行在执行机（Windows）上。留着它的原因：开发机没有 FFmpeg、PowerShell 这些工具，项目的测试在开发机上跑不全，
# 要在带齐工具的环境里跑，结果才能用来判断代码好坏。
# 多阶段：deps 按锁文件装全部依赖 → builder 生产构建前端（npm run build:web＝vite build）
# → runner 只留生产依赖＋源码（含测试）＋前端产物，并带上 FFmpeg 与 Python，以非 root 的 node 用户运行。
# 服务端 TypeScript 由 Node 直接执行（内置类型擦除，不需要编译），所以没有服务端构建阶段。
# 只在本机构建，不在服务器上构建。构建上下文＝仓库根，白名单见仓库根 .dockerignore。
# 环境要求（代码决定的，换基础镜像前先看）：Node ≥ 22.18；Debian 13 起（FFmpeg 7，原因见 runner 阶段的自检）。

# ---- deps：安装依赖（只有锁文件变动才重装）----
FROM node:22-trixie-slim AS deps
WORKDIR /app
# package.json 的 postinstall 会跑 scripts/patch-codex-windows-hide.mjs。它只在 Windows 上生效，
# 在这里是空操作，但 npm ci 照样会执行它：脚本不在这层就位，npm ci 就会因为找不到文件而失败。
# 后面 runner 阶段的 npm prune 不触发它，那边不用再拷
COPY scripts/patch-codex-windows-hide.mjs scripts/
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# ---- builder：生产构建前端 ----
FROM node:22-trixie-slim AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build:web

# ---- runner：生产依赖＋源码＋产物＋外部运行时 ----
# 基础镜像用 Debian 13（trixie），因为自带的 FFmpeg 是 7.x：代码渲染成片用到 FFmpeg 7.0 起才支持的参数，
# Debian 12 的 FFmpeg 5.1 不认（表现是启动、页面、健康检查全都正常，只有真正渲染成片才失败）。
# 换回旧基础镜像时，下面的「FFmpeg 自检」会让构建直接失败，不会带着问题上线。
# 国内网络到 deb.debian.org 不稳时，本机构建可带 --build-arg DEBIAN_MIRROR=http://mirrors.aliyun.com 换 apt 源；
# 默认值是官方源。
FROM node:22-trixie-slim AS runner
ARG DEBIAN_MIRROR=http://deb.debian.org
# 监听 0.0.0.0:5000（在镜像里直接启动内核时用的地址与端口；跑测试时用不到）
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=5000
WORKDIR /app
# FFmpeg：总装渲染、字幕烧录、视频质检。
# 字幕默认字体与古装角色标签用的字体都是 Windows 字体，容器里没有；字幕由 libass 按 fontconfig 解析字体名，
# 所以用 fontconfig 别名换成开源字体：Microsoft YaHei（字幕默认）→ Noto Sans CJK SC，
# SimSun（宋体）→ Noto Serif CJK SC，KaiTi（楷体）→ AR PL UKai CN。
# DejaVu 是质检缩略图上时间标签用的字体（代码里按绝对路径引用）；前情回顾、下集预告的包装模板
# 按绝对路径用思源宋体（Noto Serif CJK，fonts-noto-cjk 包里就有）。
# 最后几条 fc-match / test 是自检：字体映射没生效、字体文件不在，就让构建失败。
RUN sed -i "s#http://deb.debian.org#${DEBIAN_MIRROR}#g" /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends \
      ffmpeg fonts-dejavu-core fonts-noto-cjk fonts-arphic-ukai fontconfig python3 python3-venv \
    && rm -rf /var/lib/apt/lists/* \
    && printf '%s\n' \
      '<?xml version="1.0"?>' \
      '<!DOCTYPE fontconfig SYSTEM "fonts.dtd">' \
      '<fontconfig>' \
      '  <alias binding="same">' \
      '    <family>Microsoft YaHei</family>' \
      '    <prefer><family>Noto Sans CJK SC</family></prefer>' \
      '  </alias>' \
      '  <alias binding="same">' \
      '    <family>SimSun</family>' \
      '    <prefer><family>Noto Serif CJK SC</family></prefer>' \
      '  </alias>' \
      '  <alias binding="same">' \
      '    <family>KaiTi</family>' \
      '    <prefer><family>AR PL UKai CN</family></prefer>' \
      '  </alias>' \
      '</fontconfig>' > /etc/fonts/conf.d/60-starforge-cjk-aliases.conf \
    && fc-cache -f \
    && fc-match -f '%{family}\n' 'Microsoft YaHei' | grep -q '^Noto Sans CJK SC' \
    && fc-match -f '%{family}\n' 'SimSun' | grep -q '^Noto Serif CJK SC' \
    && fc-match -f '%{family}\n' 'KaiTi' | grep -q '^AR PL UKai CN' \
    && test -f /usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc \
    && test -f /usr/share/fonts/opentype/noto/NotoSerifCJK-Regular.ttc \
    && test -f /usr/share/fonts/truetype/dejavu/DejaVuSans.ttf
# FFmpeg 自检，道理同字体自检：下面每一项都是代码点名用到的能力，缺任何一项就让构建失败——
# 否则启动、页面、健康检查全都正常，只有真正渲染成片、出质检缩略图时才报错。
# ① 实际编码一段视频。-enc_time_base filter 是 FFmpeg 7.0 起才支持的参数，成片渲染和画质检测都在用。
# ② 编码器与滤镜逐项确认存在：libx264 / libx265（成片与片头片尾）、aac / flac / alac / pcm_s16le（音轨）、
#    libwebp（参考图）、ass（字幕烧录）、drawtext（质检缩略图与回顾包装上的文字）。
# ③ drawtext 用代码里按绝对路径引用的字体实际渲染一帧；ass 实际烧一行中文字幕。
RUN ffmpeg -hide_banner -loglevel error -y -f lavfi -i testsrc=size=64x64:rate=5 -t 1 \
      -c:v libx264 -pix_fmt yuv420p -enc_time_base:v filter -fps_mode vfr /tmp/selfcheck.mp4 \
    && ffprobe -v error -select_streams v:0 -show_entries stream=codec_name -of csv=p=0 /tmp/selfcheck.mp4 | grep -qx h264 \
    && for item in encoder=libx264 encoder=libx265 encoder=aac encoder=flac encoder=alac encoder=pcm_s16le encoder=libwebp filter=ass filter=drawtext; do \
         ffmpeg -hide_banner -h "$item" 2>/dev/null | grep -q . || { echo "FFmpeg 缺少 $item，代码运行时会失败" >&2; exit 1; }; \
       done \
    && ffmpeg -hide_banner -loglevel error -y -f lavfi -i color=c=black:size=320x120:rate=5 -t 0.4 \
      -vf "drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf:text='selfcheck 123ms':fontcolor=white:fontsize=24:x=12:y=12" \
      -c:v libx264 -pix_fmt yuv420p /tmp/selfcheck-drawtext.mp4 \
    && printf '%s\n' \
      '[Script Info]' 'ScriptType: v4.00+' 'PlayResX: 320' 'PlayResY: 120' '' \
      '[V4+ Styles]' \
      'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding' \
      'Style: Default,Microsoft YaHei,24,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1' '' \
      '[Events]' \
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text' \
      'Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,自检' > /tmp/selfcheck.ass \
    && ffmpeg -hide_banner -loglevel error -y -f lavfi -i color=c=black:size=320x120:rate=5 -t 0.4 \
      -vf "ass=/tmp/selfcheck.ass" -c:v libx264 -pix_fmt yuv420p /tmp/selfcheck-ass.mp4 \
    && rm -f /tmp/selfcheck.mp4 /tmp/selfcheck-drawtext.mp4 /tmp/selfcheck.ass /tmp/selfcheck-ass.mp4
# Python：参考图预处理、人脸井字、隐私遮罩。系统 Python 不让直接装包，装进虚拟环境并放到 PATH 最前，
# 代码里默认的 python3 就指向它。
# 两份依赖清单只写了版本下限（没有锁文件），这里用约束把版本钉死成在服务器（ARM64）上验证过的这一套，
# 每次构建出来的镜像才是同一套依赖。
# 字幕「按声音校准」用的 faster-whisper 等不在这里：它还要另配本地语音模型（KERNEL_SPEECH_MODEL_PATH），
# 没配模型时这项功能直接提示不可用，不影响字幕烧录本身。
COPY requirements-face-grid.txt requirements-reference-upload.txt ./
RUN python3 -m venv /opt/venv \
    && printf '%s\n' 'opencv-python-headless==5.1.0.95' 'numpy==2.4.6' 'Pillow==13.0.0' > /tmp/python-constraints.txt \
    && /opt/venv/bin/pip install --no-cache-dir -c /tmp/python-constraints.txt \
      -r requirements-face-grid.txt -r requirements-reference-upload.txt \
    && /opt/venv/bin/python -c "import cv2, numpy, PIL; print('cv2', cv2.__version__, 'numpy', numpy.__version__, 'Pillow', PIL.__version__)"
ENV PATH="/opt/venv/bin:${PATH}"

COPY package.json package-lock.json ./
COPY --from=deps /app/node_modules ./node_modules
RUN npm prune --omit=dev --no-audit --no-fund
COPY --from=builder --chown=node:node /app/src ./src
COPY --from=builder --chown=node:node /app/scripts ./scripts
# tools 不是工具箱：src 运行时直接 import tools/jimeng/scripts 下的模块，缺了应用起不来
COPY --from=builder --chown=node:node /app/tools ./tools
# web 源码运行时用不到（服务端只读 dist/web），带进来是给测试用的：发布前的镜像内测试（deploy/verify-image.sh）
# 要跑 web 下的测试，服务端的测试也会 import web/src 里的共享模块、拿 web/public 下的图当样图。
COPY --from=builder --chown=node:node /app/web ./web
COPY --from=builder --chown=node:node /app/dist ./dist
# 数据目录（路径最初来自 Replit 上的目录，沿用至今）：数据库里保存的媒体路径都是这个前缀。
# 这两个目录要挂命名卷；先把属主设成 node，新卷初始化时会继承这个属主。
# Codex 默认的 bubblewrap 沙箱要创建用户命名空间，默认安全设置的容器里起不来；改用它自带的 Landlock 沙箱
# （同样只读、禁网），容器因此不需要任何额外权限。镜像里带着这份配置。
RUN mkdir -p /home/runner/starforge-data /home/node/.codex \
    && chown node:node /home/runner/starforge-data /home/node/.codex \
    && printf '%s\n' '[features]' 'use_legacy_landlock = true' > /home/node/.codex/config.toml \
    && chown node:node /home/node/.codex/config.toml
USER node
EXPOSE 5000
CMD ["node", "scripts/start-production.mjs"]
