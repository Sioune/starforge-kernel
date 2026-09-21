# Starforge Kernel 纯血 Codex 交接文档

> 交接日期：2026-09-20  
> 仓库：`C:\Users\赵元章\Documents\ChatGPT\starforge-kernel`  
> 起始基线：`fbf3bb5 fix: restore codex assembly director routing`（2026-09-16 01:28:40 +0800）  
> 当前分支：`main`  
> 当前状态：基线之后的大量开发仍未提交，全部位于工作区。**不要执行 `git reset --hard`、`git clean` 或回滚现有改动。**

---

## 1. 交接摘要

从 `fbf3bb5` 之后，项目从“能跑通分镜、生图、生视频和总装”继续推进为一套更完整的本地漫剧生产内核，主要完成了：

1. 多漫剧项目隔离与项目级运行模式。
2. Codex 纯血 / DeepSeek 模式的统一通道路由。
3. 资产库、资产实体、依赖、审核、候选图、驳回和审计体系。
4. AI 拆镜、资产挂载、资产设定、关键帧提示词、视频提示词的完整自动化与人工接管流程。
5. 参考图规划与模型能力适配，包括人物优先级、机械拼版、模型参考图数量上限。
6. 关键帧 2×2 四宫格规范、视频提示词与四格区域绑定。
7. 图文/视频驳回后的提示词修复、独立吸收审计、资产缺口补齐和自动返工。
8. 即梦网页视频通道、Chrome CDP 本地接管线程、持久化任务队列。
9. 即梦通道禁用井字遮盖，外部视频 API 保留可选的人脸井字预处理。
10. 总装 EDL、AI 总装导演、字幕、变速、片段进度条预览和成片渲染。
11. 任务中心多通道并发、流水线阶段统一展示、暂停/取消/重试/跳过。
12. 多图床、自建图床、公网直链缓存、参考图上传优化与故障恢复。

当前代码已经通过：

```powershell
npm run typecheck
npm run build:web
npm run smoke
```

但大量功能属于实跑迭代后的未提交状态。接手后的第一优先级是**建立 Git 检查点，再继续开发**。

---

## 2. 当前工作区状态

基线与工作区关系：

- `HEAD = fbf3bb5`
- 最新实现全部是工作区改动，部分文件是新增未跟踪目录。
- `git diff --stat` 当前约为：`37 files changed, 5230 insertions(+), 687 deletions(-)`，不含未跟踪文件。
- 未跟踪但必需的目录和文件包括：
  - `src/cognition/`
  - `src/projects/`
  - `src/shared/`
  - `src/workflow/`
  - `src/shots/rejection-remediation.ts`
  - `src/shots/video-identity-qc.ts`
  - `scripts/pilot-character-cognition.ts`
- 这些不是临时文件，必须随当前工作一起提交。

建议接手后立即处理：

```powershell
git status
git diff --check
git diff --stat
```

确认无误后创建检查点提交，例如：

```powershell
git add -A
git commit -m "checkpoint: starforge kernel development after fbf3bb5"
```

在检查点完成前，不要基于单个文件做破坏性合并。

---

## 3. 运行环境与常用命令

### 本地服务

- API：`http://127.0.0.1:8787`
- 前端开发服务：通常为 `http://127.0.0.1:4173`，也支持 `5173`
- 数据目录：`data/`
- SQLite：`data/kernel.sqlite`
- 项目媒体：
  - `data/projects/<dramaId>/assets/`
  - `data/assets/` 仍存在历史资产
- API 首选启动：
  ```powershell
  npm run dev
  ```
- 前后端同时启动：
  ```powershell
  npm run dev:all
  ```
- 前端单独启动：
  ```powershell
  npm run web -- --port 4173 --host 127.0.0.1
  ```

### 验证命令

```powershell
npm run typecheck
npm run build:web
npm run smoke
```

`npm run smoke` 默认使用本地占位图片/视频，不调用真实付费生图或生视频。

### 关键环境变量

见 `.env.example`。重点包括：

- 各通道并发数：`KERNEL_*_CONCURRENCY`
- 即梦自动接管：
  - `KERNEL_JIMENG_AUTO_TAKEOVER`
  - `KERNEL_JIMENG_AUTOMATION_PROJECT`
  - `KERNEL_JIMENG_TAKEOVER_MODEL`
  - `KERNEL_JIMENG_CDP_PORT`
  - `KERNEL_JIMENG_POWERSHELL`

