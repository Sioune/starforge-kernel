# 一键超分（自动完成「导出 → 超分 → 回传 → 总装」）

## 原来的两步

1. 页面「下载待超分正片」导出 480P 母版；
2. 手工打开超分软件，把母版超分到 720P，再回页面「上传 720P 超分正片并总装」。

## 现在的一步

页面「成片通道」里点 **「一键超分（导出 → 超分 → 回传 → 总装）」**，内核会：

1. 按当前剪辑、字幕和 BGM 配置导出待超分正片（与手动下载同一套导出）；
2. 用 `KERNEL_UPSCALE_COMMAND` 调起本机超分软件，`{input}` / `{output}` 会被替换成实际文件路径；
3. 命令成功后，产物按「上传 720P」同一套校验接收（短边 ≥720、偶数尺寸、含音轨）；
4. 续跑原流水线，或排队正式总装——与手工上传后的行为一致。

期间可以切换页面；进度和失败原因在按钮旁显示。

## 配置

在 `C:\Starforge\shared\production.env` 里加：

```bash
# 命令按 PowerShell 语法执行；{input} 是待超分母版，{output} 是超分产物
KERNEL_UPSCALE_COMMAND=...
# 可选：超时（毫秒），默认 2 小时
KERNEL_UPSCALE_TIMEOUT_MS=7200000
```

然后重启内核（发布脚本或保活进程重启）。

### 常见超分软件的写法

**Topaz Video AI**（自带 ffmpeg，模型/设备按安装版本调整）：

```bash
KERNEL_UPSCALE_COMMAND="C:\Program Files\Topaz Labs LLC\Topaz Video AI\ffmpeg.exe" -y -i "{input}" -vf "tvai_up=model=prob-4:scale=0:w=720:h=1280:device=0" -c:v libx264 -crf 16 -preset medium -c:a copy "{output}"
```

**Real-ESRGAN（ncnn-vulkan）**：它按图片处理，一般先用 ffmpeg 拆帧、逐帧超分再合回，可以直接在命令里串起来（PowerShell 里用 `;` 串联）：

```bash
KERNEL_UPSCALE_COMMAND=ffmpeg -y -i "{input}" -vf "fps=24,scale=720:-2" "{output}.mp4"; ffmpeg -y -i "{output}.mp4" -i "{input}" -map 0:v -map 1:a? -c:v libx264 -crf 18 -c:a copy "{output}"
```

**只想先验证链路**（不是真超分，用 ffmpeg 缩放）：

```bash
KERNEL_UPSCALE_COMMAND=ffmpeg -y -i "{input}" -vf "scale=720:-2" -c:v libx264 -crf 20 -preset veryfast -c:a copy "{output}"
```

## 校验与失败处理

- 输出必须能被 ffprobe 识别为视频，短边 ≥720、尺寸为偶数，否则这次运行记为失败，母版不会被动；
- 命令退出码非 0、没生成文件、超过超时时间，都会记为失败，原因写在运行记录里（`assembly_upscale_runs` 表）；
- 失败后可以重新点「一键超分」，不影响已有剪辑、字幕和已回传的文件；
- 含中文的素材路径可以正常使用（命令通过 PowerShell 以 Unicode 执行）。

## 运行记录

每次运行写入 `assembly_upscale_runs`（状态、命令、输入/输出路径、退出码、错误与日志尾部），
页面通过 `GET /api/assemblies/:id/upscale/auto` 读取。
