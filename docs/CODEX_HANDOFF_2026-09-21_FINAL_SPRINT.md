# Starforge Kernel 最终冲刺 Codex 交接文档

> 交接日期：2026-09-21  
> 接手任务名称：`starForge最终冲刺Codex版`  
> 仓库：`C:\Users\赵元章\Documents\ChatGPT\starforge-kernel`  
> 当前分支：`main`  
> 当前 HEAD：`fbf3bb5`  
> 前置交接：`docs/CODEX_HANDOFF_2026-09-20.md`

## 1. 接手时必须先知道的事实

1. 当前大量成果仍在未提交工作区，发行中心与四个平台发布脚本多数为新增未跟踪文件。
2. 不得执行 `git reset --hard`、`git clean`、`git checkout -- .`，也不要覆盖用户已有改动。
3. 接手时 5173、5229、8787 均未监听，服务处于停止状态；先启动再读取数据库任务状态。
4. 数据库与真实生产媒体位于 `data/`，不要删除、重建或用测试数据覆盖。
5. 先阅读本文件，再阅读 `docs/CODEX_HANDOFF_2026-09-20.md`、`README.md` 和当前 `git status/diff`。
6. 项目已经包含大量真实平台任务。任何带 `submitClickedAt` 的发行任务都必须先只读核对平台状态，禁止直接重发。

## 2. 推荐接手启动顺序

```powershell
Set-Location 'C:\Users\赵元章\Documents\ChatGPT\starforge-kernel'
git status --short
git diff --check
npm run typecheck
npm run build:web
npm run dev:all
```

常用地址：

- 前端开发页：通常为 `http://127.0.0.1:5173/`
- Kernel API：`http://127.0.0.1:8787/`
- 独立发行浏览器 CDP：
  - 快手：以 `src/server.ts` 当前配置为准
  - 小红书：以 `src/server.ts` 当前配置为准
  - 抖音：`http://127.0.0.1:9350`
  - Bilibili：`http://127.0.0.1:9360`

启动后第一批只读检查：

```powershell
Invoke-RestMethod 'http://127.0.0.1:8787/api/distribution/tasks'
Invoke-RestMethod 'http://127.0.0.1:8787/api/pipelines'
```

不要仅凭交接文档中的旧状态继续任务，必须以数据库和平台实时状态为准。

## 3. 2026-09-20 交接之后的主要新增成果

### 3.1 发行中心

新增完整发行中心：

- 前端：`web/src/DistributionCenter.tsx`
- API 类型：`web/src/api.ts`
- 后端：`src/distribution/distribution.ts`
- 路由：`src/api.ts`
- 调度与独立浏览器：`src/server.ts`

核心规则：

- 只能选择真实存在的内嵌字幕版成片。
- 标题默认使用剧名。
- 描述统一为 `S01 E14 藏在婴儿箱里的眼睛` 格式。
- 封面从 `data/assets/posters/` 按集号、集名和平台比例匹配。
- 每个平台使用独立 Chrome Profile、CDP 端口和串行队列。
- 所有任务有唯一编号、幂等保护、队列置顶/取消、重启恢复和平台回执。
- 已点击平台提交的任务禁止盲目重发，必须先只读核对。

平台页签和按钮已经修正：

- `准备到快手`
- `准备到小红书`
- `准备到抖音`
- `准备到哔哩哔哩`

切换平台时任务列表、统计和编辑器会按当前平台强制隔离，避免旧平台异步请求把按钮文案重新覆盖成“快手”。

### 3.2 快手发布通道

主要文件：

- `scripts/kuaishou-publisher.mjs`
- `scripts/run-kuaishou-task.ps1`
- `scripts/start-kuaishou-browser.ps1`
- `docs/DISTRIBUTION_CENTER_KUAISHOU.md`

已实现：

- 字幕成片上传。
- 3:4 正式封面上传与回读。
- 标题、描述、标签、合集、AI 声明、互动权限和定时发布。
- 自动点击最终发布，不停在“去确认发布”。
- 平台作品管理页只读核对。
- 封面被平台二次覆盖的问题已增加保存后复核。

### 3.3 小红书发布通道

主要文件：

- `scripts/xiaohongshu-publisher.mjs`
- `scripts/run-xiaohongshu-task.ps1`
- `scripts/start-xiaohongshu-browser.ps1`
- `docs/DISTRIBUTION_CENTER_XIAOHONGSHU.md`

已实现：

- 字幕成片上传。
- 正式封面上传。
- 标题、正文、话题、合集、公开范围、AI 合成内容声明。
- 自动勾选《原创声明须知》并点击“声明原创”。
- 日期时间控件和反向校验。
- 自动点击“发布/定时发布”，无需人工审核。
- 修复“设置封面”同名元素 strict mode 冲突。

### 3.4 抖音发布通道

主要文件：

