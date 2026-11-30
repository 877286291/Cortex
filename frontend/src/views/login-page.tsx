"use client";

import {Check, Cpu, File} from "@gravity-ui/icons";
import {Button, Form, Input, Label} from "@heroui/react";
import Link from "next/link";
import {useRouter} from "next/navigation";
import {useCallback, useEffect, useState} from "react";
import type {FormEvent} from "react";

import {useCortex} from "../lib/cortex-context";

function firstLine(err: unknown): string {
  return err instanceof Error ? err.message.split("\n")[0] : "操作失败，请重试。";
}

const COPY = {
  login: {
    description: "登录以同步你的会话与隔离工作区。",
    switchAction: "立即注册",
    switchTo: "register",
    switchText: "还没有账号？",
    submit: "登录",
    title: "欢迎回来",
  },
  register: {
    description: "注册后，会话与隔离工作区将跨设备同步。",
    switchAction: "直接登录",
    switchTo: "login",
    switchText: "已有账号？",
    submit: "注册并登录",
    title: "创建你的账号",
  },
} as const;

function BrandMark() {
  return (
    <div className="flex items-center gap-2.5">
      <div className="bg-accent/15 text-accent flex size-9 items-center justify-center rounded-xl ring-1 ring-accent/20">
        <Cpu className="size-5" />
      </div>
      <span className="text-foreground text-lg font-semibold tracking-tight">Cortex</span>
    </div>
  );
}

