import { useState } from "react";
import { storeSession } from "./runtime-config.ts";
import { requestAuthHeaders } from "./api.ts";

type Mode = "login" | "register";

const field: React.CSSProperties = { width: "100%", boxSizing: "border-box", padding: "10px 12px", borderRadius: 8,
  border: "1px solid #33363d", background: "#0b0c10", color: "#e8e6e1", fontSize: 14, marginTop: 6 };
const label: React.CSSProperties = { display: "block", marginTop: 14, color: "#9a9ea7", fontSize: 12, letterSpacing: 1 };

/** 登录 / 邀请码注册。成功后保存会话并刷新进入工作台。 */
export function AuthScreen({ requireAuth, bootstrapInvite, onSignedIn }: {
  requireAuth: boolean; bootstrapInvite: string | null; onSignedIn: () => void;
}) {
  const [mode, setMode] = useState<Mode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [invite, setInvite] = useState(bootstrapInvite ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true); setError(null);
    try {
      const endpoint = mode === "login" ? "/api/auth/login" : "/api/auth/register";
      const body = mode === "login" ? { email, password } : { email, password, displayName, invite };
      const response = await fetch(endpoint, { method: "POST", headers: requestAuthHeaders({ "content-type": "application/json" }), body: JSON.stringify(body) });
      const payload = await response.json().catch(() => null) as { ok?: boolean; token?: string; error?: { message?: string } } | null;
      if (!response.ok || !payload?.token) throw new Error(payload?.error?.message ?? `请求失败 ${response.status}`);
      storeSession(payload.token);
      onSignedIn();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", background: "#08090c", color: "#e8e6e1", padding: 24 }}>
      <div style={{ width: "min(420px, 100%)", border: "1px solid #2a2c33", borderRadius: 14, padding: 28, background: "#101116" }}>
        <div style={{ fontSize: 12, letterSpacing: 2, color: "#8b8f98" }}>STARFORGE KERNEL</div>
        <h1 style={{ fontSize: 22, margin: "10px 0 4px" }}>星火内核</h1>
        <p style={{ color: "#9a9ea7", fontSize: 13, margin: "0 0 6px" }}>
          {requireAuth ? "每个账号拥有独立工作区，项目、素材与任务互不可见。" : "当前未开启强制登录，注册后即可使用独立工作区。"}
        </p>
        <div style={{ display: "flex", gap: 8, marginTop: 16 }}>
          {(["login", "register"] as Mode[]).map(item => (
            <button key={item} type="button" onClick={() => { setMode(item); setError(null); }}
              style={{ flex: 1, padding: "8px 0", borderRadius: 8, cursor: "pointer", fontSize: 13,
                border: mode === item ? "1px solid #d8b06a" : "1px solid #2a2c33",
                background: mode === item ? "rgba(216,176,106,.12)" : "transparent", color: mode === item ? "#d8b06a" : "#9a9ea7" }}>
              {item === "login" ? "登录" : "邀请码注册"}
            </button>
          ))}
        </div>
        <label style={label}>邮箱<input style={field} value={email} autoComplete="username"
          onChange={event => setEmail(event.target.value)} /></label>
        <label style={label}>密码<input style={field} type="password" value={password} autoComplete={mode === "login" ? "current-password" : "new-password"}
          onChange={event => setPassword(event.target.value)} /></label>
        {mode === "register" && (
          <>
            <label style={label}>昵称（可选）<input style={field} value={displayName} onChange={event => setDisplayName(event.target.value)} /></label>
            <label style={label}>邀请码<input style={field} value={invite} onChange={event => setInvite(event.target.value.toUpperCase())} /></label>
          </>
        )}
        {error && <div style={{ marginTop: 12, color: "#e07a6b", fontSize: 13 }}>{error}</div>}
        <button type="button" disabled={busy} onClick={() => void submit()}
          style={{ marginTop: 20, width: "100%", padding: "11px 0", borderRadius: 8, border: 0, fontWeight: 600, fontSize: 14,
            background: "#d8b06a", color: "#141414", cursor: busy ? "progress" : "pointer" }}>
          {busy ? "处理中…" : mode === "login" ? "登录" : "注册并进入"}
        </button>
        {mode === "login" && !bootstrapInvite && (
          <p style={{ marginTop: 14, color: "#6f737c", fontSize: 12, lineHeight: 1.6 }}>
            没有账号？向管理员索要邀请码后在这里注册。
          </p>
        )}
        {mode === "register" && bootstrapInvite && (
          <p style={{ marginTop: 14, color: "#8b8f98", fontSize: 12, lineHeight: 1.6 }}>
            首次使用：已为你填入管理员邀请码，注册后即为管理员。
          </p>
        )}
      </div>
    </div>
  );
}
