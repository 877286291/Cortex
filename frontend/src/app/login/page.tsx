import type {Metadata} from "next";

import {LoginPage} from "../../views/login-page";

export const metadata: Metadata = {
  description: "登录 Cortex，同步你的会话与隔离工作区。",
  title: "登录 · Cortex",
};

export default function LoginRoute() {
  return <LoginPage />;
}
