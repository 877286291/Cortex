import { useState, type FormEvent } from 'react';
import { Zap, Loader2 } from 'lucide-react';
import { useAuth } from './use-auth';

/**
 * Login / register screen. Shown instead of the workspace until the user has
 * a valid session. Neutral palette matching the rest of the app.
 */
export function AuthScreen() {
  const { login, register, error, busy } = useAuth();
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const err = localError ?? error;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (!username.trim() || !password) {
      setLocalError(mode === 'login' ? '请输入用户名和密码' : '请填写用户名和密码');
      return;
    }
    try {
      if (mode === 'login') await login(username.trim(), password);
      else await register(username.trim(), password, name.trim() || undefined);
    } catch {
      /* error surfaced via state */
    }
  };

  const field =
    'w-full h-11 px-3.5 rounded-lg border border-line-soft bg-surface text-[14px] text-ink placeholder:text-ink-faint focus:outline-none focus:border-primary transition-colors';
  const label = 'block text-[13px] text-ink-soft mb-1.5';

  return (
    <div className="h-full w-full flex items-center justify-center bg-surface px-6">
      <div className="w-full max-w-[380px] flex flex-col">
        <div className="flex flex-col items-center mb-8">
          <div className="h-11 w-11 rounded-2xl bg-primary flex items-center justify-center mb-3">
            <Zap className="w-5 h-5 text-primary-fg" fill="currentColor" />
          </div>
          <h1 className="font-display text-[22px] font-bold text-ink tracking-tight">Cortex</h1>
          <p className="mt-1 text-[13px] text-ink-soft">
            {mode === 'login' ? '登录你的工作空间' : '创建你的工作空间'}
          </p>
        </div>

        <form onSubmit={submit} className="flex flex-col gap-3.5">
          {mode === 'register' && (
            <div>
              <label className={label}>显示名称（可选）</label>
              <input className={field} value={name} onChange={(e) => setName(e.target.value)} placeholder="Aurora" autoComplete="nickname" />
            </div>
          )}
          <div>
            <label className={label}>用户名</label>
            <input
              className={field}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="2-32 位字母/数字"
              autoComplete="username"
              autoFocus
            />
          </div>
          <div>
            <label className={label}>密码</label>
            <input
              type="password"
              className={field}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="至少 6 位"
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
            />
          </div>

          {err && <p className="text-[13px] text-err">{err}</p>}

          <button
            type="submit"
            disabled={busy}
            className="h-11 rounded-lg bg-primary text-primary-fg text-[14px] font-medium hover:opacity-90 disabled:opacity-60 transition-opacity flex items-center justify-center gap-2"
          >
            {busy && <Loader2 className="w-4 h-4 animate-spin" />}
            {mode === 'login' ? '登录' : '注册并进入'}
          </button>
        </form>

        <div className="mt-5 text-center text-[13px] text-ink-soft">
          {mode === 'login' ? (
            <>
              还没有账号？{' '}
              <button
                type="button"
                className="text-primary font-medium hover:underline"
                onClick={() => {
                  setMode('register');
                  setLocalError(null);
                }}
              >
                注册
              </button>
            </>
          ) : (
            <>
              已有账号？{' '}
              <button
                type="button"
                className="text-primary font-medium hover:underline"
                onClick={() => {
                  setMode('login');
                  setLocalError(null);
                }}
              >
                登录
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}