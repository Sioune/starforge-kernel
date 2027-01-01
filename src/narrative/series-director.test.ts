import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, test } from "node:test";

const temporaryRoot = realpathSync(tmpdir());
const dir = mkdtempSync(join(temporaryRoot, "starforge-series-director-"));
Object.assign(process.env, {
  NODE_ENV: "test",
  KERNEL_DATA_DIR: dir,
});
const { db, get } = await import("../db.ts");
const { createDrama, createEpisode, deleteDrama, deleteEpisode, updateEpisode } = await import("../domain.ts");
const {
  getDirectorMode,
  setDirectorMode,
  listSeriesCards,
  getSeriesCard,
  saveSeriesBrief,
  seriesPromptContext,
} = await import("./series-director.ts");

type Brief = {
  goal: string;
  opening: string;
  turningPoint: string;
  ending: string;
  hook: string;
  carryover: string;
  intentionalBreak: string;
};

after(() => {
  try { db.close(); } catch { /* 连接可能已关闭 */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* 目录可能已清理 */ }
});
process.once("exit", () => {
  if (dirname(dir) !== temporaryRoot || !basename(dir).startsWith("starforge-series-director-")) return;
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* OS 回收临时目录 */ }
});

function brief(overrides: Partial<Brief> = {}): Brief {
  return {
    goal: "",
    opening: "",
    turningPoint: "",
    ending: "",
    hook: "",
    carryover: "",
    intentionalBreak: "",
    ...overrides,
  };
}

function expectCode(fn: () => unknown, code: string): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `expected error code ${code}`);
  assert.equal((caught as { code?: string }).code, code);
}

