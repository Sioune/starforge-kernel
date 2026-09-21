# 发行中心：快手首个平台

## 目标

发行中心把“总装成片”和“平台发布”拆开管理。每个发行任务固定绑定一个
`assembly_render` 版本，保存文案、标签、合集、权限、发布时间、浏览器检查点与
平台回执；不同漫剧通过 `drama_id` 完全隔离。

## 快手工作流

1. 在 `#/distribution` 选择每集最新的成功字幕成片；系统同时从
   `data/assets/posters` 自动匹配本集 3:4 封面。
2. 创建快手任务并编辑作品描述、话题、合集、互动权限、查看权限与发布时间。
3. 点击“准备到快手”：任务进入独立 Chrome Profile 的串行接管队列。
4. 接管线程上传视频，进入“封面设置 → 上传封面”，明确选择 3:4 裁剪比例，
   再填写表单、选择“内容为 AI 生成”，然后停在
   `awaiting_confirmation`。
5. 用户在发行中心复核并点击“确认公开发布”。只有这一步之后，接管线程才会点击
   快手最终“发布”。
6. 成功后保存平台页面地址与可用回执；失败任务不会自动重复点击最终发布。

## 浏览器隔离

- CDP 端口：默认 `9330`。
- Profile：默认 `data/browser-profiles/kuaishou`。
- 与即梦工作位 A/B 完全隔离，也不受项目 Codex/DeepSeek 运行模式切换影响。
- 第一次使用必须在弹出的浏览器窗口中人工登录快手；程序不会自动处理登录、验证码或
  账号授权。
- 快手发布页可能保留草稿，因此同一账号保持单线程，禁止两个任务同时操作一个页面。

## 配置

```env
KERNEL_KUAISHOU_CDP_PORT=9330
KERNEL_KUAISHOU_PROFILE=data\browser-profiles\kuaishou
KERNEL_KUAISHOU_POWERSHELL=pwsh.exe
KERNEL_DISTRIBUTION_POSTERS_DIR=data\assets\posters
```

## 快手封面规则

- 文件放在 `data/assets/posters`，文件名必须含剧集编号和标题，例如
  `流放垃圾星_E14_藏在婴儿箱里的眼睛_3x4.png`。
- 支持 PNG、JPG、JPEG；快手当前强制 3:4，允许极小的像素舍入误差。
- 没有匹配封面或比例不正确时，不能创建/提交快手发行任务。
- “待发布确认”只有同时完成字幕成片上传与 3:4 自定义封面上传后才能公开发布。

## 关键文件

- `src/distribution/distribution.ts`：渠道、候选成片、任务与状态机。
- `scripts/kuaishou-publisher.mjs`：确定性 Playwright/CDP 页面接管。
- `scripts/start-kuaishou-browser.ps1`：启动隔离 Chrome Profile。
- `scripts/run-kuaishou-task.ps1`：单任务执行入口。
- `web/src/DistributionCenter.tsx`：发行中心工作台。
