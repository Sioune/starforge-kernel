import { useEffect, useRef, useState } from "react";
import type { IdentityDecisionSubmission } from "../../src/assets/human-entity-decisions.ts";
import { api } from "./api.ts";
import { mediaUrl } from "./media-source.ts";
import { ErrorLine, ITEM_TYPE_LABEL, STATUS_LABEL, useAsync } from "./app-shared.tsx";

export function IdentityDecisionCard({ episodeId, shotId, refreshKey = "", onChanged }: {
  episodeId: string; shotId: string; refreshKey?: string; onChanged: () => void;
}) {
  const { data, error, reload } = useAsync(() => api.shotIdentityDecision(episodeId, shotId), [episodeId, shotId, refreshKey]);
  const card = data?.decision?.shotId === shotId ? data.decision : null;
  const [choices, setChoices] = useState<Record<string, { action: "confirm" | "replace"; itemIds: string[]; identitySignatures: string[] }>>({});
  const [busy, setBusy] = useState(false), [localError, setLocalError] = useState(""), [note, setNote] = useState("");
  const [quotes, setQuotes] = useState<Record<string, string>>({});
  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  useEffect(() => { setChoices({}); setQuotes({}); setLocalError(""); }, [card?.token]);
  const ready = card && card.questions.every(question => {
    const selected = choices[question.key];
    return (!question.quoteOptions || question.quoteOptions.includes(quotes[question.key]))
      && selected?.itemIds.length === question.requiredTypes.length && selected.itemIds.every((id,index)=>Boolean(id)
      && selected.identitySignatures[index]===question.assets.find(item=>item.id===id)?.identitySignature);
  });
  const submit = async () => {
    if (!card || !ready || busy) return;
    const body: IdentityDecisionSubmission = { token: card.token, choices: card.questions.map(question => ({ key: question.key, ...choices[question.key],
      ...(question.quoteOptions ? { quote: quotes[question.key] } : {}) })) };
    setBusy(true); setLocalError(""); setNote("");
    try {
      const result=await api.resolveShotIdentityDecision(episodeId, shotId, body);
      window.dispatchEvent(new Event("starforge:pipeline-changed"));
      if (!active.current) return;
      setNote(result.pending ? "选择已保存。后台检查点正在处理，结束后自动接回本镜重新核验，无需再次提交。"
        : "选择已保存，本镜已自动接回原检查点。系统将重新核验并完成后续资产准备和审核。");
      onChanged();
    } catch (e) {
      if (active.current) setLocalError(e instanceof Error ? e.message : String(e));
    } finally {
      // A failed/background refresh must never keep the write button locked.
      // The POST has a bounded timeout; refresh is a separate, abortable read.
      if (active.current) { setBusy(false); void reload(); }
    }
  };
  const savedNote = data?.handoff?.message;
  if (!card) return note || savedNote || localError || error ? <div>
    <ErrorLine text={localError || error} />{(note || savedNote) && <p role="status">{note || savedNote}</p>}
    {(localError || error) && <button disabled={busy} onClick={()=>{setLocalError("");void reload();}}>刷新卡片</button>}
  </div> : null;
  const sharedReason = card.questions.length > 1 && card.questions.every(question => question.reason === card.questions[0].reason)
    ? card.questions[0].reason : null;
  return <section className="identity-decision-card" aria-label={`${card.shotCode} 实体对应确认`}>
    <div className="between"><strong>{card.shotCode} {card.title} · 确认 {card.questions.length} 项对应关系</strong><span className="tag">需要你的决定</span></div>
    <p className="hint">先阅读具体疑问，再选择画面原文，核对人物归属、剧情用途和资产版本。保存后自动重新核验并接续本镜。</p>
    {sharedReason && <div className="identity-reason" aria-label="本次核验的具体原因">
      <strong>本次核验的具体原因</strong><p>{sharedReason}</p>
      <p className="hint">原报告合并说明了以下 {card.questions.length} 项挂载，未逐项标记结论。请按报告中的具体依据核对，资产已批准表示素材可用，实体对应关系仍需确认。</p>
    </div>}
    {card.questions.map((question, questionIndex) => {
      const selected = choices[question.key];
      const current = question.assets.filter(item => question.currentItemIds.includes(item.id));
      const replacements = selected?.action === "replace" ? question.assets.filter(item => selected.itemIds.includes(item.id)) : [];
      const quoteReady = !question.quoteOptions || question.quoteOptions.includes(quotes[question.key]);
      return <div className="identity-question" key={question.key}>
        <strong>{questionIndex + 1}. “{question.name}”在本镜对应哪段画面原文？</strong>
        {!sharedReason && <div className="identity-reason"><strong>需要核对的具体原因</strong><p>{question.reason}</p></div>}
        {question.quoteOptions ? <fieldset className="identity-passages" aria-label={`${question.name} 对应画面原文`} disabled={busy}>
          <legend>本镜画面原文 · 请选择实际出现这份资产的一段</legend>
          {question.quoteOptions.map((quote, index) => <label className={`identity-passage${quotes[question.key] === quote ? " selected" : ""}`} key={quote}>
            <input type="radio" name={`identity-quote-${card.checkpointId}-${question.key}`} value={quote}
              checked={quotes[question.key] === quote} aria-label={`${question.name} 原文 ${index + 1}`}
              onChange={() => setQuotes(previous => ({ ...previous, [question.key]: quote }))} />
            <span><small>原文 {index + 1}{quotes[question.key] === quote ? " · 已选择" : ""}</small><span>{quote}</span></span>
          </label>)}
        </fieldset> : <blockquote>{question.quote}</blockquote>}
        <p className="identity-asset-label">当前挂载资产 · 请与上方原文核对</p>
        <div className="identity-assets">{current.map(item => <a href={`#/asset/${item.id}`} key={item.id}>
          {item.previewUrl && <img src={mediaUrl(item.previewUrl)} alt={item.title} loading="lazy" />}
          <span>{item.title}{item.variant && ` · ${item.variant}`}<small>{STATUS_LABEL[item.status] ?? item.status} · 点击查看资产详情</small></span>
        </a>)}</div>
        <div className="row" style={{ flexWrap: "wrap" }}>
          <button className={selected?.action === "confirm" ? "primary sm" : "sm"} aria-pressed={selected?.action === "confirm"}
            disabled={busy || !quoteReady || !question.canConfirm} onClick={() => { setNote(""); setChoices(previous => ({ ...previous,
              [question.key]: { action: "confirm", itemIds: question.currentItemIds,
                identitySignatures: question.currentItemIds.map(id=>question.assets.find(item=>item.id===id)!.identitySignature) } })); }}>确认是同一实体</button>
          <button className={selected?.action === "replace" ? "primary sm" : "sm"} aria-pressed={selected?.action === "replace"}
            disabled={busy} onClick={() => { setNote(""); setChoices(previous => ({ ...previous,
              [question.key]: { action: "replace", itemIds: question.requiredTypes.map(() => ""), identitySignatures: question.requiredTypes.map(()=>"") } })); }}>选择正确资产</button>
        </div>
        {!quoteReady && <p className="hint">尚未选择画面原文。请选择后，再确认对应关系或选择替换资产。</p>}
        {question.previouslyConfirmed ? <p className="hint">这个身份已确认过。本次核验发现新的实质冲突，请查看原因，换选资产或修改分镜原文后再接续。</p>
          : !question.canConfirm && <p className="hint">原挂载版本不唯一，请直接选择需要的资产版本。</p>}
        {selected?.action === "replace" && question.requiredTypes.map((type, index) => <label className="identity-select" key={type}>
          {ITEM_TYPE_LABEL[type] ?? type}
          <select aria-label={`${question.name} ${ITEM_TYPE_LABEL[type] ?? type}`} disabled={busy} value={selected.itemIds[index] ?? ""}
            onChange={event => { const itemIds = [...selected.itemIds]; itemIds[index] = event.target.value;
              const identitySignatures=[...selected.identitySignatures];identitySignatures[index]=question.assets.find(item=>item.id===event.target.value)?.identitySignature??"";
              setChoices(previous => ({ ...previous, [question.key]: { action: "replace", itemIds, identitySignatures } })); }}>
            <option value="">请选择资产</option>
            {question.assets.filter(item => item.itemType === type).map(item => <option key={item.id} value={item.id}>
              {item.title}{item.variant && ` · ${item.variant}`} · {STATUS_LABEL[item.status] ?? item.status}
            </option>)}
          </select>
        </label>)}
        {replacements.length > 0 && <div><p className="identity-asset-label">已选替换资产</p>
          <div className="identity-assets">{replacements.map(item => <a href={`#/asset/${item.id}`} key={item.id}>
            {item.previewUrl && <img src={mediaUrl(item.previewUrl)} alt={item.title} loading="lazy" />}
            <span>{item.title}{item.variant && ` · ${item.variant}`}<small>{STATUS_LABEL[item.status] ?? item.status}</small></span>
          </a>)}</div></div>}
        {selected?.itemIds.some((id,index)=>Boolean(id) && selected.identitySignatures[index]!==question.assets.find(item=>item.id===id)?.identitySignature)
          && <p role="status">所选资产身份已更新，请重新选择后保存。</p>}
      </div>;
    })}
    <ErrorLine text={localError} />
    {note && <p role="status">{note}</p>}
    <div className="row" style={{ flexWrap: "wrap" }}>
      <button className="primary" disabled={!ready || busy} onClick={() => void submit()}>{busy ? "正在保存并接续…" : "保存选择并自动继续本镜"}</button>
      <button disabled={busy} onClick={() => { setChoices({}); setNote("已保留当前停点，其他独立镜头继续；你可以稍后回来决定。"); }}>暂不决定</button>
      <button disabled={busy} onClick={()=>{setLocalError("");void reload();}}>刷新卡片</button>
    </div>
    <p className="hint">没有对应原文时，可保留停点，修正本镜原文或移除误挂载后自动重新核验。身份选择只对本镜生效，图片质量审核和原预算继续执行。</p>
  </section>;
}
