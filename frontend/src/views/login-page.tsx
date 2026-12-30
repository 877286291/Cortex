"use client";

import {ArrowRight, CircleExclamation, Eye, EyeSlash, Lock, Person, Pencil} from "@gravity-ui/icons";
import {Button, Form, Input, Label} from "@heroui/react";
import Link from "next/link";
import {useRouter} from "next/navigation";
import {useCallback, useEffect, useState} from "react";
import type {FormEvent, ReactNode} from "react";

import {CortexMark} from "../components/cortex-mark";
import {ParticleWave} from "../components/particle-wave";
import {ThemeSwitch} from "../components/theme-switch";
import {useCortex} from "../lib/cortex-context";

function firstLine(err: unknown): string {
  return err instanceof Error ? err.message.split("\n")[0] : "操作失败，请重试。";
}

const COPY = {
  login: {
    switchAction: "立即注册",
    switchTo: "register",
    switchText: "还没有账号？",
    submit: "登录",
    title: "登录 Cortex",
  },
  register: {
    switchAction: "直接登录",
    switchTo: "login",
    switchText: "已有账号？",
    submit: "注册并登录",
    title: "创建 Cortex 账号",
  },
} as const;

function AccountField({id, label, icon: Icon, autoComplete, type = "text", value, onChange, children}: {
  id: string;
  label: string;
  icon: typeof Person;
  autoComplete: string;
  type?: "text" | "password";
  value: string;
  onChange: (value: string) => void;
  children?: ReactNode;
}) {
  return (
    <div className="cortex-account-field">
      <Icon aria-hidden className="pointer-events-none absolute left-4 size-4" />
      <Input
        id={id}
        type={type}
        autoComplete={autoComplete}
        placeholder=" "
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  );
}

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
    <main className="cortex-login">
      <ParticleWave cover />
      <header className="flex items-center justify-between px-6 py-5 sm:px-10 sm:py-8">
        <Link href="/" aria-label="返回 Cortex 应用" className="flex items-center gap-2 rounded-md text-2xl font-semibold tracking-tight text-white">
          <CortexMark className="size-8 text-white" />
          Cortex
        </Link>
        <ThemeSwitch />
      </header>

      <section aria-labelledby="account-title" className="cortex-account mx-auto my-auto w-full px-6 py-10">
        <div aria-hidden className="cortex-account-mark">
          <CortexMark className="size-8" />
        </div>
        <h1 id="account-title" className="cortex-display mt-5 text-center text-[26px]">
          {COPY[mode].title}
        </h1>

        <Form className="mt-8 flex flex-col gap-3.5" onSubmit={(e) => void handleSubmit(e)}>
          <AccountField
            id="login-username"
            label="用户名"
            icon={Person}
            autoComplete="username"
            value={username}
            onChange={setUsername}
          />
          {mode === "register" && (
            <AccountField
              id="login-name"
              label="昵称（可选）"
              icon={Pencil}
              autoComplete="nickname"
              value={name}
              onChange={setName}
            />
          )}
          <AccountField
            id="login-password"
            label={mode === "login" ? "密码" : "密码（至少 6 位）"}
            icon={Lock}
            autoComplete={mode === "login" ? "current-password" : "new-password"}
            type={passwordVisible ? "text" : "password"}
            value={password}
            onChange={setPassword}
          >
            <button
              type="button"
              aria-label={passwordVisible ? "隐藏密码" : "显示密码"}
              className="text-muted hover:text-foreground absolute right-1 grid size-11 cursor-pointer place-items-center rounded-lg"
              onClick={() => setPasswordVisible((visible) => !visible)}
            >
              {passwordVisible ? <EyeSlash className="size-4" /> : <Eye className="size-4" />}
            </button>
          </AccountField>

          {error && (
            <p className="text-danger flex items-start gap-2 text-sm wrap-anywhere" role="alert">
              <CircleExclamation aria-hidden className="mt-0.5 size-4 shrink-0" />
              {error}
            </p>
          )}

          <Button
            className="cortex-account-submit mt-2 h-12 w-full gap-2.5 rounded-xl text-[15px] font-medium"
            isPending={busy}
            type="submit"
          >
            {COPY[mode].submit}
            {!busy && <ArrowRight aria-hidden className="size-4" />}
          </Button>
        </Form>

        <div className="mt-5 flex items-center justify-center gap-1 text-sm">
          <span className="text-muted">{COPY[mode].switchText}</span>
          <button
            type="button"
            disabled={busy}
            className="text-foreground cursor-pointer rounded-md py-2 font-medium underline-offset-4 hover:underline"
            onClick={() => switchMode(COPY[mode].switchTo)}
          >
            {COPY[mode].switchAction}
          </button>
        </div>
      </section>
    </main>
  );
}
