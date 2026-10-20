/**
 * 供应商组合（Provider Profile）架构
 *
 * 设计目标：外部模型迭代很快，同一个能力域（文本/生图/生视频/配音）将来会同时挂多套 API。
 * 每套 API 有两件互相独立的事：
 *
 *   1. 接入方式  —— 怎么调（鉴权、请求形状、同步/异步、轮询/回调）→ 由 Adapter 代码承担
 *   2. 传递模式  —— 会传出去什么、以什么形态传（提示词？参考图？音频？留存/训练策略）
 *                  → 由 TransferPolicy 数据承担
 *
 * 二者组合成一条 ProviderProfile。换供应商 = 加一条 profile，不改代码；
 * 只有当出现"全新的接入方式"时才需要写新 Adapter。
 */

/** 能力域：一条 profile 只服务一个能力域 */
export type Capability = "text" | "image" | "video" | "voice";

/**
 * 数据类别：描述一次调用会把哪些内容交给外部供应商。
 * 这是"传递模式"的核心——同一份提示词和同一张参考图，
 * 经不同供应商/中转，实际外发的内容可能完全不同。
 */
export type DataClass =
  | "prompt"
  | "referenceImage"
  | "sourceVideo"
  | "sourceAudio"
  | "styleSample";

/** 内容以什么形态抵达供应商 */
export type PayloadShape =
  | "json-inline"
  | "json-url"
  | "multipart"
  | "two-phase-upload";

/** 执行形态：一次任务怎么跑完 */
export type ExecutionShape = "sync" | "async-poll" | "async-webhook";

/** 供应商对输入数据的留存/训练声明，用于选型时过滤 */
export type RetentionPolicy = {
  storesInput?: boolean;
  trainsOnInput?: boolean;
  retentionDays?: number;
};

/** 传递模式：这次调用"传什么、怎么传" */
export type TransferPolicy = {
  /** 会把哪些数据类别外发 */
  dataClasses: DataClass[];
  payloadShape: PayloadShape;
  retention?: RetentionPolicy;
  /** 处理地 / 合规区域，例如 "cn-hangzhou" */
  region?: string;
  /** 为什么允许这套传递，留档用 */
  note?: string;
};

/** 需求侧对传递的要求，用于自动选型时过滤 profile */
export type TransferRequirement = {
  allowedDataClasses?: DataClass[];
  forbidTrainingOnInput?: boolean;
  requireRegion?: string;
};

/** profile 声明的能力参数，用于匹配任务需求 */
export type ProfileFeatures = {
  /** 生图/生视频可用比例，如 ["9:16", "16:9"] */
  aspectRatios?: string[];
  /** 生视频可用时长（秒） */
  durations?: number[];
  /** 是否支持以参考图为首帧 */
  supportsFirstFrame?: boolean;
  /** 是否支持首尾帧 */
  supportsLastFrame?: boolean;
  /** 是否支持纯文本生成（无参考图） */
  supportsTextOnly?: boolean;
  /** 其它自由声明的特性开关 */
  [key: string]: unknown;
};

/** 计价方式 */
export type Pricing = {
  unit: string;
  microsPerUnit: number;
  currency: string;
};

/** 一套组合：接入配置 + 传递模式 */
export type ProviderProfile = {
  id: string;
  label: string;
  capability: Capability;
  /** 代码中的适配器 id，决定"怎么调" */
  adapter: string;
  enabled: boolean;
  /** 自动选型优先级，越小越优先 */
  priority: number;
  /** 接入配置：baseUrl / model / 超时 / 轮询间隔等 */
  config: Record<string, unknown>;
  /** 密钥引用（指向环境变量名），明文不落库 */
  secretRef?: string;
  /** 传递模式 */
  transfer: TransferPolicy;
  /** 能力声明 */
  features: ProfileFeatures;
  pricing?: Pricing;
};

/** 任务侧的生成需求，用于选型 */
export type JobRequirement = {
  capability: Capability;
  transfer?: TransferRequirement;
  /** 需要的特性，如 { aspectRatio: "9:16", durationSeconds: 5 } */
  needs?: Record<string, unknown>;
  /** 人工指定则跳过自动选型 */
  profileId?: string;
};