---

## 4. 当前生产数据状态

主漫剧：

- `dra_imQCjr4o`
- 标题：《流放垃圾星，我把废品炼成了星舰》
- 当前运行模式：`deepseek`
- 当前所有模式通道均无 Codex 残留

重点案例：

### E22 SH005《请你继续看》

- Shot：`sht_xor-0fGh`
- 最新驳回修复周期：`rem_FcRpugab`
- 状态：`ready`
- 已自动修复旧逻辑误判：
  - `covered: true`
  - `missing: 0`
  - `assetCooperation.skipped: 0`
- 提示词任务：`job_kwwHePzU`
- 结论：无需重新付费生成，刷新页面后应自动加载已通过审计的四格提示词。

### E22 SH006《酸尘潮令》

- Shot：`sht_8kvjY_b6`
- 即梦任务：`job_PkbRbFK3`
- 即梦任务状态：`completed`
- 产出视频：`ast_CWzfsD6V`
- 分辨率：`834×1112`
- 时长：`12.096 秒`
- 注意：这次生成使用的是**修改前**的旧策略：
  - 当时参考图仍被限制为 2 张
  - 当时即梦通道仍可能执行过井字预处理
- 因此该结果只用于证明即梦接管链路可用，不能作为最终新策略效果验收。
- 当前 E22 SH006 最新参考规划：
  - 逻辑参考图：10 张
  - 物理参考图：10 张
  - 模型上限：9 张
  - 策略：`individual`
  - 主要角色、剧情配角的面部与全身参考全部保留
  - 辅助人物才允许省略
- 下一步应重新生成一版以验证 9 张以内打包、无井字和人物一致性。

---

## 5. 自 `fbf3bb5` 以来的核心开发内容

### 5.1 运行模式：Codex 纯血 / DeepSeek 模式

新增共享契约：

- `src/shared/automation-mode.ts`
- `src/workflow/automation-mode.ts`

规则：

- `codex`：
  - 文本内部工作流只允许 `codex-agent`
  - 图像内部工作流只允许 `codex-image-agent`
- `deepseek`：
  - 文本走 DeepSeek 等外部文本 API
  - 图像走 `image-image2` 等外部图像 API
  - 不允许偷偷回退到 Codex
- 运行模式是项目级配置，保存在 `dramas.engine_preferences_json`。

模式默认覆盖的通道：

- 资产设定
- 资产候选生图
- 资产分析挂载
- 剧集拆分镜
- 关键帧提示词
- 关键帧总图生图
- 视频提示词
- 自动化流水线文本
- 自动化流水线图像
- 总装导演

后端保护：

- Codex 专用接口在 DeepSeek 模式下返回 `409 AUTOMATION_MODE_CODEX_DISABLED`
- 通用接口收到不匹配 profile 时会改回当前模式默认组合
- Codex 后台任务在启动前会再次检查项目模式
- 旧流水线恢复时按当前项目模式重建后续通道配置

DeepSeek 模式特别行为：

- 需要真实图像视觉证据的图片审核会明确跳过，不会回退 Codex
- 视频身份 QC、Codex 视觉总装导演在 DeepSeek 模式下不可用
- 文本审核继续使用 DeepSeek

重要文件：

- `src/shared/automation-mode.ts`
- `src/workflow/automation-mode.ts`
- `src/api.ts`
- `src/engine/runner.ts`
- `src/pipeline/episode-pipeline.ts`
- `web/src/App.tsx`
- `web/src/AssemblyView.tsx`

---

### 5.2 即梦网页视频通道与自动接管

即梦网页是独立视频通道，不属于 Codex 或 DeepSeek 模式。

核心组成：

- 内核即梦队列：
  - `src/providers/adapters/jimeng-browser.ts`
  - `src/api.ts`
  - `src/engine/runner.ts`
- 上传桥扩展：
  - `tools/jimeng-upload-bridge/`
- 外部 Chrome CDP 接管项目：
  - `C:\Users\赵元章\Documents\codex\2026-09-14\jimeng-browser-automation`
  - `scripts/start-takeover.ps1`
  - `scripts/chrome-takeover.mjs`
- 内核自动启动接管线程：
  - `src/server.ts`
  - `pumpJimengTakeovers()`

接管流程：

