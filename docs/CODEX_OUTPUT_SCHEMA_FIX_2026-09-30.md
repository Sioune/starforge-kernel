# Codex 资产清点输出格式修复

## 生产证据

- 任务 `job_MYDS_u5C`，`text-codex-local`，凤阙九死 E04 / SH006（罪名已备），目标 `sht_PAIB7i9j`。
- 失败发生于请求阶段：HTTP 400 / `invalid_json_schema`，不是生成结果 JSON 损坏，也不是提示词风控或超时。
- 原始错误指出根对象 `required` 没有包含 `properties` 中的 `corrections`。
- `ASSET_DISCOVERY_SCHEMA` 新增正式资产纠形清单时，只增加了属性，漏同步严格输出格式的必填清单。非纠形决策输出空数组即可；不要求实际执行资产纠形。

## 修复范围

1. 资产缺口复核 / 完整清点 schema 将 `corrections` 列入 required。
2. Codex 适配器在启动进程之前检查对象的 properties、required、additionalProperties，递归检查数组、联合与定义中的对象；不静默修改未知 schema。
3. 上游 `invalid_json_schema` 显式分类为 `CODEX_INVALID_OUTPUT_SCHEMA`、不可原样自动重试；普通暂时性执行失败和超时保留原恢复策略。
4. 历史资产清点请求续跑，仅对精确匹配已知旧版 schema 的 `runtime-asset-discovery` 新重试修正 required。旧任务记录不改，提示词、参考图、供应商不改，其他工作流 / 未知 schema 不自动迁移。
5. 发布验证加入 schema 回归：扫描所有源码中的字面量对象 schema，避免仅使用模拟模型输出时漏检请求格式错误。

## 验证和边界

- 针对性测试：34 / 34 通过，含适配器发送前拒绝、有效请求透传、递归对象校验、历史失败续跑后返回资产准备阶段。
- 完整发布验证：`node scripts/verify-release.mjs --allow-dirty` 成功；696 / 696 测试通过，类型检查、前端构建及发布脚本语法检查通过。日志：`C:\Users\赵元章\AppData\Local\Temp\starforge-schema-verify-20260930.log`，验证时间 `2026-09-29T22:12:56.900Z`。
- 历史续跑测试确认不新增生图 / 生视频任务、不覆盖历史失败回执。
- 未修改生产数据库或生产代码，未手工重试该任务、未触发付费生成。
- 此记录对应开发修复，不代表已经生产发布或取得真实模型成功回执。
