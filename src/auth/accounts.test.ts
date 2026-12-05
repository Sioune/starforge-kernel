import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authenticate, createInvite, createSession, createUser, openAccountsDatabase, registerWithInvite,
  resolveSession, revokeSession, verifyPassword,
} from "./accounts.ts";

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), "starforge-accounts-"));
  const db = openAccountsDatabase(dir);
  return { db, dir, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("邀请码注册：只能用一次，邮箱不可重复，密码加盐哈希", () => {
  const { db, cleanup } = fresh();
  try {
    const code = createInvite(db, { role: "admin" });
    const user = registerWithInvite(db, { email: "A@Example.com", password: "password123", invite: code });
    assert.equal(user.email, "a@example.com");
    assert.equal(user.role, "admin");
    assert.equal(user.workspace, user.id, "默认工作区使用用户 id");
    assert.throws(() => registerWithInvite(db, { email: "b@example.com", password: "password123", invite: code }),
      /已被使用/);
    const second = createInvite(db, { role: "member" });
    assert.throws(() => registerWithInvite(db, { email: "a@example.com", password: "password123", invite: second }),
      /已注册/);
  } finally { cleanup(); }
});

test("密码校验：正确通过、错误拒绝、格式无效拒绝", () => {
  const { db, cleanup } = fresh();
  try {
    const code = createInvite(db);
    registerWithInvite(db, { email: "user@example.com", password: "correct-horse", invite: code });
    assert.ok(authenticate(db, "user@example.com", "correct-horse"));
    assert.equal(authenticate(db, "user@example.com", "wrong-password"), null);
    assert.equal(authenticate(db, "missing@example.com", "correct-horse"), null);
    assert.throws(() => createUser(db, { email: "short@example.com", password: "123" }), /至少 8 位/);
    assert.throws(() => createUser(db, { email: "bad-email", password: "password123" }), /邮箱格式/);
    const stored = db.prepare("SELECT password_hash FROM users WHERE email='user@example.com'").get() as { password_hash: string };
    assert.ok(stored.password_hash.startsWith("scrypt$"));
    assert.ok(!stored.password_hash.includes("correct-horse"));
    assert.equal(verifyPassword("correct-horse", stored.password_hash), true);
  } finally { cleanup(); }
});

test("会话：签发后可解析，注销后失效", () => {
  const { db, cleanup } = fresh();
  try {
    const code = createInvite(db);
    const user = registerWithInvite(db, { email: "s@example.com", password: "password123", invite: code });
    const session = createSession(db, user.id);
    assert.equal(resolveSession(db, session.token)?.id, user.id);
    revokeSession(db, session.token);
    assert.equal(resolveSession(db, session.token), null);
    assert.equal(resolveSession(db, "not-a-token"), null);
  } finally { cleanup(); }
});

test("过期邀请码不可用", () => {
  const { db, cleanup } = fresh();
  try {
    const code = createInvite(db, { expiresAt: new Date(Date.now() - 1000).toISOString() });
    assert.throws(() => registerWithInvite(db, { email: "late@example.com", password: "password123", invite: code }), /已过期/);
  } finally { cleanup(); }
});