1. 分镜提交即梦网页任务。
2. 内核创建 `awaiting_browser` 任务包。
3. `KERNEL_JIMENG_AUTO_TAKEOVER=1` 时，内核自动启动外部接管线程。
4. 接管线程启动/连接独立 Chrome：
   - CDP：`http://127.0.0.1:9222`
   - profile：外部项目下的 `chrome-profile`
5. Codex 接管线程运行 `chrome-takeover.mjs`：
   - 检查登录态
   - 选择视频生成
   - 选择 Seedance 模型
   - 上传参考图
   - 填写提示词
   - 自动确认积分
   - 提交生成
   - `watch` 结果
   - 下载原文件
   - 回调内核
6. 结果落为视频候选，并关联到分镜。

已验证：

- `job_PkbRbFK3` 已完成一次真实接管。
- 页面提交成功。
- 结果已回传内核。
- 接管模型为 `deepseek-v4-flash`，该模型只负责浏览器控制器，不代表项目运行模式。

注意：

- 外部 Chrome profile 必须至少人工登录一次即梦。
- 内核只拉起接管脚本，不直接操作页面。
- 接管脚本依赖 `pwsh.exe`、Playwright 和浏览器扩展。
- 启动进程隐藏窗口，Chrome 本身可见，便于必要时人工登录/处理。

---

### 5.3 即梦参考图规则

最终规则：

- `Seedance 2.5` 模型菜单标注“支持 50 个参考”，按 **50 张**处理。
- `Seedance 2.0 mini` 按当前平台反馈保持最多 **9 张参考图**。
- 未超过当前模型上限时保持物理参考图直传，不机械拼版。
- 超过上限时才执行人物、场景、道具的机械拼版与资产压缩。
- 即梦通道不做人脸井字预处理；井字预处理只保留给需要规避真人检测的外部视频 API。
- 即梦提示词中的映射统一写 `图片1 / 图片2 / …`，不再使用文件名或“附件N”。
- 接管上传前先按“视频模式 → 模型/参数 → 新建对话”顺序创建干净 composer；禁止复用旧对话。
- 原生 upload control 使用可信 Playwright 点击触发，点击前执行真实 hover、滚动和随机停顿；不要使用非可信 DOM `element.click()`。
- 人工实测和自动化实测均已确认一次选择 6–7 张可以正常上传，按 6–7 张一组连续提交，组间等待应用状态空闲。
- 即梦参考缩略图区域会虚拟化，DOM 可能只渲染 2 张；禁止用可见缩略图数量判断上传是否成功。
- 进度与最终审计以即梦内部 `videoGeneratorManager.omniReferenceManager.data.references` 为唯一事实来源。
- 参考顺序按内部 reference 名称核对，并保留上传文件 SHA-256；名称顺序不一致时回退逐张上传并重新审计。
- 上传进度逐张回写任务包。

主要角色规则：

- `character-main`：必须传面部 + 全身参考图。
- `character-supporting`：必须传面部 + 全身参考图。
- `character-one-off`：辅助人物，可在数量受限时省略。
- 群像/众人/现场成员等即使错误归为 supporting，也会根据实体名称识别为辅助人物。

参考图实现：

- 规划与优先级：`src/shots/reference-plan.ts`
- 机械拼版与模型上限：`src/shots/reference-packer.ts`
- 类型扩展：`src/providers/types.ts`
- 即梦适配器：`src/providers/adapters/jimeng-browser.ts`

### 5.3.1 同人物身份板合并规则（2026-09-20 更新）

用户确认的正确策略不是继续把同人物的面部和全身拆成多张物理参考，而是：

- 同一人物的 `identity-face`、`stage-outfit`、其他造型锚点优先合并成一张“人物身份板”。
- 主要角色和剧情配角都必须保留。
- 人物身份板内固定使用 `Cxx-FACE / Cxx-OUTFIT / Cxx-LOOK` 分区，禁止跨人物套用。
- 关键帧总图和必须保留的关键道具继续独立占位。
- 辅助人物只在仍超上限时压缩或省略。

E22 SH001 实测任务包：

```text
逻辑资产：10 项
物理参考图：6 张
```

结构如下：

```text
图片1：本镜关键帧总图
图片2：林见星身份板（FACE + OUTFIT）
图片3：沈雾白身份板（FACE + OUTFIT）
图片4：石砾身份板（FACE + OUTFIT）
图片5：螺丝身份板（FACE + OUTFIT）
图片6：关键道具“白色微型探针”
```

