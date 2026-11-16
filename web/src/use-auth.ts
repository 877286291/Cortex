import { useCallback, useEffect, useState } from 'react';
import * as api from './auth';

/**
 * Session state for the app. On mount it restores the cookie session; login /
 * register / logout mutate it. Re-renders the consumer on every change.
 */
export function useAuth() {
  const [user, setUser] = useState<api.UserInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    api.loadSession().then((u) => {
      if (!alive) return;
      setUser(u);
      setLoading(false);
    });
    const off = api.onAuthChange(setUser);
    return () => {
      alive = false;
      off();
    };
  }, []);

  const login = useCallback(async (username: string, password: string) => {
    setBusy(true);
    setError(null);
    try {
      await api.login({ username, password });
    } catch (e) {
      setError(e instanceof Error ? e.message : '登录失败');
      throw e;
    } finally {
      setBusy(false);
    }
  }, []);

  const register = useCallback(async (username: string, password: string, name?: string) => {
    setBusy(true);
    setError(null);
    try {
      await api.register({ username, password, name });
    } catch (e) {
      setError(e instanceof Error ? e.message : '注册失败');
      throw e;
    } finally {
      setBusy(false);
    }
  }, []);

  const logout = useCallback(async () => {
    await api.logout();
    setUser(null);
  }, []);

  return { user, loading, error, busy, login, register, logout };
}