# 抖音发行通道

Starforge Kernel 的抖音发行通道基于 2026-09-20 实际登录抖音创作者中心后的页面结构开发，没有复用快手或小红书选择器。

## 已核验的平台规则

- 发布页：`https://creator.douyin.com/creator-micro/content/upload?enter_from=dou_web`
- 视频：最长 1 小时、最大 16GB、支持 4K；平台建议 16:9、9:16、3:4、4:3、9:19.5。
- 标题：独立输入框，最多 30 字；Kernel 默认使用剧名。
- 简介：独立 Slate 编辑器；Kernel 先写入 `S01 E13 集名`，再逐个输入 `#话题`、等待相关的第一候选稳定并选择，最终按 `data-mention` 结构化节点回读审计，不把话题当普通文字粘贴。平台可能把 `#原创` 规范为 `#原创视频`，审计会同时保留请求标签与平台实际选中标签。
- 封面：正式竖封面为 3:4；平台另有 4:3 横封面提示，Kernel 明确选择“暂不设置”，避免用错误横封面覆盖正式竖封面。
- “设置竖封面”弹窗包含两个不同用途的上传区：上方是 AI 生成封面的参考图，下方才是正式“上传封面”。自动化只命中弹窗内最后一个正式封面文件输入控件，禁止使用全局第一个上传控件。
- 封面完成后必须回读页面竖封面卡片的远端图片，并以归一化亮度相关度与感知哈希双重比对本集正式海报。仅做平均像素差会把同色调的错误视频帧误判为正确封面；新上传后如地址未变化或双重校验失败，必须在最终发布前停止。
- 合集：两级选择，先选合集，再选 `第 N 集`。
- 自主声明：当前网页为单选，包含“内容由AI生成”，没有可同时勾选的第二个“原创”选项。Kernel 选择 AI 声明并保留项目的 `#原创` 标签，审计中如实记录。
- 可见范围：公开、好友可见、仅自己可见。
- 保存权限：允许、不允许。
- 定时发布：至少 2 小时后，最多 14 天内；写入后必须回读页面值。

## 隔离与可靠性

- Chrome Profile：`data/browser-profiles/douyin/<dramaId>`，项目之间不共享登录态、草稿或工作页。
- CDP：`9350`
- 队列：单线程，仅消费 `platform=douyin` 的任务。
- 成片：仅接受成功且本地真实存在的内嵌字幕版。
- 封面：按集号与集名从 `data/assets/posters` 精确匹配，并校验 3:4。
- 幂等：同一平台与同一 render 复用在用任务；点击最终发布前写入 `submitClickedAt`，重启后只读核对，禁止重复提交。
- 风控：验证码、登录失效、账号风险和身份验证会安全暂停，不绕过。
- 恢复：服务重启会自动把准备中任务放回准备队列、核对中任务放回只读核对队列；已点击提交的任务只进入作品管理页核对，不会重新上传或再次点击发布。
- 定时任务：平台接收后保存为 `platform_scheduled`；到时由只读核对队列确认是否转为已发布。
- 排队任务：`queued_prepare` 状态支持置顶和取消；进入网页提交阶段后禁止直接取消。

## 一次性登录

```powershell
pwsh -File scripts/start-douyin-browser.ps1 -ProfileDir data\browser-profiles\douyin\<dramaId>
```

在该独立 Chrome 窗口登录抖音一次。之后服务会复用 Profile，不与快手、小红书、即梦网页共享 Cookie 或工作页。

## 任务状态

`draft → queued_prepare → preparing → awaiting_confirmation（自动复核） → queued_publish → publishing → platform_scheduled/published`

失败进入 `failed`，排队前可进入 `cancelled`；平台定时任务到点走 `queued_reconcile → reconciling` 的只读核对链路。