这说明 9 张上限下的正确效果是“人物合并后再上传”，而不是让同一角色继续占两张物理参考。

### 5.3.2 即梦上传状态与进度审计（2026-09-20 更新）

即梦参考缩略图 DOM 是虚拟化列表，不能作为上传成功或失败的事实来源：

- 页面可能只渲染 2 张缩略图；
- 但内部应用状态可能已经保存 6、7 张甚至更多；
- 以下位置才是唯一事实来源：

```text
videoGeneratorManager.omniReferenceManager.data.references
```

当前接管脚本通过 CDP 读取 React 闭包中的该状态，用于：

- `uploadedReferenceCount` 进度；
- 最终参考图数量；
- 内部 reference 顺序；
- 重复引用检测；
- 任务中心回写。

当前 9 张以内策略：

- 任务包物理参考图不超过 9 张时，优先一次性准备并提交本批次。
- 任务包超过 9 张时，才按 6–7 张分组追加。
- 上传前后都要清理旧 composer 状态，避免把上一次任务的草稿附件混入本次任务。
- 任一批次发布前都要核对内部 reference 名称顺序；顺序不符合时回退并重新审计。
- 禁止根据“当前可见缩略图只有 2 张”判断上传失败或重置上传。

当前交接版本使用可信 UI 点击、人类式 hover/停顿，并通过 `chooseReferenceFilesFiber` 把文件注入即梦的 React 上传回调；`scripts/native-select-files.ps1` 保留为 Windows 原生文件选择器的实验/备用路径。

### 5.3.3 上限变更操作要求

`Seedance 2.0 mini` 从 12 张调整为 9 张后，涉及两层缓存：

1. `src/shots/reference-packer.ts` 的模型级上限；
2. 供应商 profile 的 `config.maxReferences / features.maxReferences`。

修改后必须重启内核服务，不能只刷新前端页面。否则旧 Node 进程仍会把任务包按旧上限生成。

当前已验证：

- 数据层 profile：`configMax=9`、`featureMax=9`；
- E22 SH001 新包：`logicalCount=10`、`physicalCount=6`、`strategy=merged`；
- 未提交生成，无积分消耗。

---

### 5.4 关键帧四宫格与提示词体系

关键帧总图固定为：

- 一张图
- 2×2 四宫格
- 左上 First
- 右上 过渡1
- 左下 过渡2
- 右下 Last
- 每格与成片同比例

视频提示词要求：

- 每个时间段必须关联对应关键帧区域
- 不能只写时间不写区域
- 台词必须逐字完整
- 台词时间必须保持
- 视频时长以分镜规划为准
- 参考图顺序由统一 reference plan 决定

人工提示词规则：

- 分镜顶部提示词是“人工确认版”
- 保存后同步覆盖 `spec_json` 中的结构化字段
- 与旧结构化字段冲突时，人工确认版优先
- 旧 `videoPrompt` 不会被当成新输入语义
- `updateShot()` 已修复真正写入 `spec_json`

关键文件：

- `src/shots/prompt-writer.ts`
- `src/domain.ts`
- `src/api.ts`

---

### 5.5 驳回修复与独立审计

新增体系：

- 驳回必须填写理由
- 图片和视频驳回理由严格隔离
- 视频驳回会先取消旧关键帧优选
- 修复流程会重写关键帧提示词
- 独立审计检查驳回理由是否真正转成画面约束
- 未吸收时自动返工一次
- 资产缺口可自动创建占位及挂载引用

DeepSeek 兼容：

- 修复通道跟随当前运行模式
- DeepSeek 模式使用 `text-deepseek`
- 非 Codex 修复任务可通过提示词任务轮询接口
- `assetGaps` 是可选审计字段
- 历史“缺少 assetGaps”误判会自动修复为 `ready`

关键文件：

- `src/shots/rejection-remediation.ts`
- `src/api.ts`
- `src/providers/adapters/deepseek-chat.ts`
- `web/src/App.tsx`

---

### 5.6 资产库与资产一致性

已实现：

- 漫剧 → 人物/场景/道具/视觉母系统 → 分类 → 实体 → 条目
- 角色面部身份锚点 + 全身造型成对依赖
- 资产候选项、优选、批准、撤销批准、驳回
- 资产依赖链和跨剧禁止复用
- 资产候选生成前依赖检查
- 资产自动配合：驳回修复后发现并补建缺口资产
- 资产正式版切换后，分镜生成自动使用新版
- 资产引用缺失/未批准时 fail-closed
- 实体级统一管理