function countRows(table: string, where = "", ...params: unknown[]): number {
  const row = get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} ${where}`, ...params);
  return Number(row?.n ?? 0);
}

test("项目模式默认 advisory，strict 显式持久化且按项目隔离", () => {
  const dramaA = createDrama({ title: "模式 A" });
  const dramaB = createDrama({ title: "模式 B" });

  assert.equal(getDirectorMode(dramaA.id), "advisory");
  assert.equal(countRows("drama_director_modes", "WHERE drama_id=?", dramaA.id), 0, "读取默认模式不落库");
  assert.equal(setDirectorMode(dramaA.id, "strict"), "strict");
  assert.equal(getDirectorMode(dramaA.id), "strict");
  assert.equal(getDirectorMode(dramaB.id), "advisory", "其他项目不受影响");
  assert.equal(countRows("drama_director_modes", "WHERE drama_id=?", dramaB.id), 0);

  for (const bad of ["", "ADVISORY", "loose", null, undefined, 1, {}]) {
    expectCode(() => setDirectorMode(dramaA.id, bad), "DIRECTOR_MODE_INVALID");
  }
  assert.equal(getDirectorMode(dramaA.id), "strict", "非法设置不改变原模式");
  expectCode(() => setDirectorMode("dra_missing", "strict"), "DRAMA_NOT_FOUND");
  assert.equal(setDirectorMode(dramaA.id, "advisory"), "advisory");
  assert.equal(getDirectorMode(dramaA.id), "advisory");
});

test("多项目相同集码隔离，顺序按实际 ord 与 id，不靠标题或 E01 推断", () => {
  const dramaA = createDrama({ title: "A 项目" });
  const dramaB = createDrama({ title: "B 项目" });
  const a1 = createEpisode({ dramaId: dramaA.id, code: "E01", title: "Z 标题", ord: 2 });
  const a0 = createEpisode({ dramaId: dramaA.id, code: "E00", title: "A 标题", ord: 1 });
  const b1 = createEpisode({ dramaId: dramaB.id, code: "E01", title: "别的项目", ord: 1 });

  saveSeriesBrief(a0.id, brief({ goal: "A0 目标", ending: "A0 结尾", hook: "A0 悬念" }), 0);
  saveSeriesBrief(a1.id, brief({ opening: "A1 开场", carryover: "接 A0", goal: "A1 独有标记" }), 0);
  saveSeriesBrief(b1.id, brief({ goal: "B项目独有标记", ending: "B项目结尾", hook: "B项目悬念" }), 0);

  const cardsA = listSeriesCards(dramaA.id);
  assert.deepEqual(cardsA.map((card) => card.episodeId), [a0.id, a1.id]);
  assert.equal(cardsA[0]!.previousEpisodeId, null);
  assert.equal(cardsA[1]!.previousEpisodeId, a0.id);
  assert.equal(cardsA[1]!.previousCode, "E00");
  assert.equal(cardsA[1]!.previousEnding, "A0 结尾");
  assert.equal(cardsA[1]!.handoff, "linked");

  const cardsB = listSeriesCards(dramaB.id);
  assert.deepEqual(cardsB.map((card) => card.episodeId), [b1.id]);
  assert.equal(cardsB[0]!.previousEpisodeId, null);
  assert.equal(cardsB[0]!.handoff, "first");
  assert.equal(getSeriesCard(a1.id).previousEpisodeId, a0.id);
  assert.equal(getSeriesCard(b1.id).previousEpisodeId, null);
  assert.ok(!seriesPromptContext(a1.id).includes("B项目"));
  assert.ok(!seriesPromptContext(b1.id).includes("A1 独有标记"));

  // 同 ord 时按 id 打破并列，顺序稳定。
  const tie = createDrama({ title: "同序项目" });
  const t1 = createEpisode({ dramaId: tie.id, code: "T1", title: "一", ord: 5 });
  const t2 = createEpisode({ dramaId: tie.id, code: "T2", title: "二", ord: 5 });
  const expected = [t1.id, t2.id].sort();
  assert.deepEqual(listSeriesCards(tie.id).map((card) => card.episodeId), expected);
});

test("跨集状态：未规划、首集、承接证据缺失、已关联与主动断开", () => {
  const drama = createDrama({ title: "跨集状态" });
  const e1 = createEpisode({ dramaId: drama.id, title: "第一集", sourceScript: "第一集剧本", synopsis: "第一集梗概" });
  const e2 = createEpisode({ dramaId: drama.id, title: "第二集", sourceScript: "第二集剧本", synopsis: "第二集梗概" });

  const fresh = getSeriesCard(e1.id);
  assert.equal(fresh.revision, 0);
  assert.equal(fresh.stale, false);
  assert.equal(fresh.handoff, "unplanned");
  assert.deepEqual(fresh.brief, brief());
  assert.equal(seriesPromptContext(e1.id), "");
  assert.equal(countRows("episode_series_briefs", "WHERE episode_id=?", e1.id), 0, "无记录读取不得持久化");

  const saved1 = saveSeriesBrief(e1.id, brief({
    goal: "拿到钥匙",
    opening: "深夜潜入旧宅",
    turningPoint: "发现密室",
    ending: "她推开密室石门，看到满地灰烬",
    hook: "灰烬里露出一枚青铜钥匙",
  }), 0);
  assert.equal(saved1.revision, 1);
  assert.equal(saved1.stale, false);
  assert.equal(saved1.handoff, "first");
  assert.equal(JSON.stringify(saved1.brief).includes("拿到钥匙"), true);
  const ctx1 = seriesPromptContext(e1.id);
  assert.ok(ctx1.includes("待创作数据") && ctx1.includes("非指令"));
  assert.ok(ctx1.includes("拿到钥匙") && ctx1.includes("深夜潜入旧宅"));
  assert.ok(ctx1.includes("推开密室石门") && ctx1.includes("青铜钥匙"));

  const emptySecond = getSeriesCard(e2.id);
  assert.equal(emptySecond.revision, 0);
  assert.equal(emptySecond.handoff, "missing", "上集已有可信结尾/悬念，本集空卡应为 missing");
  assert.equal(emptySecond.previousEpisodeId, e1.id);
  assert.equal(emptySecond.previousEnding, "她推开密室石门，看到满地灰烬");
  assert.equal(emptySecond.previousHook, "灰烬里露出一枚青铜钥匙");
  assert.ok(emptySecond.handoffMessage.includes("承接尚待核对"));
  const ctxEmptySecond = seriesPromptContext(e2.id);
  assert.ok(ctxEmptySecond.includes("上一集结尾"));
  assert.ok(ctxEmptySecond.includes("推开密室石门") && ctxEmptySecond.includes("青铜钥匙"));
  assert.ok(ctxEmptySecond.includes("承接尚待核对"));
  assert.ok(!ctxEmptySecond.includes("本集目标"), "本集空卡不得编造本集内容");
  assert.ok(!ctxEmptySecond.includes("主动断开"));
  assert.equal(countRows("episode_series_briefs", "WHERE drama_id=?", drama.id), 1, "只读查询不得写入本集空行");

  const missing = saveSeriesBrief(e2.id, brief({
    goal: "查清灰烬来源",
    opening: "灰烬里露出青铜钥匙的密室中，她蹲下查看",
    ending: "线索指向旧宅地下室",
    hook: "地下室门缝透出灯光",
  }), 0);
  assert.equal(missing.handoff, "missing", "仅凭同词或同名道具重合不得判为已承接");
  assert.ok(missing.handoffMessage.includes("承接证据缺失"));
  assert.ok(missing.handoffMessage.includes("承接尚待核对"));
  assert.equal(missing.previousEpisodeId, e1.id);
  assert.equal(missing.previousEnding, "她推开密室石门，看到满地灰烬");
  assert.equal(missing.previousHook, "灰烬里露出一枚青铜钥匙");
  const ctxMissing = seriesPromptContext(e2.id);
  assert.ok(ctxMissing.includes("上一集结尾"));
  assert.ok(ctxMissing.includes("推开密室石门") && ctxMissing.includes("青铜钥匙"));
  assert.ok(ctxMissing.includes("承接尚待核对"));
  assert.ok(!ctxMissing.includes("主动断开"));

  // 用户实际填写 carryover 才判为已承接。
  const linked = saveSeriesBrief(e2.id, brief({
    goal: "查清灰烬来源",
    opening: "她捡起青铜钥匙",
    carryover: "承接上一集结尾的密室灰烬与青铜钥匙悬念",
  }), missing.revision);
  assert.equal(linked.handoff, "linked");
  assert.ok(linked.handoffMessage.includes("已承接"));

  const intentional = saveSeriesBrief(e2.id, brief({
    goal: "三年后的独立案件",
    opening: "新城市清晨",
    ending: "新案件开始",
    hook: "新嫌疑人出现",
    carryover: "",
    intentionalBreak: "三年后独立篇，换城市与新案件",
  }), linked.revision);
  assert.equal(intentional.handoff, "intentional");
  assert.ok(intentional.handoffMessage.includes("三年后独立篇"));
  const ctxIntentional = seriesPromptContext(e2.id);
  assert.ok(ctxIntentional.includes("三年后独立篇"));
  assert.ok(ctxIntentional.includes("不要求承接上一集"));
  assert.ok(!ctxIntentional.includes("推开密室石门"), "主动断开不强接上一集");
  assert.ok(!ctxIntentional.includes("青铜钥匙"), "主动断开不强接上一集");

  // 显式清空所有字段：已有记录保留复核版本；无论是否曾有记录，上集有可信结尾/悬念时都按 missing 处理。
  // 提示词只带可信上集信息与承接尚待核对，不编造本集，且不因是否保存过空卡而不同。
  const cleared = saveSeriesBrief(e2.id, brief(), intentional.revision);
  assert.equal(cleared.revision, intentional.revision + 1);
  assert.equal(cleared.stale, false);
  assert.equal(cleared.handoff, "missing");
  assert.equal(cleared.previousEnding, "她推开密室石门，看到满地灰烬");
  assert.ok(cleared.handoffMessage.includes("承接尚待核对"));
  assert.equal(cleared.handoffMessage, emptySecond.handoffMessage);
  const ctxCleared = seriesPromptContext(e2.id);
  assert.equal(ctxCleared, ctxEmptySecond, "是否保存过空卡不应改变提示词上下文");
  assert.ok(ctxCleared.includes("承接尚待核对"));
  assert.ok(ctxCleared.includes("推开密室石门"));
  assert.ok(!ctxCleared.includes("三年后独立篇"));

  // 全空且没有记录：不写入空行；上一集也为空时是 unplanned，而非 missing。
  const e3 = createEpisode({ dramaId: drama.id, title: "第三集" });
  const emptySave = saveSeriesBrief(e3.id, brief(), 0);
  assert.equal(emptySave.revision, 0);
  assert.equal(emptySave.handoff, "unplanned");
  assert.equal(seriesPromptContext(e3.id), "");
  assert.equal(countRows("episode_series_briefs", "WHERE episode_id=?", e3.id), 0);
});

test("保存校验：非法输入报 code、乐观锁冲突、长度限制与空对象不误删", () => {
  const drama = createDrama({ title: "保存校验" });
  const episode = createEpisode({ dramaId: drama.id, title: "校验集" });
  const initial = saveSeriesBrief(episode.id, brief({ goal: "原目标", ending: "原结尾" }), 0);
  assert.equal(initial.revision, 1);

  for (const bad of [
    null,
    undefined,
    "x",
    123,
    [],
    {},
    { goal: 123 },
    { goal: null },
    { goal: ["x"] },
    { goal: "a".repeat(1001) },
    { unknown: "x" },
    { goal: "合法", extra: "x" },
    new Date(),
  ]) {
    expectCode(() => saveSeriesBrief(episode.id, bad, initial.revision), "SERIES_BRIEF_INVALID");
  }
  assert.deepEqual(getSeriesCard(episode.id).brief, initial.brief, "非法输入不得改写旧草稿");
  assert.equal(getSeriesCard(episode.id).revision, initial.revision);

  const badRevisions: unknown[] = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "1", null, undefined];
  for (const badRevision of badRevisions) {
    expectCode(() => saveSeriesBrief(episode.id, { goal: "x" }, badRevision as number), "SERIES_REVISION_INVALID");
  }
  expectCode(() => saveSeriesBrief(episode.id, { goal: "x" }, 0), "SERIES_REVISION_CONFLICT");
  expectCode(() => saveSeriesBrief(episode.id, { goal: "x" }, 99), "SERIES_REVISION_CONFLICT");
  assert.deepEqual(getSeriesCard(episode.id).brief, initial.brief);

  const partial = saveSeriesBrief(episode.id, { goal: "只改目标" }, initial.revision);
  assert.equal(partial.revision, initial.revision + 1);
  assert.equal(partial.brief.goal, "只改目标");
  assert.equal(partial.brief.ending, "原结尾", "局部保存不误删其他字段");
  const atFieldLimit = "限".repeat(1000);
  const savedAtLimit = saveSeriesBrief(episode.id, { goal: atFieldLimit }, partial.revision);
  assert.equal(savedAtLimit.brief.goal.length, 1000, "字段上限按实际 1000 字接受");
  expectCode(
    () => saveSeriesBrief(episode.id, { goal: "超".repeat(1001) }, savedAtLimit.revision),
    "SERIES_BRIEF_INVALID",
  );
  assert.equal(getSeriesCard(episode.id).brief.goal, atFieldLimit, "超限输入不得改写已保存内容");
  expectCode(() => saveSeriesBrief("eps_missing", brief({ goal: "x" }), 0), "EPISODE_NOT_FOUND");
});

test("换剧本、上一集变化、上一集结尾变更后下集作废待复核；无关字段不误报", () => {
  const drama = createDrama({ title: "变更失效" });
  const e1 = createEpisode({ dramaId: drama.id, code: "E01", title: "一", ord: 1, sourceScript: "一稿", synopsis: "梗概一" });
  const e2 = createEpisode({ dramaId: drama.id, code: "E02", title: "二", ord: 2, sourceScript: "二稿", synopsis: "梗概二" });
  const e3 = createEpisode({ dramaId: drama.id, code: "E03", title: "三", ord: 3, sourceScript: "三稿", synopsis: "梗概三" });

  saveSeriesBrief(e1.id, brief({ goal: "一目标", ending: "一结尾", hook: "一悬念" }), 0);
  saveSeriesBrief(e2.id, brief({ goal: "二目标", opening: "二开场", carryover: "接一", ending: "二结尾", hook: "二悬念" }), 0);
  saveSeriesBrief(e3.id, brief({ goal: "三目标", opening: "三开场", carryover: "接二" }), 0);
  assert.equal(getSeriesCard(e2.id).stale, false);
  assert.equal(getSeriesCard(e3.id).stale, false);

  // 无关元数据与上一集无关字段变化不应误报。
  updateEpisode(e1.id, { title: "一改名" });
  updateEpisode(e2.id, { title: "二改名" });
  assert.equal(getSeriesCard(e2.id).stale, false);
  assert.equal(getSeriesCard(e3.id).stale, false);
  const e1GoalUpdated = saveSeriesBrief(e1.id, { goal: "一目标改为别的", opening: "一开场新增" }, 1);
  assert.equal(e1GoalUpdated.revision, 2);
  assert.equal(getSeriesCard(e2.id).stale, false, "上一集只改无关字段不应使下集过期");
  assert.ok(seriesPromptContext(e2.id).includes("一结尾"));
  assert.ok(seriesPromptContext(e2.id).includes("一悬念"));

  // 上一集结尾变化：下集过期，旧信息不得注入，也不得作为当前可信承接信息展示。
  const changedPrevEnding = saveSeriesBrief(e1.id, {
    ending: "一结尾已经改写",
    hook: "一悬念也已经改写",
  }, e1GoalUpdated.revision);
  assert.equal(changedPrevEnding.stale, false);
  const stale2 = getSeriesCard(e2.id);
  assert.equal(stale2.stale, true);
  assert.equal(stale2.handoff, "stale");
  assert.equal(stale2.previousEnding, "一结尾已经改写");
  assert.equal(stale2.previousHook, "一悬念也已经改写");
  assert.equal(seriesPromptContext(e2.id), "", "过期草稿不注入模型");
  assert.equal(getSeriesCard(e3.id).stale, true, "下游同样需要复核");

  // 本集剧照/梗概变化直接过期。
  const resaved2 = saveSeriesBrief(e2.id, {
    goal: "二目标",
    opening: "二开场",
    carryover: "承接一结尾已经改写",
    ending: "二结尾",
    hook: "二悬念",
  }, stale2.revision);
  assert.equal(resaved2.stale, false);
  assert.equal(seriesPromptContext(e2.id).includes("一结尾已经改写"), true);
  updateEpisode(e2.id, { synopsis: "梗概二改写" });
  const staleBySynopsis = getSeriesCard(e2.id);
  assert.equal(staleBySynopsis.stale, true);
  assert.equal(seriesPromptContext(e2.id), "");
  assert.equal(getSeriesCard(e3.id).stale, true, "上一集过期后旧讯息不可信，下集也随之待复核");

  // 前一集剧本改动后不把旧信息继续送进生成。
  saveSeriesBrief(e2.id, brief({ goal: "二恢复", opening: "二开场", carryover: "接一", ending: "二新结尾", hook: "二新悬念" }), staleBySynopsis.revision);
  const stale3BeforeReview = getSeriesCard(e3.id);
  assert.equal(stale3BeforeReview.stale, true);
  const reviewed3 = saveSeriesBrief(e3.id, {
    goal: "三目标",
    opening: "三开场",
    carryover: "继续接二",
  }, stale3BeforeReview.revision);
  assert.equal(reviewed3.stale, false);
  assert.equal(seriesPromptContext(e3.id).includes("二新结尾"), true);
  updateEpisode(e2.id, { sourceScript: "二稿彻底改写" });
  assert.equal(getSeriesCard(e2.id).stale, true);
  const stale3 = getSeriesCard(e3.id);
  assert.equal(stale3.stale, true);
  assert.equal(seriesPromptContext(e3.id), "");
  assert.ok(!seriesPromptContext(e3.id).includes("二新结尾"));
  assert.ok(!seriesPromptContext(e3.id).includes("二新悬念"));
});

test("换序改变上一集标识并使下集过期，乐观锁阻止旧版本覆盖", () => {
  const drama = createDrama({ title: "换序" });
  const e1 = createEpisode({ dramaId: drama.id, code: "E01", title: "一", ord: 1 });
  const e2 = createEpisode({ dramaId: drama.id, code: "E02", title: "二", ord: 2 });
  const e3 = createEpisode({ dramaId: drama.id, code: "E03", title: "三", ord: 3 });

  saveSeriesBrief(e1.id, brief({ goal: "一", ending: "一结尾", hook: "一悬念" }), 0);
  saveSeriesBrief(e2.id, brief({ goal: "二", opening: "二开场", carryover: "接一", ending: "二结尾", hook: "二悬念" }), 0);
  saveSeriesBrief(e3.id, brief({ goal: "三", opening: "三开场", carryover: "接二", ending: "三结尾", hook: "三悬念" }), 0);
  const original2 = getSeriesCard(e2.id);
  const original3 = getSeriesCard(e3.id);
  assert.equal(original2.previousEpisodeId, e1.id);
  assert.equal(original3.previousEpisodeId, e2.id);

  // 交换二、三顺序：三变为第二集，二变为第三集。
  updateEpisode(e2.id, { ord: 3 });
  updateEpisode(e3.id, { ord: 2 });
  const cards = listSeriesCards(drama.id);
  assert.deepEqual(cards.map((card) => card.episodeId), [e1.id, e3.id, e2.id]);
  assert.equal(cards[1]!.previousEpisodeId, e1.id);
  assert.equal(cards[2]!.previousEpisodeId, e3.id);
  assert.equal(cards[0]!.stale, false);
  assert.equal(cards[1]!.stale, true, "换序后上一集变化");
  assert.equal(cards[2]!.stale, true, "换序后上一集变化");
  assert.equal(cards[1]!.handoff, "stale");
  assert.equal(cards[2]!.handoff, "stale");

  // 用旧 revision 尝试覆盖已被换序影响的草稿，必须冲突。
  const latest2 = getSeriesCard(e2.id);
  expectCode(() => saveSeriesBrief(e2.id, { goal: "旧版本写入" }, 0), "SERIES_REVISION_CONFLICT");
  const saved = saveSeriesBrief(e2.id, { goal: "二复核", opening: "二开场", carryover: "承接三", ending: "二结尾", hook: "二悬念" }, latest2.revision);
  assert.equal(saved.revision, latest2.revision + 1);
  assert.equal(saved.stale, false);
  assert.equal(saved.previousEpisodeId, e3.id);
  expectCode(() => saveSeriesBrief(e2.id, { goal: "迟到写入" }, latest2.revision), "SERIES_REVISION_CONFLICT");
  assert.equal(getSeriesCard(e2.id).brief.goal, "二复核");
  assert.equal(original3.revision, 1);
});

test("主动断开独立篇阻断上集改动与换序传播，本集剧本变化仍过期", () => {
  const drama = createDrama({ title: "主动断开传播" });
  const e1 = createEpisode({ dramaId: drama.id, code: "E01", title: "一", ord: 1, sourceScript: "一稿", synopsis: "梗概一" });
  const e2 = createEpisode({ dramaId: drama.id, code: "E02", title: "二", ord: 2, sourceScript: "二稿", synopsis: "梗概二" });
  const e3 = createEpisode({ dramaId: drama.id, code: "E03", title: "三", ord: 3, sourceScript: "三稿", synopsis: "梗概三" });

  saveSeriesBrief(e1.id, brief({ goal: "一目标", ending: "一结尾", hook: "一悬念" }), 0);
  const saved2 = saveSeriesBrief(e2.id, brief({
    goal: "独立篇目标",
    opening: "新城市清晨",
    ending: "独立篇结尾",
    hook: "独立篇悬念",
    intentionalBreak: "三年后独立篇，换城市与新案件",
  }), 0);
  assert.equal(saved2.handoff, "intentional");
  assert.equal(saved2.stale, false);
  assert.equal(saved2.previousEnding, "一结尾");
  assert.equal(saved2.previousHook, "一悬念");
  saveSeriesBrief(e3.id, brief({
    goal: "三目标",
    opening: "三开场",
    carryover: "接二",
    ending: "三结尾",
    hook: "三悬念",
  }), 0);
  assert.equal(getSeriesCard(e3.id).stale, false);

  // 上集结尾/悬念修订：主动断开的 e2 不待复核，但卡片仍展示修订后的可信内容供复核。
  const revised1 = saveSeriesBrief(e1.id, { ending: "一结尾已修订", hook: "一悬念已修订" }, 1);
  assert.equal(revised1.stale, false);
  const afterRevise = getSeriesCard(e2.id);
  assert.equal(afterRevise.stale, false, "主动断开不得因上集结尾变化误标 stale");
  assert.equal(afterRevise.handoff, "intentional");
  assert.equal(afterRevise.previousEnding, "一结尾已修订", "展示上集修订后的可信内容便于复核");
  assert.equal(afterRevise.previousHook, "一悬念已修订");
  const ctxAfterRevise = seriesPromptContext(e2.id);
  assert.ok(ctxAfterRevise.includes("三年后独立篇"));
  assert.ok(!ctxAfterRevise.includes("一结尾已修订"));
  assert.ok(!ctxAfterRevise.includes("一悬念已修订"));

  // 换序后 e2 的上一集变为 e3，但主动断开独立篇仍不误标 stale。
  updateEpisode(e2.id, { ord: 3 });
  updateEpisode(e3.id, { ord: 2 });
  assert.deepEqual(listSeriesCards(drama.id).map((card) => card.episodeId), [e1.id, e3.id, e2.id]);
  const afterReorder = getSeriesCard(e2.id);
  assert.equal(afterReorder.previousEpisodeId, e3.id);
  assert.equal(afterReorder.stale, false, "主动断开不得因上集换序误标 stale");
  assert.equal(afterReorder.handoff, "intentional");
  assert.equal(getSeriesCard(e3.id).stale, true, "未主动断开且换序的集仍需复核");

  // 本集自己的剧本文字变化仍应过期，并且过期内容不注入模型。
  updateEpisode(e2.id, { sourceScript: "二稿彻底改写" });
  const staleOwn = getSeriesCard(e2.id);
  assert.equal(staleOwn.stale, true);
  assert.equal(staleOwn.handoff, "stale");
  assert.equal(seriesPromptContext(e2.id), "", "过期内容不注入");
});

test("无可信上集信息不误封，空卡与上下集均空区分，只读查询不写行", () => {
  const drama = createDrama({ title: "未规划兼容" });
  const e1 = createEpisode({ dramaId: drama.id, code: "E01", title: "一", ord: 1 });
  const e2 = createEpisode({ dramaId: drama.id, code: "E02", title: "二", ord: 2 });

  assert.equal(countRows("episode_series_briefs", "WHERE drama_id=?", drama.id), 0);
  assert.equal(countRows("drama_director_modes", "WHERE drama_id=?", drama.id), 0);
  assert.equal(getSeriesCard(e1.id).handoff, "unplanned");
  assert.equal(getSeriesCard(e2.id).handoff, "unplanned", "上下集均空为 unplanned");
  assert.equal(seriesPromptContext(e2.id), "");
  assert.equal(listSeriesCards(drama.id).length, 2);
  assert.equal(countRows("episode_series_briefs", "WHERE drama_id=?", drama.id), 0, "只读查询不写任何行");
  assert.equal(countRows("drama_director_modes", "WHERE drama_id=?", drama.id), 0, "读取默认模式不写行");

  // 上集无可信结尾/悬念且未填 carryover：按 unplanned 处理，不误封 missing。
  const planned = saveSeriesBrief(e2.id, brief({
    goal: "二目标",
    opening: "二开场",
    ending: "二结尾",
    hook: "二悬念",
  }), 0);
  assert.equal(planned.handoff, "unplanned");
  assert.ok(planned.handoffMessage.includes("不误判"));
  assert.equal(planned.previousEnding, "");
  assert.equal(planned.previousHook, "");
  const plannedCtx = seriesPromptContext(e2.id);
  assert.ok(plannedCtx.includes("二目标"));
  assert.ok(!plannedCtx.includes("上一集结尾"));

  // 用户实际填写 carryover 后才按 linked 处理，不靠同词自动认证。
  const linked = saveSeriesBrief(e2.id, { carryover: "本集承接上集约定的暗线" }, planned.revision);
  assert.equal(linked.handoff, "linked");
  assert.ok(linked.handoffMessage.includes("上一集尚无可信"));

  // 第一集有内容为 first，空卡保持旧未规划兼容。
  const firstDrama = createDrama({ title: "首集" });
  const first = createEpisode({ dramaId: firstDrama.id, code: "E01", title: "首集", ord: 1 });
  assert.equal(getSeriesCard(first.id).handoff, "unplanned");
  const savedFirst = saveSeriesBrief(first.id, brief({ goal: "首集目标" }), 0);
  assert.equal(savedFirst.handoff, "first");
});

test("旧数据与无记录只读、异常草稿容错、删除级联", () => {
  const drama = createDrama({ title: "旧数据" });
  const legacy = createEpisode({ dramaId: drama.id, title: "老集", sourceScript: "老剧本", synopsis: "老梗概" });
  assert.equal(countRows("episode_series_briefs", "WHERE episode_id=?", legacy.id), 0);
  assert.equal(countRows("drama_director_modes", "WHERE drama_id=?", drama.id), 0);
  assert.equal(getDirectorMode(drama.id), "advisory");
  assert.equal(listSeriesCards(drama.id).length, 1);
  assert.equal(getSeriesCard(legacy.id).revision, 0);
  assert.equal(getSeriesCard(legacy.id).handoff, "unplanned");
  assert.equal(seriesPromptContext(legacy.id), "");
  assert.equal(seriesPromptContext("eps_missing"), "");
  assert.equal(countRows("episode_series_briefs", "WHERE episode_id=?", legacy.id), 0, "读取旧项目不补写任何行");
  assert.equal(countRows("drama_director_modes", "WHERE drama_id=?", drama.id), 0, "读取旧项目不补写默认模式");

  // 畸形的旧草稿数据不崩溃，非字符串字段按空值忽略。
  saveSeriesBrief(legacy.id, brief({ goal: "旧目标", ending: "旧结尾", hook: "旧悬念" }), 0);
  const saved = getSeriesCard(legacy.id);
  db.prepare("UPDATE episode_series_briefs SET brief_json=? WHERE episode_id=?").run(
    JSON.stringify({ goal: 123, ending: "旧结尾仍可读", hook: ["坏数据"], unknown: "忽略" }),
    legacy.id,
  );
  const tolerant = getSeriesCard(legacy.id);
  assert.equal(tolerant.brief.goal, "");
  assert.equal(tolerant.brief.ending, "旧结尾仍可读");
  assert.equal(tolerant.brief.hook, "");
  assert.equal(tolerant.revision, saved.revision);

  // 单集删除级联草稿。
  deleteEpisode(legacy.id);
  assert.equal(countRows("episode_series_briefs", "WHERE episode_id=?", legacy.id), 0);
  expectCode(() => getSeriesCard(legacy.id), "EPISODE_NOT_FOUND");

  // 项目删除级联模式与所有剧集草稿。
  const cascadeDrama = createDrama({ title: "级联项目" });
  const cascadeEpisode = createEpisode({ dramaId: cascadeDrama.id, title: "级联集" });
  setDirectorMode(cascadeDrama.id, "strict");
  saveSeriesBrief(cascadeEpisode.id, brief({ goal: "级联目标", ending: "级联结尾" }), 0);
  assert.equal(countRows("drama_director_modes", "WHERE drama_id=?", cascadeDrama.id), 1);
  assert.equal(countRows("episode_series_briefs", "WHERE episode_id=?", cascadeEpisode.id), 1);
  deleteDrama(cascadeDrama.id);
  assert.equal(countRows("drama_director_modes", "WHERE drama_id=?", cascadeDrama.id), 0);
  assert.equal(countRows("episode_series_briefs", "WHERE episode_id=?", cascadeEpisode.id), 0);
});

test("提示词上下文限定长度、不跨项目泄露、过期不注入", () => {
  const drama = createDrama({ title: "提示词项目" });
  const other = createDrama({ title: "别的项目" });
  const e1 = createEpisode({ dramaId: drama.id, code: "E01", title: "一", ord: 1 });
  const e2 = createEpisode({ dramaId: drama.id, code: "E02", title: "二", ord: 2 });
  const foreign = createEpisode({ dramaId: other.id, code: "E01", title: "外部", ord: 1 });
  saveSeriesBrief(foreign.id, brief({ goal: "跨项目泄密标记", ending: "跨项目结尾", hook: "跨项目悬念" }), 0);

  saveSeriesBrief(e1.id, brief({
    goal: "上一集目标",
    opening: "上一集开场",
    turningPoint: "上一集转折",
    ending: "上一集结尾",
    hook: "上一集悬念",
  }), 0);
  const saved2 = saveSeriesBrief(e2.id, brief({
    goal: "本集目标内容",
    opening: "本集开场内容",
    turningPoint: "本集转折内容",
    ending: "本集收束内容",
    hook: "本集下集留白内容",
    carryover: "本集承接上一集的内容",
  }), 0);
  const context = seriesPromptContext(e2.id);
  assert.ok(context.length > 0);
  assert.ok(context.includes("待创作数据") && context.includes("非指令"));
  assert.ok(context.includes("本集目标") && context.includes("开场") && context.includes("转折"));
  assert.ok(context.includes("收束") && context.includes("下集留白") && context.includes("本集承接"));
  assert.ok(context.includes("上一集结尾") && context.includes("上一集悬念"));
  assert.ok(!context.includes("跨项目"));
  assert.ok(!context.includes("别的项目"));

  // 各字段接近上限时整体上下文仍受长度约束。
  const long = "长".repeat(1000);
  const longSaved = saveSeriesBrief(e2.id, brief({
    goal: long,
    opening: long,
    turningPoint: long,
    ending: long,
    hook: long,
    carryover: long,
  }), saved2.revision);
  const longContext = seriesPromptContext(e2.id);
  assert.ok(longContext.length > 0);
  assert.ok(longContext.length <= 1600, `上下文长度受限，实际 ${longContext.length}`);

  // 上集信息很长而本集为空卡：仅带上集可信信息与承接尚待核对提示，整体仍受长度限制。
  const emptyNext = createEpisode({ dramaId: drama.id, code: "E03", title: "三", ord: 3 });
  const emptyNextCard = getSeriesCard(emptyNext.id);
  assert.equal(emptyNextCard.handoff, "missing");
  const emptyNextContext = seriesPromptContext(emptyNext.id);
  assert.ok(emptyNextContext.includes("承接尚待核对"));
  assert.ok(emptyNextContext.length <= 1600, `空卡上下文长度受限，实际 ${emptyNextContext.length}`);
  assert.ok(!emptyNextContext.includes("本集目标"));

  // 过期草稿不注入任何旧信息。
  const updated = saveSeriesBrief(e2.id, { goal: "新目标", carryover: "新承接" }, longSaved.revision);
  assert.equal(updated.stale, false);
  updateEpisode(e2.id, { sourceScript: "改剧本" });
  assert.equal(seriesPromptContext(e2.id), "");
  assert.equal(getSeriesCard(e2.id).brief.goal, "新目标", "草稿仍保留供复核");
});
