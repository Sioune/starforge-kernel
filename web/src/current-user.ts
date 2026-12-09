/**
 * 当前登录账号（角色判断用）：/auth/me 只请求一次，页面各处共享同一份结果。
 */
import { useEffect, useState } from "react";
import { requestAuthHeaders } from "./api.ts";

export type CurrentUser = {
  id: string;
  email: string;
  displayName?: string | null;
  role: "admin" | "member" | string;
  createdAt?: string;
};

let cached: CurrentUser | null = null;
let pending: Promise<CurrentUser | null> | null = null;

async function loadCurrentUser(): Promise<CurrentUser | null> {
  if (cached) return cached;
  if (!pending) {
    pending = fetch("/api/auth/me", { headers: requestAuthHeaders() })
      .then(async (response) => {
        if (!response.ok) return null;
        const body = await response.json();
        return (body?.user as CurrentUser | undefined) ?? null;
      })
      .catch(() => null)
      .finally(() => { pending = null; });
  }
  const user = await pending;
  cached = user;
  return user;
}

export function useCurrentUser(): { user: CurrentUser | null; loading: boolean } {
  const [user, setUser] = useState<CurrentUser | null>(cached);
  const [loading, setLoading] = useState(!cached);

  useEffect(() => {
    if (cached) { setUser(cached); setLoading(false); return; }
    let cancelled = false;
    void loadCurrentUser().then((resolved) => {
      if (cancelled) return;
      setUser(resolved);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, []);

  return { user, loading };
}

export function isAdmin(user: CurrentUser | null): boolean {
  return user?.role === "admin";
}