关键文件：

- `src/assets/asset-items.ts`
- `src/assets/shot-refs.ts`
- `src/domain.ts`
- `src/api.ts`
- `web/src/App.tsx`

---

### 5.7 剧集自动化流水线

已实现阶段：

- 拆分镜
- 挂载资产
- 准备资产
- 写关键帧提示词
- 生成关键帧
- 写视频提示词
- 生成视频
- 创建总装
- 技术修剪
- 总装导演
- 总装 QC
- 母版渲染
- 字幕底稿
- 字幕成片
- 终检

并发设计：

- 规划
- 资产
- 提示词
- 生图
- 视频
- 总装

每类通道有独立并发上限，支持多集并行。

运行模式处理：

- 启动流水线时固化 `automationMode`
- 文本/图像 profile 从模式默认组合推导
- 恢复旧流水线时按当前项目模式重建
- 不会中途混用 Codex 和 DeepSeek

关键文件：

- `src/pipeline/episode-pipeline.ts`
- `src/workflow/auto-review.ts`
- `src/server.ts`

---

### 5.8 总装、字幕和精修

已实现：

- 非破坏 EDL
- 片段同步、排序、入点/出点
- 硬切、交叉溶解
- QC
- 后台 FFmpeg 渲染
- AI 总装导演
- 字幕生成、编辑、保存、渲染
- 片段进度条点击跳帧
- 片段倍速
- 撤销上次剪辑
- 成片规范命名

关键文件：

- `src/assembly/assembly.ts`
- `src/assembly/advisor.ts`
- `src/assembly/subtitles.ts`
- `web/src/AssemblyView.tsx`

---

### 5.9 参考图外链与自建图床

已实现：

- 多图床 fallback
- 自建图床
- Cloudflare/wsrv CDN 代理
- 公网直链验证
- `assets.public_url` 持久缓存
- 过期保护
- 图床超时、重试、错误聚合
- 即梦上传桥

关键文件：

- `src/reference-host.ts`
- `src/assets/shot-refs.ts`
- `src/assets/asset-items.ts`
- `src/providers/adapters/shared.ts`

---

### 5.10 任务中心与并发状态

已实现：

- jobs、流水线、总装、字幕统一展示
- 通道占用仪表
- running / paused / attention
- 全局任务通知
- 并行通道
- 暂停、取消、重试、跳过
- 自动错误重试
- 任务关联分镜跳转

关键文件：

- `web/src/App.tsx`
- `src/pipeline/episode-pipeline.ts`

---

## 6. 不可破坏的系统原则

后续纯血 Codex 接手时必须保持以下规则：

1. **模式是项目级契约，不是单个下拉框。**
2. Codex 纯血模式中，文本/图像内部通道只走 Codex。
3. DeepSeek 模式中，文本/图像内部通道禁止 Codex 回退。
4. 即梦网页视频是独立通道，不属于任一模型模式。
5. 人工流程和自动化流程必须完全同构。
6. 自动模式只是由 AI 代替人工审核，不能产生另一套状态机。
7. 自动化停在中途后，人工必须能继续保存、批准、驳回和进入下一步。
8. 人工保存的分镜顶部提示词是最高优先级事实来源。
9. 驳回理由必须能追踪到新提示词，并有独立审计。
10. 主要角色和剧情配角的面部和全身参考必须保留。
11. 辅助人物可以在模型数量受限时省略并依赖四宫格。
12. 即梦网页通道不做人脸井字遮盖。
13. 关键帧总图固定一张、严格 2×2 四格。
14. 视频提示词必须和时间段、关键帧区域、参考附件顺序一致。
15. 总装使用非破坏 EDL，不直接改源视频。
16. 跨漫剧不能复用资产实体，不能串 Job。
17. 失败时优先 fail-closed，不静默丢资产、不静默换供应商。
18. 未经确认，不要触发付费生成。

---

## 7. 关键文件地图

### 运行模式

- `src/shared/automation-mode.ts`
- `src/workflow/automation-mode.ts`
- `src/api.ts`
- `src/engine/runner.ts`
- `src/pipeline/episode-pipeline.ts`

### 分镜与提示词

