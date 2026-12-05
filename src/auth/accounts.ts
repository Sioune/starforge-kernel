/**
 * 账号与会话。
 *
 * - 账号库独立于内容库：`<DATA_DIR>/accounts.sqlite`，不随用户工作区隔离。
 * - 密码用 scrypt（N=16384,r=8,p=1）加盐存哈希，格式 `scrypt$N$r$p$salt$hash`。
 * - 会话令牌随机 32 字节，库里只存 sha256，明文只在登录响应里返回一次。
 * - 注册需要邀请码（管理员或首次启动时生成）。
 */
import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export type AccountDatabase = DatabaseSync;

export type UserRecord = {
  id: string;
  email: string;
  displayName: string;
  role: "admin" | "member";
  workspace: string;
  createdAt: string;
};

export type SessionRecord = { token: string; userId: string; expiresAt: string };

const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;

function ensureSchema(db: AccountDatabase): void {
  db.exec(`PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`);
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id            TEXT PRIMARY KEY,
      email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name  TEXT NOT NULL DEFAULT '',
      password_hash TEXT NOT NULL,
      role          TEXT NOT NULL DEFAULT 'member',
      workspace     TEXT NOT NULL DEFAULT '',
      created_at    TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      last_seen  TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS invites (
      code       TEXT PRIMARY KEY,
      role       TEXT NOT NULL DEFAULT 'member',
      created_by TEXT,
      created_at TEXT NOT NULL,
      used_by    TEXT,
      used_at    TEXT,
      expires_at TEXT
    );
  `);
}

export function openAccountsDatabase(dataDir: string): AccountDatabase {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, "accounts.sqlite"));
  ensureSchema(db);
  return db;
}

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("base64url");
  const hash = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString("base64url");
  return `scrypt$16384$8$1$${salt}$${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = String(stored ?? "").split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, salt, expected] = parts;
  try {
    const actual = scryptSync(password, salt!, 64, { N: Number(n), r: Number(r), p: Number(p) });
    const expectedBytes = Buffer.from(expected!, "base64url");
    return actual.length === expectedBytes.length && timingSafeEqual(actual, expectedBytes);
  } catch {
    return false;
  }
}

const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

export function normalizeEmail(email: string): string {
  return String(email ?? "").trim().toLowerCase();
}

export function validateCredentials(email: string, password: string): string | null {
  const normalized = normalizeEmail(email);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/u.test(normalized)) return "邮箱格式不正确";
  if (String(password ?? "").length < 8) return "密码至少 8 位";
  if (String(password ?? "").length > 200) return "密码过长";
  return null;
}