- `scripts/douyin-publisher.mjs`
- `scripts/run-douyin-task.ps1`
- `scripts/start-douyin-browser.ps1`
- `docs/DISTRIBUTION_CENTER_DOUYIN.md`

已实现：

- 话题按 `#` 逐个输入并选择平台下拉候选，不是直接粘贴纯文字。
- 3:4 正式封面上传并通过图像相似度回读验证。
- 合集、AI 声明、可见范围、保存权限和定时发布。
- 独立 Profile 与 CDP `9350`。
- 大于 50MB 的视频通过精确视频 input + CDP 本地路径上传，避免 Playwright 远程传输限制。

最新入口修复（`douyin-cdp-v2`）：

- 不再强制访问上传 URL。
- 不再把“作品发布”错误当成两级菜单。
- 从当前创作者工作页点击左上角 `作品发布`，直接等待视频上传页。
- 精确区分视频文件 input 与封面图片 input。
- 自动关闭上一任务遗留的封面编辑弹窗。
- 遇到“还有上次未发布的视频”时选择“放弃”，避免串用旧稿件。
- 平台核对由高频刷新改为有限阶梯刷新，避免视频管理页持续闪动。

真实入口验证：

- E18 任务 `dst_inRgU0BG` 已从左上角“作品发布”进入上传页并上传正确的 E18 字幕成片。
- 入口不再跳入或循环刷新视频管理页。
- 后续在合集“第18集”选择阶段失败，这是入口之外的独立待办，见第 5 节。

### 3.5 Bilibili 发布通道

主要文件：

- `scripts/bilibili-publisher.mjs`
- `scripts/run-bilibili-task.ps1`
- `scripts/start-bilibili-browser.ps1`
- `docs/DISTRIBUTION_CENTER_BILIBILI.md`

已实现：

- 独立 Profile 与 CDP `9360`。
- 正确入口：左上角“投稿” → 浮动菜单“视频投稿”；部分页面直接进入视频投稿时，以真实视频 input 为成功依据。
- 新任务不会误复用上一个投稿编辑页；同一任务可从精确媒体文件名恢复。
- 自动关闭“本地浏览器存在 N 个未提交视频”提示并选择“不用了”。
- 4:3 + 16:9 双封面上传。
- 关闭“双比例同步改动”，分别上传两张正式封面。
- 双封面比例允许轻微尺寸误差。
- 分区通过真实 `.select-controller` 和 `.drop-list-v2-item` 操作，并回读当前值。
- “影视未来星企划”属于活动，不再作为普通标签；使用平台活动卡片并验证真实选中类。
- 创作声明“含AI生成内容”、简介、标签、粉丝动态、公开范围和投稿提交。

真实验证：

- E7 原任务：`dst_U45fVsZZ`
- 状态曾成功进入 `platform_reviewing`
- BV：`BV1nkhY6rELh`
- 地址：`https://www.bilibili.com/video/BV1nkhY6rELh/`
- 双封面、影视分区、影视未来星企划活动均有审计记录。

此前 E4 真实稿件：

- 已提交并进入平台审核。
- BV：`BV1BAhh68EaP`
- 地址：`https://www.bilibili.com/video/BV1BAhh68EaP/`

## 4. 发行中心不可破坏的规则

1. 平台任务按 `dramaId + platform + renderId` 隔离并保持幂等。
2. 不能把无字幕母版绑定到发行任务。
3. 已发布、平台待发布、平台审核中、已取消的历史任务不能被后台自动改写。
4. 封面必须匹配当前集；不能使用上一集、视频首帧或智能推荐封面冒充正式封面。
5. 快手、小红书、抖音使用 3:4 封面；Bilibili 使用 4:3 + 16:9 双封面。
6. 已记录 `submitClickedAt` 的任务只能只读核对，除非用户明确确认平台原作品已经删除并使用专门的重发恢复操作。
7. 不绕过验证码、账号风控、登录验证或身份验证。
8. 自动化只操作各自独立浏览器，不与即梦或其他平台共用工作页。
9. 新任务初始化必须识别并清理上一任务的安全草稿状态，不能串视频、串封面、串文案。
10. 页面控件必须使用实际 DOM 和回读审计，不能依赖固定坐标或仅检查按钮文字。

## 5. 当前最重要的未完成事项

### P0：先保护工作区

当前 `HEAD` 仍为 `fbf3bb5`，大量文件已修改或新增。先检查：

```powershell
git status --short
git diff --check
git diff --stat
```

在确认不包含不该提交的本地密钥、缓存和媒体后，应建立一次检查点提交。不要机械执行 `git add -A`，先检查 `.env`、数据库、媒体和日志是否被忽略。

### P0：核对抖音 E17 / E18

#### E17

- 任务：`dst_uvs9texp`
- 旧 `douyin-cdp-v1` 在最终点击发布时被封面弹窗遮挡。
- 任务已写入 `submitClickedAt`，但 Playwright 日志显示发布按钮点击被弹窗拦截，平台是否真正收稿不能仅凭本地状态判断。
- 接手后必须打开抖音作品管理页只读核对 E17；不要直接重发。