/** A small mock of a real Cortex conversation, used on the brand panel. */
function ProductPreview() {
  return (
    <div className="w-full rounded-2xl border border-border/60 bg-surface p-4 shadow-xl shadow-black/5 dark:shadow-black/30">
      <div className="flex flex-col gap-3">
        <div className="ml-auto w-fit max-w-[85%] rounded-2xl rounded-br-md bg-foreground px-3.5 py-2 text-sm text-background">
          帮我总结 report.pdf 的要点
        </div>
        <div className="flex flex-col items-start gap-2">
          <span className="text-muted inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-surface-secondary px-2.5 py-1 text-xs">
            <File className="size-3.5" />
            读取 report.pdf
            <Check className="text-success size-3.5" />
          </span>
          <p className="text-foreground text-sm leading-relaxed">
            已解析 24 页，核心结论 3 条，摘要写入 uploads/summary.md
          </p>
        </div>
        <div aria-hidden="true" className="flex items-center gap-1 pl-1 pt-0.5">
          {[0, 1, 2].map((i) => (
            <span
              key={i}
              className="bg-muted size-1.5 animate-pulse rounded-full"
              style={{animationDelay: `${i * 150}ms`}}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

export function LoginPage() {
  const router = useRouter();
  const {user, authReady, login, register} = useCortex();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Where to land after a successful (or already active) sign-in: the
  // ?from= path the proxy left behind, else the new-chat page.
  const redirectTarget = useCallback(() => {
    const from = new URLSearchParams(window.location.search).get("from") ?? "";
    return from.startsWith("/") && !from.startsWith("//") ? from : "/new";
  }, []);

  // Already signed in — bounce back into the app.
  useEffect(() => {
    if (authReady && user) router.replace(redirectTarget());
  }, [authReady, user, router, redirectTarget]);

  const resetFields = useCallback(() => {
    setUsername("");
    setPassword("");
    setName("");
  }, []);

  const switchMode = useCallback((next: "login" | "register") => {
    setMode(next);
    setError(null);
  }, []);

  const handleSubmit = useCallback(
    async (e: FormEvent) => {
      e.preventDefault();
      if (busy) return;
      setBusy(true);
      setError(null);
      try {
        if (mode === "login") {
          await login(username.trim(), password);
        } else {
          await register(username.trim(), password, name.trim());
        }
        resetFields();
        router.replace(redirectTarget());
      } catch (err) {
        setError(firstLine(err));
      } finally {
        setBusy(false);
      }
    },
    [busy, mode, username, password, name, login, register, resetFields, router, redirectTarget],
  );

  // Signed-in users bounce to the app; everyone else (including the brief
  // window before /auth/me resolves) sees the login form immediately.
  if (user) {
    return (
      <div className="text-muted flex min-h-svh items-center justify-center text-sm">
        <span className="animate-pulse">正在跳转…</span>
      </div>
    );
  }

  return (
    <div className="flex min-h-svh">
      {/* ── Brand panel (desktop) ─────────────────────────────────────── */}
      <div className="bg-surface-secondary relative hidden w-[44%] flex-col justify-between overflow-hidden border-r border-border/60 p-10 lg:flex">
        <div className="animate-rise-in relative">
          <BrandMark />
        </div>

        <div className="animate-rise-in relative flex flex-col items-start" style={{animationDelay: "80ms"}}>
          <h2 className="text-foreground text-3xl leading-snug font-semibold tracking-tight">
            在隔离工作区里，
            <br />
            与你的 AI 搭档共事
          </h2>
          <p className="text-muted mt-4 max-w-[36ch] text-sm leading-relaxed">
            执行命令、读写文件、联网搜索——每一步操作都清晰可见、可追溯。
          </p>
          <div className="mt-6 w-full">
            <ProductPreview />
          </div>
        </div>

        <p className="text-muted relative text-xs">© 2026 Cortex · 会话与数据仅属于你</p>
      </div>

      {/* ── Auth panel ────────────────────────────────────────────────── */}
      <div className="relative flex min-h-svh flex-1 flex-col items-center justify-center px-4 py-10">
        <Link
          aria-label="返回应用"
          className="text-muted hover:text-foreground absolute top-5 right-5 inline-flex items-center gap-1.5 text-sm transition-colors"
          href="/"
        >
          返回应用
        </Link>

        <div className="relative flex w-full max-w-sm flex-col">
          <div className="animate-rise-in mb-10 flex justify-center lg:hidden">
            <BrandMark />
          </div>

          <div className="animate-rise-in mb-8" style={{animationDelay: "60ms"}}>
            <h1 className="text-foreground text-2xl font-semibold tracking-tight">
              {COPY[mode].title}
            </h1>
            <p className="text-muted mt-2 text-sm">{COPY[mode].description}</p>
          </div>

          {/* The label column auto-sizes to the longest label of the current
              mode (用户名 in login, 昵称（可选） in register), so inputs always
              share one left edge without dead space. */}
          <Form
            className="animate-rise-in grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-4"
            style={{animationDelay: "120ms"}}
            onSubmit={(e) => void handleSubmit(e)}
          >
            <Label htmlFor="login-username">用户名</Label>
            <Input
              id="login-username"
              autoComplete="username"
              placeholder="例如 dev_001"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />

            {mode === "register" ? (
              <>
                <Label htmlFor="login-name">昵称（可选）</Label>
                <Input
                  id="login-name"
                  autoComplete="name"
                  placeholder="例如 小明"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </>
            ) : null}

            <Label htmlFor="login-password">密码</Label>
            <Input
              id="login-password"
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              placeholder="至少 6 位"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />

            {error ? (
              <p
                className="text-danger animate-shake-x col-start-2 text-sm"
                key={error}
                role="alert"
              >
                {error}
              </p>
            ) : null}

            <Button className="col-span-2 w-full" isPending={busy} type="submit">
              {COPY[mode].submit}
            </Button>
          </Form>

          <div
            className="animate-rise-in mt-6 flex items-center justify-center gap-1 text-sm"
            style={{animationDelay: "180ms"}}
          >
            <span className="text-muted">{COPY[mode].switchText}</span>
            <button
              type="button"
              className="text-foreground hover:text-accent cursor-pointer font-medium transition-colors"
              onClick={() => switchMode(COPY[mode].switchTo)}
            >
              {COPY[mode].switchAction}
            </button>
          </div>

          <p
            className="text-muted animate-rise-in mt-8 text-center text-xs leading-relaxed"
            style={{animationDelay: "240ms"}}
          >
            登录是必须的——登录后可跨设备同步会话与隔离工作区。
          </p>
        </div>
      </div>
    </div>
  );
}