- `src/shots/prompt-writer.ts`
- `src/shots/reference-plan.ts`
- `src/shots/reference-packer.ts`
- `src/domain.ts`

### 驳回与 QC

- `src/shots/rejection-remediation.ts`
- `src/shots/video-identity-qc.ts`
- `src/workflow/auto-review.ts`

### 资产库

- `src/assets/asset-items.ts`
- `src/assets/shot-refs.ts`
- `src/cognition/character-cognition.ts`

### 即梦

- `src/providers/adapters/jimeng-browser.ts`
- `src/server.ts`
- `tools/jimeng-upload-bridge/`
- 外部接管项目：
  `C:\Users\赵元章\Documents\codex\2026-09-14\jimeng-browser-automation`

### 总装

- `src/assembly/assembly.ts`
- `src/assembly/advisor.ts`
- `src/assembly/subtitles.ts`
- `web/src/AssemblyView.tsx`

### 前端

- `web/src/App.tsx`
- `web/src/AssemblyView.tsx`
- `web/src/api.ts`
- `web/src/styles.css`

---

## 8. 最近关键问题与修复复盘

### E22 SH005 驳回修复“没反应”

根因：

- 旧周期由 Codex 创建
- DeepSeek 模式下新守卫阻止了 Codex
- 但没有补 DeepSeek 替代路径

修复：

- 驳回修复通道按当前运行模式选择
- DeepSeek 支持提示词生成、审计、资产缺口检查、返工
- 提示词审核轮询接口允许非 Codex remediation job
- `assetGaps` 缺失不再误判为失败
- 现有周期自动恢复为 `ready`

### E22 SH006 即梦通道“排队不动”

根因：

- 内核创建了 `awaiting_browser` 任务包
- 但没有进程自动启动 Chrome CDP 接管脚本

修复：

- 内核新增即梦接管 watchdog
- 自动启动外部 `start-takeover.ps1`
- 任务锁/冷却防止重复接管
- 当前任务已真实提交并成功回收结果

### E22 SH006 参考图被错误限制为 2 张

根因：

- 旧逻辑把 Seedance 2.0 mini 的参考图上限写死为 2。

修复：

- 按当前平台反馈改为最多 9 张。
- 旧供应商 profile 自动迁移到 9，修改后必须重启内核。
- 超过 9 张时按同人物身份板、关键帧、关键道具、其他补充板顺序压缩。
- 同一人物面部 + 全身优先合成一张身份板。
- 主要/配角保留，辅助人物才可省略。

### E22 SH001 旧任务取消与新任务包

- 旧任务 `job_NLmxCpxH`：旧规则下需要 10 张物理参考，上传停在 `7/10`，未提交、未扣积分；已取消。
- 新任务 `job_zChjD_ei`：按 9 张上限重算后为 6 张物理参考，状态为 `awaiting_browser`，检查点为 `task_created`，未提交、未扣积分。
- 后续交接和测试必须使用 `job_zChjD_ei`，不要恢复 `job_NLmxCpxH`。

### 即梦上传状态审计

旧问题：

- 只统计可见缩略图 DOM，误把 6–7 张上传视为只有 2 张。
- 页面虚拟化缩略图不等于应用状态丢失。

修复：

- 从 `omniReferenceManager.data.references` 读取真实数量和顺序。
- 进度和最终审计不再依赖可见缩略图。
- 提示词使用 `图片1 / 图片2 / …`，顺序审计与内部 reference 名称对齐。

### 即梦参考图错误打井字

修复：

- API 对即梦强制 `faceGridPreprocess=false`
- Runner 跳过即梦人脸井字
- 即梦适配器始终使用原图或轻量上传副本
- UI 显示“即梦原图直传”

---

## 9. 当前已知风险和待处理项

1. **工作区未提交**
   - 这是最大风险。
   - 接手后先提交检查点。

2. **外部接管项目不在当前仓库**
   - 路径依赖 `C:\Users\赵元章\Documents\codex\2026-09-14\jimeng-browser-automation`
   - 后续可考虑把接管脚本纳入当前仓库的 `tools/` 或做配置化子模块。

3. **Chrome profile 登录态**
   - 即梦自动化依赖独立 Chrome profile。
   - 登录过期时需要人工重新登录一次。

4. **新参考图策略尚未真实验收**
   - E22 SH006 当前成片使用旧 2 张策略。
   - 需要重新生成一次，验证 10 张直传、无井字、主要角色一致性。

