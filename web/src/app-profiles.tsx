import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type CostCurrencyAmount, type CostGroup, type CostMetrics, type Profile, type ReferenceHostConfig } from "./api.ts";
import { useAsync, ErrorLine } from "./app-shared.tsx";
import { createDraftReadFence } from "./draft-read-fence.ts";

export type TestState = { ok: boolean; message: string; note?: string } | null;

export function formatMicros(micros: number, currency: string): string {
  const amount = micros / 1_000_000;
  try {
    return new Intl.NumberFormat("zh-CN", {
      style: "currency", currency, maximumFractionDigits: amount < 10 ? 2 : 0,
    }).format(amount);
  } catch {
    return `${amount.toFixed(amount < 10 ? 2 : 0)} ${currency}`;
  }
}

export function costAmounts(amounts: CostCurrencyAmount[], key: keyof Omit<CostCurrencyAmount, "currency"> = "committedMicros") {
  if (amounts.length === 0) return "未计价";
  return amounts.map((amount) => formatMicros(amount[key], amount.currency)).join(" + ");
}

export function CostMetric({ group, compact = false }: { group: CostMetrics | CostGroup; compact?: boolean }) {
  return (
    <div className="cost-metric">
      {"label" in group && <strong>{group.label}</strong>}
      <span className="cost-number">{costAmounts(group.amounts)}</span>
      <span className="hint">{group.jobs} 个任务 · 成功 {group.succeededJobs} · 失败 {group.failedJobs}</span>
      {!compact && (group.activeJobs > 0 || group.queuedJobs > 0) && (
        <span className="hint">进行中 {group.activeJobs} · 排队 {group.queuedJobs}</span>
      )}
      {group.unpricedJobs > 0 && <span className="hint">{group.unpricedJobs} 个本地/未定价任务未计入</span>}
    </div>
  );
}

export function CostSummaryCard() {
  const { data, error, loading, reload } = useAsync(() => api.costs(), []);
  const summary = data?.summary;
  return (
    <div className="card cost-card">
      <div className="between">
        <div>
          <h2 style={{ margin: 0 }}>成本估算</h2>
          <p className="hint" style={{ marginBottom: 0 }}>来自任务创建时保存的供应商价格快照；是预算估算，不是供应商实际账单。</p>
        </div>
        <button className="ghost" disabled={loading} onClick={reload}>{loading ? "刷新中…" : "刷新"}</button>
      </div>
      <ErrorLine text={error} />
      {summary && (
        <>
          <div className="cost-overview">
            <CostMetric group={summary.overall} />
            <div className="cost-split">
              <span>成功已估：{costAmounts(summary.overall.amounts, "succeededMicros")}</span>
              {summary.overall.failedJobs > 0 && <span>失败可能消耗：{costAmounts(summary.overall.amounts, "failedMicros")}</span>}
              {(summary.overall.activeJobs > 0 || summary.overall.queuedJobs > 0) && <span>待执行预估：{costAmounts(summary.overall.amounts, "activeMicros")}</span>}
            </div>
          </div>
          {summary.byCapability.length > 0 && (
            <div className="cost-grid">
              {summary.byCapability.map((group) => <CostMetric key={group.key} group={group} compact />)}
            </div>
          )}
          {summary.byProfile.length > 0 && (
            <details className="cost-details">
              <summary>按供应商组合查看（{summary.byProfile.length}）</summary>
              <div className="cost-profile-list">
                {summary.byProfile.map((group) => <CostMetric key={group.key} group={group} compact />)}
              </div>
            </details>
          )}
        </>
      )}
    </div>
  );
}

