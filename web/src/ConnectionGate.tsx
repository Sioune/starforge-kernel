import { useState } from "react";
import { storeToken } from "./runtime-config.ts";

/**
 * 外部页面首次连接本机内核时的令牌入口。
 * 页面托管在公网、执行仍在用户电脑上时，浏览器必须携带本机内核签发的令牌。
 */
export function ConnectionGate({ apiBase, onConnected }: { apiBase: string; onConnected: () => void }) {
  const [token, setToken] = useState("");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connect = async () => {
    const value = token.trim();
    if (!value) { setError("请先填入访问令牌"); return; }
    setChecking(true); setError(null);
    try {
      const response = await fetch(`${apiBase}/api/health`, {
        headers: { authorization: `Bearer ${value}` }, cache: "no-store",
      });
      if (response.status === 401) throw new Error("令牌不正确，或本机内核尚未启用 KERNEL_PUBLIC_TOKEN");
      if (!response.ok) throw new Error(`本机内核返回 ${response.status}`);
      storeToken(value);
      onConnected();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setChecking(false);
    }
  };

  return (
    <div style={{ minHeight: "100vh", display: "grid", placeItems: "center", background: "#08090c", color: "#e8e6e1", padding: 24 }}>
      <div style={{ width: "min(460px, 100%)", border: "1px solid #2a2c33", borderRadius: 14, padding: 28, background: "#101116" }}>
        <div style={{ fontSize: 12, letterSpacing: 2, color: "#8b8f98", marginBottom: 10 }}>STARFORGE KERNEL · 远程界面</div>
        <h1 style={{ fontSize: 22, margin: "0 0 8px" }}>连接执行机</h1>
        <p style={{ color: "#9a9ea7", fontSize: 13, lineHeight: 1.7, margin: "0 0 18px" }}>
          页面只是界面，生成、渲染与即梦提交都在你的电脑上执行。<br />
          执行机：<code style={{ color: "#d8b06a" }}>{apiBase}</code>
        </p>
        <input
          aria-label="访问令牌"
          type="password"
          value={token}
          placeholder="粘贴本机内核的 KERNEL_PUBLIC_TOKEN"
          onChange={(event) => setToken(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter") void connect(); }}
          style={{ width: "100%", boxSizing: "border-box", padding: "10px 12px", borderRadius: 8, border: "1px solid #33363d", background: "#0b0c10", color: "#e8e6e1", fontSize: 14 }}
        />
        {error && <div style={{ marginTop: 12, color: "#e07a6b", fontSize: 13 }}>{error}</div>}
        <button
          type="button"
          onClick={() => void connect()}
          disabled={checking}
          style={{ marginTop: 18, width: "100%", padding: "11px 0", borderRadius: 8, border: 0, background: "#d8b06a", color: "#141414", fontWeight: 600, fontSize: 14, cursor: checking ? "progress" : "pointer" }}
        >
          {checking ? "连接中…" : "保存并连接"}
        </button>
        <p style={{ marginTop: 16, color: "#6f737c", fontSize: 12, lineHeight: 1.6 }}>
          令牌可在执行机的 <code>production.env</code> 里设置：<code>KERNEL_PUBLIC_TOKEN=...</code>，只会保存在本浏览器。
        </p>
      </div>
    </div>
  );
}