export function countUsers(db: AccountDatabase): number {
  return Number((db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n);
}

export function findUserByEmail(db: AccountDatabase, email: string): (UserRecord & { passwordHash: string }) | undefined {
  const row = db.prepare(`SELECT id, email, display_name, password_hash, role, workspace, created_at
    FROM users WHERE email = ? COLLATE NOCASE`).get(normalizeEmail(email)) as
    { id: string; email: string; display_name: string; password_hash: string; role: "admin" | "member"; workspace: string; created_at: string } | undefined;
  return row && { id: row.id, email: row.email, displayName: row.display_name, passwordHash: row.password_hash,
    role: row.role, workspace: row.workspace, createdAt: row.created_at };
}

export function findUserById(db: AccountDatabase, id: string): UserRecord | undefined {
  const row = db.prepare(`SELECT id, email, display_name, role, workspace, created_at FROM users WHERE id = ?`)
    .get(id) as { id: string; email: string; display_name: string; role: "admin" | "member"; workspace: string; created_at: string } | undefined;
  return row && { id: row.id, email: row.email, displayName: row.display_name, role: row.role,
    workspace: row.workspace, createdAt: row.created_at };
}

export type CreateUserInput = { email: string; password: string; displayName?: string; role?: "admin" | "member"; workspace?: string };

export function createUser(db: AccountDatabase, input: CreateUserInput): UserRecord {
  const invalid = validateCredentials(input.email, input.password);
  if (invalid) throw Object.assign(new Error(invalid), { code: "INVALID_CREDENTIALS" });
  const now = new Date().toISOString();
  const user: UserRecord = {
    id: `usr_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    email: normalizeEmail(input.email),
    displayName: String(input.displayName ?? "").trim() || normalizeEmail(input.email).split("@")[0]!,
    role: input.role ?? "member",
    workspace: input.workspace ?? "",
    createdAt: now,
  };
  db.prepare(`INSERT INTO users(id, email, display_name, password_hash, role, workspace, created_at)
    VALUES (?,?,?,?,?,?,?)`).run(user.id, user.email, user.displayName, hashPassword(input.password), user.role,
    user.workspace || user.id, user.createdAt);
  return { ...user, workspace: user.workspace || user.id };
}

export function authenticate(db: AccountDatabase, email: string, password: string): UserRecord | null {
  const user = findUserByEmail(db, email);
  if (!user || !verifyPassword(password, user.passwordHash)) return null;
  return { id: user.id, email: user.email, displayName: user.displayName, role: user.role, workspace: user.workspace, createdAt: user.createdAt };
}

export function createSession(db: AccountDatabase, userId: string): SessionRecord {
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS).toISOString();
  db.prepare(`INSERT INTO sessions(token_hash, user_id, created_at, expires_at, last_seen) VALUES (?,?,?,?,?)`)
    .run(tokenHash(token), userId, now.toISOString(), expiresAt, now.toISOString());
  return { token, userId, expiresAt };
}

export function resolveSession(db: AccountDatabase, token: string): UserRecord | null {
  const clean = String(token ?? "").trim();
  if (!clean || clean.length > 200) return null;
  const row = db.prepare(`SELECT user_id, expires_at FROM sessions WHERE token_hash = ?`).get(tokenHash(clean)) as
    { user_id: string; expires_at: string } | undefined;
  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) {
    db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash(clean));
    return null;
  }
  db.prepare("UPDATE sessions SET last_seen = ? WHERE token_hash = ?").run(new Date().toISOString(), tokenHash(clean));
  return findUserById(db, row.user_id) ?? null;
}

export function revokeSession(db: AccountDatabase, token: string): void {
  db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash(String(token ?? "").trim()));
}

export function revokeUserSessions(db: AccountDatabase, userId: string): void {
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
}

function randomInviteCode(): string {
  return randomBytes(9).toString("base64url").replaceAll("-", "").replaceAll("_", "").slice(0, 12).toUpperCase();
}

export function createInvite(db: AccountDatabase, input: { role?: "admin" | "member"; createdBy?: string; expiresAt?: string } = {}): string {
  const code = randomInviteCode();
  db.prepare(`INSERT INTO invites(code, role, created_by, created_at, expires_at) VALUES (?,?,?,?,?)`)
    .run(code, input.role ?? "member", input.createdBy ?? null, new Date().toISOString(), input.expiresAt ?? null);
  return code;
}

export type InviteRecord = { code: string; role: "admin" | "member"; usedBy: string | null; expiresAt: string | null };

export function findInvite(db: AccountDatabase, code: string): InviteRecord | undefined {
  const row = db.prepare("SELECT code, role, used_by, expires_at FROM invites WHERE code = ?")
    .get(String(code ?? "").trim().toUpperCase()) as { code: string; role: "admin" | "member"; used_by: string | null; expires_at: string | null } | undefined;
  return row && { code: row.code, role: row.role, usedBy: row.used_by, expiresAt: row.expires_at };
}

/** 消费邀请码并创建账号；邀请码只能用一次。 */
export function registerWithInvite(db: AccountDatabase, input: { email: string; password: string; displayName?: string; invite: string }): UserRecord {
  const invalid = validateCredentials(input.email, input.password);
  if (invalid) throw Object.assign(new Error(invalid), { code: "INVALID_CREDENTIALS" });
  const invite = findInvite(db, input.invite);
  if (!invite) throw Object.assign(new Error("邀请码无效"), { code: "INVITE_INVALID" });
  if (invite.usedBy) throw Object.assign(new Error("邀请码已被使用"), { code: "INVITE_USED" });
  if (invite.expiresAt && Date.parse(invite.expiresAt) <= Date.now())
    throw Object.assign(new Error("邀请码已过期"), { code: "INVITE_EXPIRED" });
  if (findUserByEmail(db, input.email)) throw Object.assign(new Error("该邮箱已注册"), { code: "EMAIL_TAKEN" });
  db.exec("BEGIN IMMEDIATE");
  try {
    // 第一个账号接管既有数据（默认工作区），之后的账号各自独立。
    const firstUser = countUsers(db) === 0;
    const user = createUser(db, { email: input.email, password: input.password, displayName: input.displayName,
      role: invite.role, workspace: firstUser ? "legacy" : undefined });
    const changed = db.prepare(`UPDATE invites SET used_by = ?, used_at = ? WHERE code = ? AND used_by IS NULL`)
      .run(user.id, new Date().toISOString(), invite.code);
    if (!Number(changed.changes)) throw Object.assign(new Error("邀请码已被使用"), { code: "INVITE_USED" });
    db.exec("COMMIT");
    return user;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** 首次启动没有任何账号时，生成一个管理员邀请码（只在日志里出现一次）。 */
export function ensureBootstrapInvite(db: AccountDatabase): string | null {
  if (countUsers(db) > 0) return null;
  const existing = db.prepare("SELECT code FROM invites WHERE created_by IS NULL AND used_by IS NULL LIMIT 1").get() as { code: string } | undefined;
  if (existing) return existing.code;
  return createInvite(db, { role: "admin" });
}

/** 对外返回的用户视图：不包含密码哈希与工作区内部键。 */
export function publicUserView(user: UserRecord): { id: string; email: string; displayName: string; role: string; createdAt: string } {
  return { id: user.id, email: user.email, displayName: user.displayName, role: user.role, createdAt: user.createdAt };
}
