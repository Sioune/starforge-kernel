import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ControlRequestError,
  acceptableControlPassword,
  createControlClient,
  initialControlOrigin,
  NODE_AGENT_PILOT_DATA_DIR,
  nodeAgentEnvHint,
  type ControlAccount,
  type ControlClient,
  type ControlPairing,
} from "./control-client.ts";

type Mode = "register" | "login";

function errorText(error: unknown): string {
  if (error instanceof ControlRequestError) return error.message;
  return "控制面暂时不可达";
}

function errorCodeOf(error: unknown): string {
  return error instanceof ControlRequestError ? error.code : "";
}

function formatExpiry(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("zh-CN", { hour12: false });
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  return (
    <button
      type="button"
      onClick={() => {
        const write = navigator.clipboard?.writeText;
        if (!write) {
          setState("failed");
          return;
        }
        void write.call(navigator.clipboard, value).then(() => setState("done"), () => setState("failed"));
      }}
    >
      {state === "done" ? "已复制" : state === "failed" ? "请手动选择" : label}
    </button>
  );
}

export function ControlApp() {
  const clientRef = useRef<ControlClient | null>(null);
  if (!clientRef.current) clientRef.current = createControlClient();
  const client = clientRef.current;

  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState("");
  const [account, setAccount] = useState<ControlAccount | null>(null);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("register");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [formError, setFormError] = useState("");
  const [formCode, setFormCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [origin, setOrigin] = useState(() => initialControlOrigin(window.location.origin, window.location.search));
  const [pairing, setPairing] = useState<ControlPairing | null>(null);
  const [pairingError, setPairingError] = useState("");
  const [pairingNote, setPairingNote] = useState("");

  useEffect(() => {
    let cancelled = false;
    void client.current().then((next) => {
      if (!cancelled) setAccount(next);
    }, (error: unknown) => {
      if (cancelled) return;
      if (error instanceof ControlRequestError && error.status === 401) return;
      setBootError(errorText(error));
    }).finally(() => {
      if (!cancelled) setBooting(false);
    });
    return () => { cancelled = true; };
  }, [client]);

  function switchMode(next: Mode) {
    setMode(next);
    setFormError("");
    setFormCode("");
  }

  function signOutLocal() {
    setAccount(null);
    setExpiresAt(null);
    setPairing(null);
    setPairingNote("");
    setPairingError("");
    setPassword("");
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setFormError("");
    setFormCode("");
    const trimmed = email.trim();
    if (!trimmed || !password) {
      setFormError("请填写邮箱和密码");
      return;
    }
    if (!acceptableControlPassword(password)) {
      setFormError("密码需要 8 到 128 位，且不能包含空字符");
      return;
    }
    setBusy(true);
    try {
      const receipt = mode === "register"
        ? await client.register(trimmed, password)
        : await client.login(trimmed, password);
      setPassword("");
      setExpiresAt(receipt.session.expiresAt);
      try {
        setAccount(await client.current());
      } catch (error) {
        setAccount(receipt.account);
        setFormError(errorText(error));
      }
    } catch (error) {
      setFormCode(errorCodeOf(error));
      setFormError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function logout() {
    setBusy(true);
    setFormError("");
    try {
      await client.logout();
      signOutLocal();
    } catch (error) {
      if (client.token() === null) signOutLocal();
      setFormError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function createPairing(event: FormEvent) {
    event.preventDefault();
    setPairingError("");
    setPairingNote("");
    setBusy(true);
    try {
      const created = await client.createPairing(origin);
      setOrigin(created.origin);
      setPairing(created);
    } catch (error) {
      setPairingError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function revokePairing() {
    if (!pairing) return;
    if (!window.confirm("撤销后这个配对码立即作废。确定撤销？")) return;
    setBusy(true);
    setPairingError("");
    try {
      const id = pairing.id;
      await client.revokePairing(id);
      setPairing(null);
      setPairingNote(`已撤销 ${id}。需要时再生成一枚新的配对码。`);
    } catch (error) {
      setPairingError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="control-shell">
      <header>
        <p className="control-kicker">STARFORGE KERNEL</p>
        <h1>控制面</h1>
        <p className="control-sub">注册账户、查看当前身份，并签发节点一次性配对码。这里不打开制作工作台的任务和媒体。</p>
      </header>

      {booting ? <p className="control-note">正在读取当前身份…</p> : null}
      {bootError ? <p className="control-error" role="alert">{bootError}</p> : null}

      {!booting && !account ? (
        <section className="control-card">
          <div className="control-modes" role="tablist" aria-label="账户">
            <button type="button" role="tab" aria-selected={mode === "register"} onClick={() => switchMode("register")}>注册</button>
            <button type="button" role="tab" aria-selected={mode === "login"} onClick={() => switchMode("login")}>登录</button>
          </div>
          <form className="control-form" onSubmit={(event) => void submit(event)} noValidate>
            <label>
              邮箱
              <input
                data-control="email"
                type="email"
                autoComplete="username"
                autoCapitalize="off"
                spellCheck={false}
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
            </label>
            <label>
              密码
              <input
                data-control="password"
                type="password"
                autoComplete={mode === "register" ? "new-password" : "current-password"}
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
            {formError ? <p className="control-error" role="alert">{formError}</p> : null}
            <div className="control-actions">
              <button className="primary" data-control="submit" type="submit" disabled={busy}>
                {mode === "register" ? "注册并进入" : "登录"}
              </button>
              {formCode === "EMAIL_TAKEN" ? (
                <button type="button" onClick={() => switchMode("login")}>改用登录</button>
              ) : null}
            </div>
          </form>
          <p className="control-note">账户路由只在 KERNEL_CONTROL_AUTH=1 时打开。生产 8788 不要设置这项。登录失败和未打开是同一种「未授权」。</p>
        </section>
      ) : null}

      {account ? (
        <section className="control-card">
          <h2>当前身份</h2>
          <p className="control-note">来自 GET /api/v1/me。</p>
          <dl className="control-facts">
            <dt>邮箱</dt>
            <dd data-control="account-email">{account.email ?? "（无）"}</dd>
            <dt>用户</dt>
            <dd>{account.userId}</dd>
            <dt>租户</dt>
            <dd>{account.tenantId}</dd>
            <dt>身份</dt>
            <dd>{account.auth === "session" ? "账户会话" : "试点引导（已弃用）"}</dd>
            {expiresAt ? (
              <>
                <dt>会话至</dt>
                <dd>{formatExpiry(expiresAt)}</dd>
              </>
            ) : null}
          </dl>
          {formError ? <p className="control-error" role="alert">{formError}</p> : null}
          <div className="control-actions" style={{ marginTop: 14 }}>
            {account.auth === "session" ? (
              <button type="button" data-control="logout" onClick={() => void logout()} disabled={busy}>退出</button>
            ) : (
              <p className="control-note">试点引导令牌没有会话可撤销。</p>
            )}
          </div>
        </section>
      ) : null}

      {account ? (
        <section className="control-card">
          <h2>节点配对</h2>
          <p className="control-note">配对码只出现这一次，约 5 分钟内有效。贴进 KERNEL_CONTROL_PAIRING_CODE 后运行 npm.cmd run node:agent。凭证文件已经存在时，节点会忽略新的配对码。</p>
          <form className="control-stack" onSubmit={(event) => void createPairing(event)}>
            <label>
              控制面 origin
              <input
                data-control="origin"
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                value={origin}
                placeholder="http://127.0.0.1:8790"
                onChange={(event) => setOrigin(event.target.value)}
              />
            </label>
            <div className="control-actions">
              <button className="primary" data-control="create-pairing" type="submit" disabled={busy}>生成配对码</button>
            </div>
          </form>
          {pairingError ? <p className="control-error" role="alert">{pairingError}</p> : null}
          {pairingNote ? <p className="control-ok">{pairingNote}</p> : null}
          {pairing ? (
            <div className="control-stack" style={{ marginTop: 14 }}>
              <div>
                <div className="control-note">一次性配对码 · {pairing.id} · {formatExpiry(pairing.expiresAt)} 前有效 · {pairing.capabilities.join(", ")}</div>
                <div className="control-code" data-control="pairing-code" aria-live="polite">{pairing.code}</div>
              </div>
              <div className="control-actions">
                <CopyButton value={pairing.code} label="复制配对码" />
                <button className="danger" type="button" onClick={() => void revokePairing()} disabled={busy}>撤销此配对</button>
              </div>
              <div>
                <div className="control-note">在节点终端执行。数据目录按试点布局写成 <code>{NODE_AGENT_PILOT_DATA_DIR}</code>，凭证落在其中的 <code>node-agent\credential.json</code>。控制面若用了别的 KERNEL_DATA_DIR，改成同一个目录。PowerShell 直接粘贴；<code>npm.cmd</code> 不经过 <code>npm.ps1</code>，默认执行策略也能跑。bash 把 <code>$env:NAME = &apos;value&apos;</code> 换成 <code>export NAME=&apos;value&apos;</code>，并把 <code>npm.cmd</code> 换成 <code>npm</code>。</div>
                <pre className="control-hint" data-control="node-hint">{nodeAgentEnvHint(pairing.origin, pairing.code)}</pre>
                <div className="control-actions" style={{ marginTop: 8 }}>
                  <CopyButton value={nodeAgentEnvHint(pairing.origin, pairing.code)} label="复制启动命令" />
                </div>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      <p className="control-links"><a href="/">返回工作台</a></p>
    </main>
  );
}