5. **DeepSeek 模式的视觉环节被设计为跳过**
   - 图片自动审核、身份 QC、视觉总装导演需要视觉通道。
   - DeepSeek 模式不会隐藏回退 Codex。
   - 若质量要求提高，应新增独立视觉供应商，不恢复隐式 Codex fallback。

6. **旧 attention 流水线**
   - 恢复时会按当前模式重建配置。
   - 接手后可逐集检查是否需要取消/重启。

7. **未完全作业化的同步阶段**
   - 拆镜、挂载、提示词写作在部分路径仍为同步调用或内部阶段。
   - 任务中心通过 pipeline feed 展示阶段进度，不是全量 Job 化。

8. **总装导演在 DeepSeek 模式下禁用**
   - 需要视觉证据时不能仅靠文字假装通过。
   - 后续可接独立多模态供应商。

9. **模型能力硬编码需要继续收敛**
   - 参考图上限按模型名识别。
   - 新增模型时应优先补充 provider/model capability，不要散落 if。

---

## 10. 接手后建议的工作顺序

### 第一步：保护现场

```powershell
git status
git diff --check
git add -A
git commit -m "checkpoint: continue starforge kernel after codex handoff"
```

### 第二步：重跑基础验证

```powershell
npm run typecheck
npm run build:web
npm run smoke
```

### 第三步：验收新规则

重点做两个真实但受控的验证：

1. 新关键帧总图生成：
   - 选择 `image-image2`
   - 确认主要/配角参考全部传入
   - 辅助人物只在实际超过上限时省略

2. 新即梦视频生成：
   - `Seedance 2.0 mini`：确认 6–7 张人类式分组上传后最终达到 9/9 以内
   - `Seedance 2.5`：确认最多 50 张物理参考按顺序上传
   - 确认提示词使用 `图片1 / 图片2 / …`
   - 确认没有井字预处理
   - 确认接管线程进入 `filling → submitted → completed`
   - 可先执行无付费诊断：`node scripts/chrome-takeover.mjs upload-test --jobId <job> --limit 7`

不要先批量重生成，先跑一个分镜验证规则再扩展。

### 第四步：检查任务与流水线

- 查看任务中心通道占用。
- 检查 `attention` 流水线的错误原因。
- 确认没有 Codex 任务在 DeepSeek 项目下被创建。
- 检查即梦队列和锁目录：
  `data/jimeng-takeover/`

### 第五步：按用户优先级继续开发

当前用户最重视：

1. 主要角色形象稳定。
2. 关键帧和视频参考图策略准确。
3. 驳回理由真正回流到下一次生成。
4. 自动化和人工可无缝接管。
5. 即梦网页通道稳定可连续生产。
6. 不让模式配置混乱。

---

## 11. 给接手纯血 Codex 的首条指令建议

可以直接把下面这段作为新任务的启动指令：

> 请在 `C:\Users\赵元章\Documents\ChatGPT\starforge-kernel` 接续开发。先完整阅读 `docs/CODEX_HANDOFF_2026-09-20.md`、`README.md` 和当前 `git diff/status`，确认所有未提交改动都必须保留。不要 reset、clean 或覆盖工作区。先提交检查点，再运行 `npm run typecheck`、`npm run build:web`、`npm run smoke`。然后重点验收最新规则：Codex纯血/DeepSeek模式与即梦通道解耦；即梦 Seedance 2.0 mini 最多 9 张参考图且不超过时逐张直传；主要角色和剧情配角的面部与全身参考必须保留，辅助人物才允许合并或省略；即梦通道禁止人脸井字遮盖。现有 E22 SH006 成片是旧 2 张参考图策略，需在受控前提下重新生成一镜验证新策略。随后审计当前 attention 流水线、任务中心和即梦接管队列，优先修复影响连续生产的问题。

---

## 12. 交接结论

当前项目已经不只是“能生成单个镜头”，而是一套包含模式治理、资产治理、参考图治理、驳回审计、浏览器自动化、总装和字幕的本地漫剧生产内核。

下一任纯血 Codex 接手时最重要的是：

1. 保住现有未提交成果。
2. 不重新引入隐式 Codex fallback。
3. 不把即梦通道错误绑定到模型运行模式。
4. 不牺牲主要角色/配角的参考图。
5. 先单镜验证，再放开批量生产。