/** 适配器运行上下文 */
export type AdapterContext = {
  profile: ProviderProfile;
  /** 当前任务 id，供本机桥接适配器生成可恢复的任务包。 */
  jobId?: string;
  /** Exact execution attempt, used for durable local output receipts and stale-result fences. */
  jobAttempt?: number;
  /** 已解析出的密钥（来自 secretRef），无则 undefined */
  secret?: string;
  /** 工作目录，供落盘产物使用 */
  dataDir: string;
  fetch: typeof fetch;
  signal: AbortSignal;
  log: (message: string, extra?: unknown) => void;
};

export type AdapterError = {
  code: string;
  message: string;
  retryable?: boolean;
  rateLimit?: { nextCheckAt: string };
  raw?: unknown;
};

export type AdapterOk<T> = { ok: true; output: T; meta?: Record<string, unknown> };
export type AdapterFail = { ok: false; error: AdapterError };
export type AdapterResult<T> = AdapterOk<T> | AdapterFail;

/** 同步执行的结果 */
export type SyncOutput = {
  kind: "file" | "text";
  /** 文本能力直接返回文本 */
  text?: string;
  /** 文件能力返回本地落盘路径与元信息 */
  path?: string;
  mime?: string;
  bytes?: number;
  width?: number;
  height?: number;
  durationMs?: number;
  raw?: unknown;
};

export type WorkerRequest = {
  /** 面向具体任务的结构化输入，由 runner 组装 */
  prompt: string;
  negativePrompt?: string;
  /**
   * 逻辑参考资产。生成任务建立时会根据供应商上限编排为物理附件；
   * 扩展元数据只用于分组与生成附件清单，不会改变资产正式版。
   */
  referenceImages?: {
    role: string;
    path?: string;
    url?: string;
    title?: string;
    uid?: string;
    itemType?: string;
    assetKind?: string;
    category?: string;
    entityCode?: string;
    entityName?: string;
    logicalId?: string;
    /** 项目设定中明确标注为主角/男女主；关键帧打包时必须独占人物身份板。 */
    leadCharacter?: boolean;
    /** 辅助人物参考可在模型数量受限时优先省略，不影响主要/配角必传规则。 */
    optionalCharacter?: boolean;
  }[];
  options?: Record<string, unknown>;
};

/**
 * 适配器声明"界面上应该暴露哪些配置项"。
 * 界面据此自动渲染表单，新增适配器不需要改前端。
 */
export type ConfigField = {
  key: string;
  label: string;
  kind?: "text" | "password" | "number" | "select";
  options?: { value: string; label: string }[];
  placeholder?: string;
  help?: string;
};

/**
 * 适配器：只描述"怎么调"。
 * - 同步供应商实现 run()
 * - 异步供应商实现 submit() + poll()
 */
export type ProviderAdapter = {
  id: string;
  label: string;
  capability: Capability;
  execution: ExecutionShape;
  /** 检查 profile.config 是否满足该适配器要求，返回缺失项 */
  validate(profile: ProviderProfile): string[];
  /** 界面需要暴露的配置项 */
  configFields?: ConfigField[];
  /** 取不到模型列表时，给界面的候选模型 */
  modelSuggestions?: string[];
  /**
   * 参考图的投递方式，决定 runner 需要如何准备参考图：
   * - inline-base64：把图片字节内联进请求体（本机可直接完成）
   * - multipart：以表单上传本地文件（本机可直接完成）
   * - public-url：必须提供公网可下载的 URL（runner 会自动上传到参考图外链）
   * - none：不支持参考图
   */
  referenceDelivery?: "inline-base64" | "multipart" | "public-url" | "none";
  /**
   * 测试连通性并尽量取回可用模型。
   * 供界面"测试连接"按钮使用；不应产生计费。
   */
  testConnection?(ctx: AdapterContext): Promise<AdapterResult<{ models: string[]; note?: string }>>;
  /** 成本估算（微元，1 元 = 1_000_000 微元） */
  estimate?(profile: ProviderProfile, request: WorkerRequest): { micros: number; unit: string };
  run?(ctx: AdapterContext, request: WorkerRequest): Promise<AdapterResult<SyncOutput>>;
  submit?(ctx: AdapterContext, request: WorkerRequest): Promise<AdapterResult<{ taskId: string; raw?: unknown }>>;
  poll?(
    ctx: AdapterContext,
    taskId: string,
  ): Promise<AdapterResult<{ done: boolean; progress?: number; output?: SyncOutput; raw?: unknown }>>;
};
