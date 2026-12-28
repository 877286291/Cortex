"use client";

import {CircleExclamation, Eye, EyeSlash} from "@gravity-ui/icons";
import {Button, Form, Input, Label} from "@heroui/react";
import Link from "next/link";
import {useRouter} from "next/navigation";
import {useCallback, useEffect, useState} from "react";
import type {FormEvent} from "react";

import {CortexMark} from "../components/cortex-mark";
import {ThemeSwitch} from "../components/theme-switch";
import {useCortex} from "../lib/cortex-context";

function firstLine(err: unknown): string {
  return err instanceof Error ? err.message.split("\n")[0] : "操作失败，请重试。";
}

const COPY = {
  login: {
    description: "登录后即可继续对话，访问你的工作区。",
    switchAction: "立即注册",
    switchTo: "register",
    switchText: "还没有账号？",
    submit: "登录",
    title: "欢迎回来",
  },
  register: {
    description: "注册后即可跨设备同步会话和工作区。",
    switchAction: "直接登录",
    switchTo: "login",
    switchText: "已有账号？",
    submit: "注册并登录",
    title: "创建你的账号",
  },
} as const;

const fieldClass =
  "h-13 w-full rounded-2xl border border-foreground/20 bg-transparent px-4 text-base shadow-none hover:border-foreground/40 focus:border-foreground";

export function LoginPage() {
  const router = useRouter();
  const {user, authReady, login, register} = useCortex();
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [passwordVisible, setPasswordVisible] = useState(false);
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
    setPasswordVisible(false);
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
    <main className="bg-background flex min-h-svh flex-col px-5 sm:px-8">
      <header className="flex items-center gap-3 py-4 sm:py-6">
        <div className="flex items-center gap-2 text-xl font-semibold tracking-tight">
          <CortexMark className="text-accent size-7 sm:size-8" />
          Cortex
        </div>
        <Link
          className="text-muted hover:text-foreground ml-auto rounded-md px-1 py-2 text-sm transition-colors"
          href="/"
        >
          返回应用
        </Link>
        <ThemeSwitch />
      </header>

      <section className="mx-auto my-auto w-full max-w-sm pt-8 pb-20 sm:pb-28">
        <h1 className="text-center text-3xl font-semibold tracking-tight">{COPY[mode].title}</h1>
        <p className="text-muted mt-3 text-center text-sm leading-6">{COPY[mode].description}</p>

        <Form
          className="mt-8 flex flex-col gap-5"
          onSubmit={(e) => void handleSubmit(e)}
        >
          <div className="flex flex-col gap-2">
            <Label htmlFor="login-username">用户名</Label>
            <Input
              id="login-username"
              className={fieldClass}
              autoComplete="username"
              placeholder={mode === "login" ? "输入用户名" : "例如 dev_001"}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
            />
          </div>

          {mode === "register" && (
            <div className="flex flex-col gap-2">
              <Label htmlFor="login-name">昵称（可选）</Label>
              <Input
                id="login-name"
                className={fieldClass}
                autoComplete="name"
                placeholder="例如 小明"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
          )}

          <div className="flex flex-col gap-2">
            <Label htmlFor="login-password">密码</Label>
            <div className="relative">
              <Input
                id="login-password"
                className={`${fieldClass} pr-12`}
                autoComplete={mode === "login" ? "current-password" : "new-password"}
                placeholder={mode === "login" ? "输入密码" : "至少 6 位"}
                type={passwordVisible ? "text" : "password"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
              <button
                type="button"
                aria-label={passwordVisible ? "隐藏密码" : "显示密码"}
                className="text-muted hover:text-foreground absolute top-1/2 right-1 grid size-11 -translate-y-1/2 cursor-pointer place-items-center rounded-full"
                onClick={() => setPasswordVisible((visible) => !visible)}
              >
                {passwordVisible ? <EyeSlash className="size-4" /> : <Eye className="size-4" />}
              </button>
            </div>
          </div>

          {error && (
            <p className="flex items-start gap-2 text-sm wrap-anywhere" role="alert">
              <CircleExclamation aria-hidden className="mt-0.5 size-4 shrink-0" />
              {error}
            </p>
          )}

          <Button
            className="mt-2 h-13 w-full rounded-full bg-accent text-base font-semibold text-accent-foreground hover:bg-[var(--cortex-action-hover)]"
            isPending={busy}
            type="submit"
          >
            {COPY[mode].submit}
          </Button>
        </Form>

        <div className="mt-6 flex items-center justify-center gap-1 text-sm">
          <span className="text-muted">{COPY[mode].switchText}</span>
          <button
            type="button"
            className="cursor-pointer rounded-md py-1 font-medium underline underline-offset-4 hover:opacity-70"
            onClick={() => switchMode(COPY[mode].switchTo)}
          >
            {COPY[mode].switchAction}
          </button>
        </div>
      </section>
    </main>
  );
}