#### E18

- 任务：`dst_inRgU0BG`
- 新入口和视频上传已验证成功。
- 失败点：平台没有出现 `第18集` 合集选项。
- 可能原因：E17 尚未成功进入合集，平台合集只允许按顺序选择下一集。
- 需要设计合集降级策略：
  - 如果当前集序号暂不可选，明确停在可恢复状态；
  - 或在用户配置允许时先不加入合集，发布后再补；
  - 不允许静默选错集数。

### P0：发行任务状态的真实性

用户已经多次发现“平台实际失败但本地判定成功”。继续完善时必须坚持：

- 上传成功不等于发布成功。
- 点击发布不等于发布成功。
- URL 跳转不等于发布成功。
- 必须保存平台稿件编号、回执文字、作品管理页匹配结果和截图。
- 定时任务到点后只读核对，绝不再次点击发布。

### P1：平台自动化回归

每个平台各选一条可控任务，验证：

- 入口初始化。
- 正确字幕成片。
- 正确本集封面。
- 标题、描述和话题。
- 声明、合集、权限、时间。
- 最终提交。
- 后台任务状态与平台真实状态一致。
- 服务重启后可以恢复且不会重复提交。

### P1：发行中心 UI

最新完成：

- 平台按钮文案按当前页签显示。
- 切换平台时任务列表、统计、编辑器按平台过滤。
- 生产构建已通过。

仍建议检查：

- 浏览器缓存/HMR 是否使旧文案残留。
- 当前平台没有任务时是否正确显示空状态。
- 平台切换中的异步旧请求是否应进一步通过 request token 或 AbortController 取消。

## 6. 当前 Git 状态概览

当前修改文件很多，包含但不限于：

- `.env.example`
- `README.md`
- `package.json`
- `src/api.ts`
- `src/server.ts`
- `src/distribution/`
- `src/pipeline/episode-pipeline.ts`
- `src/shots/`
- `src/assembly/`
- `web/src/App.tsx`
- `web/src/AssemblyView.tsx`
- `web/src/DistributionCenter.tsx`
- `web/src/api.ts`
- `web/src/styles.css`
- 四个平台 publisher / runner / browser 启动脚本

新增未跟踪内容是项目成果，不是临时垃圾。完整清单以接手时的 `git status --short` 为准。

## 7. 最近一次验证结果

2026-09-21 已通过：

```powershell
npm run typecheck
npm run build:web
```

注意：根目录没有 `npm run build`，正确命令是 `npm run build:web`。

Vite 生产构建只有 chunk 大小提示，没有构建错误。

修改 publisher 脚本后还应执行：

```powershell
node --check scripts/kuaishou-publisher.mjs
node --check scripts/xiaohongshu-publisher.mjs
node --check scripts/douyin-publisher.mjs
node --check scripts/bilibili-publisher.mjs
```

## 8. 项目整体不可破坏原则

除本文件的发行规则外，继续遵守上一份交接中的全部原则：

- 运行模式是项目级契约。
- Codex / DeepSeek 通道不能隐式混用。
- 即梦网页视频是独立通道。
- 自动化与人工流程必须同构。
- 资产、任务、项目、浏览器状态必须按 `dramaId` 隔离。
- 人工保存提示词优先。
- 驳回理由必须回流并可审计。
- 主要角色和剧情配角参考不能因模型上限被静默丢弃。
- 关键帧总图固定严格 2×2 四格且不得出现字幕。
- 总装采用非破坏 EDL。
- 未经用户确认，不触发额外付费生成。

## 9. 新任务首条执行指令

新任务应从下面的动作开始：

1. 完整阅读：
   - `docs/CODEX_HANDOFF_2026-09-21_FINAL_SPRINT.md`
   - `docs/CODEX_HANDOFF_2026-09-20.md`
   - `README.md`
2. 检查当前 `git status` 和 `git diff`，保留全部已有成果。
3. 启动项目并确认前端、API、四个平台浏览器接管环境。
4. 只读检查发行任务数据库和平台真实状态。
5. 优先解决抖音 E17/E18 状态与合集问题。
6. 再逐个平台做端到端回归，重点验证“平台真实状态 = 本地任务状态”。
7. 经检查后建立 Git 检查点，再继续最终冲刺开发。

## 10. 交接结论

Starforge Kernel 当前已经具备从剧本、资产、分镜、关键帧、视频、总装、字幕到多平台发行的完整产品骨架。最终冲刺的重点不再是简单增加按钮，而是：

1. 让每个自动化状态都与真实外部平台一致。
2. 彻底消除串任务、串页面、串封面和重复发布。
3. 建立可恢复、可审计、可核对的端到端生产系统。
4. 保护当前未提交成果并形成稳定 Git 基线。

