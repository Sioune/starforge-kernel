import assert from "node:assert/strict";
import test from "node:test";
import { localTokenRequestAllowed, originAllowed, protectedApiPath, resolvePublicAccess, tokenMatches } from "./public-access.ts";

test("未配置令牌时完全关闭，行为与本机直连一致", () => {
  assert.equal(resolvePublicAccess({}), null);
  assert.equal(resolvePublicAccess({ KERNEL_PUBLIC_TOKEN: "   " }), null);
});

test("配置令牌后默认允许任意页面来源（由令牌把关）", () => {
  const config = resolvePublicAccess({ KERNEL_PUBLIC_TOKEN: "abc123" });
  assert.deepEqual(config, { token: "abc123", origins: ["*"] });
});

test("来源白名单：同源放行、白名单放行、其它 403", () => {
  const config = resolvePublicAccess({ KERNEL_PUBLIC_TOKEN: "t", KERNEL_PUBLIC_ORIGINS: "https://ui.example.com, https://alt.example.com" })!;
  assert.equal(originAllowed("", config.origins), true);
  assert.equal(originAllowed("https://ui.example.com", config.origins), true);
  assert.equal(originAllowed("https://alt.example.com", config.origins), true);
  assert.equal(originAllowed("https://evil.example.com", config.origins), false);
});

test("令牌比较支持 Bearer 与自定义头，大小写与长度不同都拒绝", () => {
  assert.equal(tokenMatches({ authorization: "Bearer secret-token" }, "secret-token"), true);
  assert.equal(tokenMatches({ authorization: "bearer secret-token" }, "secret-token"), true);
  assert.equal(tokenMatches({ "x-starforge-token": "secret-token" }, "secret-token"), true);
  assert.equal(tokenMatches({ authorization: "Bearer secret-tokeN" }, "secret-token"), false);
  assert.equal(tokenMatches({ authorization: "Bearer wrong" }, "secret-token"), false);
  assert.equal(tokenMatches({}, "secret-token"), false);
});

test("健康检查可匿名，其余接口必须带令牌", () => {
  assert.equal(protectedApiPath("/api/health", "GET"), false);
  assert.equal(protectedApiPath("/api/health/", "GET"), false);
  assert.equal(protectedApiPath("/api/dramas", "GET"), true);
  assert.equal(protectedApiPath("/api/episodes/eps_1", "POST"), true);
  assert.equal(protectedApiPath("/api/health", "POST"), true);
  assert.equal(protectedApiPath("/api/dramas", "OPTIONS"), false);
  assert.equal(protectedApiPath("/api/local-token", "GET"), false);
  // 即梦结果回调自带任务随机令牌，不能被内核令牌挡住
  assert.equal(protectedApiPath("/api/browser-automation/jimeng/tasks/job_1/result-callback", "POST"), false);
  assert.equal(protectedApiPath("/api/browser-automation/jimeng/tasks/job_1/heartbeat", "POST"), true);
});

test("只有回环地址的本机页面能取本地令牌", () => {
  assert.equal(localTokenRequestAllowed("127.0.0.1:8788", ""), true);
  assert.equal(localTokenRequestAllowed("127.0.0.1:8788", "http://127.0.0.1:8788"), true);
  assert.equal(localTokenRequestAllowed("localhost:8788", "http://localhost:8788"), true);
  assert.equal(localTokenRequestAllowed("[::1]:8788", null), true);
  // 隧道域名 / 外部页面来源一律拒绝
  assert.equal(localTokenRequestAllowed("random.trycloudflare.com", ""), false);
  assert.equal(localTokenRequestAllowed("random.trycloudflare.com", "https://ui.pages.dev"), false);
  assert.equal(localTokenRequestAllowed("127.0.0.1:8788", "https://ui.pages.dev"), false);
});