export function ProfileEditor({ profile, onSaved }: { profile: Profile; onSaved: () => void }) {
  const draftFence = useMemo(() => createDraftReadFence<"label" | "priority" | "config" | "secret">(), [profile.id, profile.adapter]);
  useEffect(() => { draftFence.open(); return () => draftFence.close(); }, [draftFence]);
  const fields = profile.configFields ?? [];
  const [label, setLabel] = useState(profile.label);
  const [priority, setPriority] = useState(String(profile.priority));
  const [config, setConfig] = useState<Record<string, string>>({});
  const [secret, setSecret] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [manualModel, setManualModel] = useState(false);
  const [test, setTest] = useState<TestState>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const f of fields) {
      const v = profile.config[f.key];
      next[f.key] = v === undefined || v === null ? "" : String(v);
    }
    if (draftFence.pristine("config")) setConfig(next);
    if (draftFence.pristine("label")) setLabel(profile.label);
    if (draftFence.pristine("priority")) setPriority(String(profile.priority));
    if (draftFence.pristine("secret")) setSecret("");
    setModels([]);
    setTest(null);
    // 注意：这里不清空 note。保存后会触发重新加载，若在此清空，
    // 「已保存」提示会立刻消失，用户会以为没保存成功。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftFence, profile.id, profile.adapter, JSON.stringify(profile.config), profile.label, profile.priority]);

  const health = profile.health;
  const usable = health?.ok ?? false;

  /** 模型下拉候选：测试取回的 + 适配器默认建议 + 当前值 */
  const modelOptions = useMemo(() => {
    const set = new Set<string>();
    for (const m of models) set.add(m);
    for (const m of profile.modelSuggestions ?? []) set.add(m);
    const current = config.model;
    if (current) set.add(current);
    return [...set];
  }, [models, profile.modelSuggestions, config.model]);

  /** 组装当前表单对应的 config */
  const buildConfig = useCallback(() => {
    const next: Record<string, unknown> = { ...profile.config };
    for (const f of fields) {
      const raw = (config[f.key] ?? "").trim();
      if (!raw) { delete next[f.key]; continue; }
      next[f.key] = f.kind === "number" ? Number(raw) : raw;
    }
    return next;
  }, [config, fields, profile.config]);

  const runTest = async () => {
    const submitted = draftFence.captureWrite(["config", "secret"]);
    setBusy("test"); setError(""); setTest(null); setNote("");
    try {
      const res = await api.testConnection({
        adapter: profile.adapter,
        profileId: profile.id,
        capability: profile.capability,
        config: buildConfig(),
        secret: secret.trim() || undefined,
      });
      if (!draftFence.isActiveWrite(submitted)) return;
      if (!draftFence.isCurrentWrite(submitted)) { setNote("配置已修改，本次连接测试对应旧配置，请重新测试。"); return; }
      const r = res.result;
      if (r.ok) {
        setModels(r.models);
        setTest({
          ok: true,
          message: r.models.length ? `连接正常，取回 ${r.models.length} 个模型` : "连接正常",
          note: r.note,
        });
      } else {
        setTest({ ok: false, message: r.error?.message ?? "连接失败" });
      }
    } catch (e) {
      if (draftFence.isActiveWrite(submitted)) {
        if (draftFence.isCurrentWrite(submitted)) setTest({ ok: false, message: e instanceof Error ? e.message : String(e) });
        else setNote("配置已修改，本次连接测试对应旧配置，请重新测试。");
      }
    } finally {
      if (draftFence.isActiveWrite(submitted)) setBusy("");
    }
  };

  const saveAll = async () => {
    const submitted = draftFence.captureWrite(["label", "priority", "config", "secret"]);
    const submittedSecret = secret.trim(), secretToken = submitted[3];
    setBusy("save"); setError(""); setNote("");
    try {
      const patch: Partial<Profile> = {
        label: label.trim() || profile.label,
        priority: Number(priority) || profile.priority,
        config: buildConfig(),
      };
      await api.updateProfile(profile.id, patch);
      if (!draftFence.isActiveWrite(submitted)) return;
      // The profile and secret are separate commands. An edited/cleared secret
      // or a departed editor no longer authorizes the second command.
      if (submittedSecret && draftFence.canApply(secretToken)) await api.setProfileSecret(profile.id, submittedSecret);
      if (!draftFence.isActiveWrite(submitted)) return;
      if (draftFence.canApply(secretToken)) setSecret("");
      setNote(draftFence.isCurrentWrite(submitted) ? "已保存" : "已保存提交时的供应商配置；保存期间的新修改已保留，尚未保存。新的密钥输入未自动提交。");
      onSaved();
    } catch (e) {
      if (draftFence.isActiveWrite(submitted)) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (draftFence.isActiveWrite(submitted)) setBusy("");
    }
  };

  const saveSecretOnly = async () => {
    if (busy || !secret.trim()) return;
    const submitted = draftFence.captureWrite(["secret"]);
    setBusy("secret"); setError(""); setNote("");
    try {
      await api.setProfileSecret(profile.id, secret.trim());
      if (!draftFence.isActiveWrite(submitted)) return;
      const current = draftFence.isCurrentWrite(submitted);
      if (current) setSecret("");
      setNote(current ? "密钥已保存到本地库" : "已保存提交时的密钥；保存期间的新输入已保留，尚未保存。");
      onSaved();
    } catch (e) {
      if (draftFence.isActiveWrite(submitted)) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (draftFence.isActiveWrite(submitted)) setBusy("");
    }
  };

  const clearSecret = async () => {
    const submitted = draftFence.captureWrite(["secret"]);
    setBusy("secret"); setError(""); setNote("");
    try {
      await api.clearProfileSecret(profile.id);
      if (!draftFence.isActiveWrite(submitted)) return;
      setNote("密钥已清除");
      onSaved();
    } catch (e) {
      if (draftFence.isActiveWrite(submitted)) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (draftFence.isActiveWrite(submitted)) setBusy("");
    }
  };

  const setEnabled = async (enabled: boolean) => {
    setBusy("toggle"); setError("");
    try { await api.updateProfile(profile.id, { enabled }); onSaved(); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const setDefault = async () => {
    setBusy("toggle"); setError(""); setNote("");
    try {
      await api.updateProfile(profile.id, { priority: 1, enabled: true });
      setNote("已设为默认模式（优先级 1）");
      onSaved();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const duplicate = async () => {
    setBusy("dup"); setError(""); setNote("");
    try {
      const created = await api.createProfile({
        label: `${profile.label} 副本`,
        capability: profile.capability,
        adapter: profile.adapter,
        enabled: true,
        priority: profile.priority + 1,
        config: buildConfig(),
        secretRef: profile.secretRef,
        transfer: profile.transfer,
        features: profile.features,
        pricing: profile.pricing,
      });
      setNote(`已另存为新模式「${created.profile.label}」，可改名后保存`);
      onSaved();
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };

  const remove = async () => {
    const accepted = window.confirm(
      `确定删除配置方案「${profile.label}」？\n\n删除后不会在服务重启时自动恢复；已经创建的历史任务保留当时的配置快照，不受影响。`,
    );
    if (!accepted) return;
    setBusy("delete"); setError(""); setNote("");
    try {
      await api.deleteProfile(profile.id);
      // 当前浏览器若把它记成了某个工作流的默认通路，一并清掉陈旧选择。
      try {
        const staleKeys: string[] = [];
        for (let index = 0; index < localStorage.length; index += 1) {
          const key = localStorage.key(index);
          if (key?.startsWith("kernel.engine.") && localStorage.getItem(key) === profile.id) staleKeys.push(key);
        }
        staleKeys.forEach((key) => localStorage.removeItem(key));
      } catch { /* 浏览器禁用存储时无需额外处理 */ }
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy("");
    }
  };

  return (
    <div className={`card profile${profile.enabled ? " enabled" : ""}`} data-profile-id={profile.id}>
      <div className="between">
        <input aria-label="组合名称" value={label} onChange={(e) => { draftFence.changed("label"); setNote(""); setLabel(e.target.value); }}
          style={{ fontWeight: 600, maxWidth: 260 }} />
        <span style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <span className={`tag ${usable ? "ok" : "warn"}`}>{usable ? "可执行" : "未配置"}</span>
          <button className="ghost" style={{ padding: "2px 9px", fontSize: 12 }}
            disabled={busy !== ""} onClick={() => void setEnabled(!profile.enabled)}>
            {profile.enabled ? "停用" : "启用"}
          </button>
        </span>
      </div>

      {!usable && health?.problems.length ? (
        <p className="hint" style={{ color: "#e5b567" }}>{health.problems.join("；")}</p>
      ) : null}

      {profile.secretRef && (
        <div style={{ marginTop: 12 }}>
          <label className="mono" style={{ fontSize: 12 }}>密钥（{profile.secretRef}）</label>
          <div className="row" style={{ marginTop: 5 }}>
            <input aria-label="密钥" type="password" value={secret} autoComplete="off"
              placeholder={health?.secretSet ? `已设置 ${health.secretHint} · 输入新值可覆盖` : "粘贴密钥"}
              onChange={(e) => { draftFence.changed("secret"); setNote(""); setSecret(e.target.value); }}
              onKeyDown={(e) => { if (e.key === "Enter") void saveSecretOnly(); }} />
            <button disabled={busy !== "" || !secret.trim()} onClick={() => void saveSecretOnly()}>只存密钥</button>
            {health?.secretSet && (
              <button disabled={busy !== ""} onClick={() => void clearSecret()}>清除</button>
            )}
          </div>
          {health?.secretSet && (
            <p className="hint" style={{ color: "#3ecf8e" }}>
              已设置 {health.secretHint} · 来源：当前账号的本地库
            </p>
          )}
        </div>
      )}

      {fields.length > 0 && (
        <div style={{ marginTop: 14 }}>
          <div className="between">
            <label className="mono" style={{ fontSize: 12 }}>接入配置</label>
            <div className="row">
              <button disabled={busy !== ""} onClick={() => void runTest()}>
                {busy === "test" ? "测试中…" : "测试连接"}
              </button>
              <button className="primary" disabled={busy !== ""} onClick={() => void saveAll()}>
                {busy === "save" ? "保存中…" : "保存"}
              </button>
            </div>
          </div>

          {test && (
            <p className="hint" style={{ color: test.ok ? "#3ecf8e" : "#ef6b6b", marginTop: 6 }}>
              {test.ok ? "✓ " : "✕ "}{test.message}{test.note ? ` · ${test.note}` : ""}
            </p>
          )}

          <div className="grid cols-2" style={{ marginTop: 8 }}>
            {fields.map((f) => {
              const isModel = f.key === "model";
              return (
                <div key={f.key}>
                  <div className="between" style={{ marginBottom: 3 }}>
                    <span className="hint">{f.label}</span>
                    {isModel && modelOptions.length > 0 && (
                      <button className="ghost" style={{ padding: "0 6px", fontSize: 11 }}
                        onClick={() => setManualModel((v) => !v)}>
                        {manualModel ? "用下拉" : "手动输入"}
                      </button>
                    )}
                  </div>
                  {f.kind === "select" && f.options?.length ? (
                    <select aria-label={f.label} value={config[f.key] ?? ""}
                      onChange={(e) => { draftFence.changed("config"); setNote(""); setConfig((prev) => ({ ...prev, [f.key]: e.target.value })); }}>
                      {f.options.map((option) => (
                        <option key={option.value} value={option.value}>{option.label}</option>
                      ))}
                    </select>
                  ) : isModel && modelOptions.length > 0 && !manualModel ? (
                    <select aria-label={f.label} value={config[f.key] ?? ""}
                      onChange={(e) => { draftFence.changed("config"); setNote(""); setConfig((prev) => ({ ...prev, [f.key]: e.target.value })); }}>
                      <option value="">（未选择）</option>
                      {modelOptions.map((m) => <option key={m} value={m}>{m}</option>)}
                    </select>
                  ) : (
                    <input aria-label={f.label} type={f.kind === "number" ? "number" : "text"}
                      value={config[f.key] ?? ""} placeholder={f.placeholder}
                      onChange={(e) => { draftFence.changed("config"); setNote(""); setConfig((prev) => ({ ...prev, [f.key]: e.target.value })); }} />
                  )}
                  {f.help && <p className="hint" style={{ marginTop: 3 }}>{f.help}</p>}
                </div>
              );
            })}
          </div>
        </div>
      )}

      <div className="row" style={{ marginTop: 12, flexWrap: "wrap" }}>
        <label className="hint" style={{ display: "flex", alignItems: "center", gap: 6 }}>
          优先级
          <input value={priority} onChange={(e) => { draftFence.changed("priority"); setNote(""); setPriority(e.target.value); }}
            style={{ width: 70, padding: "5px 8px" }} />
        </label>
        <button className="ghost" disabled={busy !== ""} onClick={() => void setDefault()}>设为默认模式</button>
        <button className="ghost" disabled={busy !== ""} onClick={() => void duplicate()}>另存为新模式</button>
        <button className="job-cancel-action" disabled={busy !== ""} onClick={() => void remove()}>
          {busy === "delete" ? "删除中…" : "删除方案"}
        </button>
      </div>

      <dl className="kv">
        <dt>适配器</dt><dd className="mono">{profile.adapter}</dd>
        <dt>外发内容</dt><dd>{profile.transfer.dataClasses.length ? profile.transfer.dataClasses.join("、") : "不外发"}</dd>
        <dt>传输形态</dt><dd className="mono">{profile.transfer.payloadShape}</dd>
        {profile.transfer.note && (<><dt>说明</dt><dd>{profile.transfer.note}</dd></>)}
      </dl>

      {note && <p className="hint" style={{ color: "#3ecf8e" }}>{note}</p>}
      <ErrorLine text={error} />
    </div>
  );
}

export function ReferenceHostCard() {
  const draftFence = useMemo(() => createDraftReadFence<"config">(), []);
  useEffect(() => { draftFence.open(); return () => draftFence.close(); }, [draftFence]);
  const { data, reload } = useAsync(() => api.referenceHost(), []);
  const [config, setConfig] = useState<ReferenceHostConfig>({ adapter: "tmpfiles" });
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (data?.config && draftFence.pristine("config")) setConfig(data.config);
  }, [data, draftFence]);
  const changeConfig = (value: ReferenceHostConfig) => { draftFence.changed("config"); setNote(""); setConfig(value); };

  const save = async () => {
    const submitted = draftFence.captureWrite(["config"]);
    setBusy("save"); setError(""); setNote("");
    try {
      await api.saveReferenceHost(config);
      if (!draftFence.isActiveWrite(submitted)) return;
      setNote(draftFence.isCurrentWrite(submitted) ? "已保存" : "已保存提交时的图床配置；保存期间的新修改已保留，尚未保存。");
      reload();
    } catch (e) { if (draftFence.isActiveWrite(submitted)) setError(e instanceof Error ? e.message : String(e)); }
    finally { if (draftFence.isActiveWrite(submitted)) setBusy(""); }
  };

  const probe = async () => {
    const submitted = draftFence.captureWrite(["config"]);
    setBusy("probe"); setError(""); setNote("");
    try {
      await api.saveReferenceHost(config);
      if (!draftFence.isActiveWrite(submitted)) return;
      if (!draftFence.isCurrentWrite(submitted)) { setNote("已保存提交时的图床配置；新修改尚未保存，未按旧回执继续自检。"); reload(); return; }
      const res = await api.probeReferenceHost();
      if (!draftFence.isActiveWrite(submitted)) return;
      if (!draftFence.isCurrentWrite(submitted)) { setNote("图床配置已修改，本次自检对应旧配置，请保存后重新自检。"); return; }
      if (res.result.ok) {
        setNote(`外链可用：${res.result.provider} · ${res.result.url}`);
        reload();
      } else {
        setError(`外链不可用：${res.result.error?.message ?? "未知错误"}`);
      }
    } catch (e) { if (draftFence.isActiveWrite(submitted)) setError(e instanceof Error ? e.message : String(e)); }
    finally { if (draftFence.isActiveWrite(submitted)) setBusy(""); }
  };

  return (
    <div className="card" style={{ borderColor: "#3d4453" }}>
      <div className="between">
        <h2 style={{ margin: 0 }}>参考图外链（图床）</h2>
        <span className="tag accent">图生图必需</span>
      </div>
      <p className="hint" style={{ marginTop: 6 }}>
        部分生图/改图接口只接受<strong>公网可访问</strong>的图片地址。挂载在本机的参考图会先经由这里
        变成公网直链，再提交给模型。同一个文件只上传一次。
      </p>
      <p className="hint" style={{ marginTop: 4 }}>
        <strong>推荐用自建图床</strong>：文件存在你自己的磁盘上，经 Cloudflare 隧道暴露，
        不会被供应商的下载器限流（免费图床被限流是实际踩过的坑）。
        先 <code>npm run tunnel</code>，再回来点「自检」。
      </p>
      <div className="grid cols-2" style={{ marginTop: 10 }}>
        <div>
          <div className="hint" style={{ marginBottom: 3 }}>提供商</div>
          <select aria-label="图床提供商" value={config.adapter}
            onChange={(e) => changeConfig({ ...config, adapter: e.target.value as ReferenceHostConfig["adapter"] })}>
            <option value="self">自建图床（内核自己托管，最稳，推荐）</option>
            <option value="auto">自动切换免费图床（uguu → x0 → tmpfiles）</option>
            <option value="tmpfiles">tmpfiles.org（约 1 小时有效）</option>
            <option value="uguu">uguu.se（约 3 小时有效）</option>
            <option value="x0">x0.at</option>
            <option value="custom">自定义图床（POST 上传，返回 URL）</option>
            <option value="none">关闭（只接受已给好的公网 URL）</option>
          </select>
        </div>
        {config.adapter === "self" && (
          <div>
            <div className="hint" style={{ marginBottom: 3 }}>公网访问地址</div>
            <input aria-label="公网访问地址" value={config.publicBaseUrl ?? ""} placeholder="https://xxxx.trycloudflare.com"
              onChange={(e) => changeConfig({ ...config, publicBaseUrl: e.target.value })} />
            <p className="hint" style={{ marginTop: 3 }}>
              跑 <code>npm run tunnel</code> 会自动建立隧道并填好这里
            </p>
          </div>
        )}
        {config.adapter === "custom" && (
          <>
            <div>
              <div className="hint" style={{ marginBottom: 3 }}>上传地址</div>
              <input aria-label="上传地址" value={config.customEndpoint ?? ""} placeholder="https://your-host.com/upload"
                onChange={(e) => changeConfig({ ...config, customEndpoint: e.target.value })} />
            </div>
            <div>
              <div className="hint" style={{ marginBottom: 3 }}>表单字段名</div>
              <input aria-label="表单字段名" value={config.customField ?? ""} placeholder="file"
                onChange={(e) => changeConfig({ ...config, customField: e.target.value })} />
            </div>
          </>
        )}
      </div>
      <div className="row" style={{ marginTop: 12 }}>
        <button className="primary" disabled={busy !== ""} onClick={() => void save()}>
          {busy === "save" ? "保存中…" : "保存"}
        </button>
        <button disabled={busy !== "" || config.adapter === "none"} onClick={() => void probe()}>
          {busy === "probe" ? "自检中…" : "自检"}
        </button>
      </div>
      {note && <p className="hint" style={{ color: "#3ecf8e", wordBreak: "break-all" }}>{note}</p>}
      <ErrorLine text={error} />
    </div>
  );
}

export function ProfilesView() {
  const { data, error, reload } = useAsync(() => api.profiles(), []);
  const [showCreate, setShowCreate] = useState(false);
  const [adapterList, setAdapterList] = useState<Array<{ id: string; label: string; capability: string }>>([]);
  const [createCapability, setCreateCapability] = useState("text");
  const [createAdapter, setCreateAdapter] = useState("");
  const [createLabel, setCreateLabel] = useState("");
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState("");

  useEffect(() => {
    void api.adapters().then((response) => {
      setAdapterList(response.adapters);
      setCreateAdapter((current) => current || response.adapters.find((item) => item.capability === "text")?.id || "");
    }).catch(() => undefined);
  }, []);

  const capabilities = Array.from(new Set(adapterList.map((item) => item.capability)));
  const adaptersForCapability = adapterList.filter((item) => item.capability === createCapability);

  async function createProfileFromForm() {
    if (!createAdapter || createBusy) return;
    setCreateBusy(true); setCreateError("");
    try {
      const adapter = adaptersForCapability.find((item) => item.id === createAdapter);
      await api.createProfile({
        label: createLabel.trim() || adapter?.label || "新组合",
        capability: createCapability,
        adapter: createAdapter,
        enabled: true,
        priority: 50,
        config: {},
      });
      setShowCreate(false); setCreateLabel("");
      reload();
    } catch (cause) {
      setCreateError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCreateBusy(false);
    }
  }

  async function quickAddCodex(capability: "text" | "image") {
    if (createBusy) return;
    setCreateBusy(true); setCreateError("");
    try {
      await api.createProfile({
        label: capability === "text" ? "本机 Codex（无需密钥）" : "本机 Codex 生图（无需密钥）",
        capability,
        adapter: capability === "text" ? "codex-agent" : "codex-image-agent",
        enabled: true,
        priority: 5,
        config: {},
      });
      reload();
    } catch (cause) {
      setCreateError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCreateBusy(false);
    }
  }
  const byCapability = useMemo(() => {
    const map = new Map<string, Profile[]>();
    for (const p of data?.profiles ?? []) {
      const list = map.get(p.capability) ?? [];
      list.push(p);
      map.set(p.capability, list);
    }
    return map;
  }, [data]);

  const label: Record<string, string> = { text: "文本", image: "生图", video: "生视频", voice: "配音" };

  return (
    <>
      <h1>供应商组合</h1>
      <p className="sub">
        填好地址和密钥后点「测试连接」可以验证并拉取模型列表；保存下来就是一组固化模式，
        以后直接选用，不用再重填。同能力域可以存多组，优先级小的会被自动选中。
      </p>
      <div className="create-panel" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", margin: "12px 0" }}>
        <button className="primary" disabled={createBusy} onClick={() => setShowCreate((value) => !value)}>新增组合</button>
        <button className="ghost" disabled={createBusy} onClick={() => void quickAddCodex("text")}>添加本机 Codex（无需密钥）</button>
        <button className="ghost" disabled={createBusy} onClick={() => void quickAddCodex("image")}>添加本机 Codex 生图</button>
        <small style={{ color: "var(--muted)" }}>每个账号的组合与密钥只属于自己；非管理员也可以用自己的组合（含本机 Codex）工作。</small>
      </div>
      {createError && <ErrorLine text={createError} />}
      {showCreate && (
        <div className="create-panel" style={{ display: "flex", gap: 10, alignItems: "flex-end", flexWrap: "wrap", padding: "12px 14px", border: "1px solid rgba(255,255,255,.10)", borderRadius: 10, marginBottom: 14 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ fontSize: 11, color: "var(--muted)" }}>能力域</span>
            <select value={createCapability} onChange={(event) => {
              const next = event.target.value;
              setCreateCapability(next);
              setCreateAdapter(adapterList.find((item) => item.capability === next)?.id ?? "");
            }}>
              {(capabilities.length ? capabilities : ["text", "image", "video", "voice"]).map((capability) => (
                <option key={capability} value={capability}>{label[capability] ?? capability}</option>
              ))}
            </select>
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 220 }}>
            <span style={{ fontSize: 11, color: "var(--muted)" }}>适配器</span>
            <select value={createAdapter} onChange={(event) => setCreateAdapter(event.target.value)}>
              {adaptersForCapability.map((adapter) => (
                <option key={adapter.id} value={adapter.id}>{adapter.label}（{adapter.id}）</option>
              ))}
            </select>
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 200, flex: 1 }}>
            <span style={{ fontSize: 11, color: "var(--muted)" }}>名称</span>
            <input value={createLabel} placeholder={adaptersForCapability.find((item) => item.id === createAdapter)?.label ?? "组合名称"}
              onChange={(event) => setCreateLabel(event.target.value)} />
          </label>
          <button className="primary" disabled={!createAdapter || createBusy} onClick={() => void createProfileFromForm()}>
            {createBusy ? "创建中…" : "创建"}
          </button>
          <button className="ghost" disabled={createBusy} onClick={() => setShowCreate(false)}>取消</button>
        </div>
      )}
      {(data?.profiles?.length ?? 0) === 0 && !showCreate && (
        <p className="hint">这个账号还没有任何组合：点「新增组合」自己配置，或点「添加本机 Codex」直接使用本机 Codex（不需要密钥）。</p>
      )}
      <ErrorLine text={error} />
      <CostSummaryCard />
      <ReferenceHostCard />
      {[...byCapability.entries()].map(([capability, profiles]) => (
        <div key={capability}>
          <h2>{label[capability] ?? capability}</h2>
          <div className="grid cols-2">
            {profiles.map((p) => <ProfileEditor key={p.id} profile={p} onSaved={reload} />)}
          </div>
        </div>
      ))}
    </>
  );
}
