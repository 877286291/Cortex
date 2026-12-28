import type {Metadata} from "next";
import type {ReactNode} from "react";

import {CortexProvider} from "../lib/cortex-context";

import "./globals.css";

export const metadata: Metadata = {
  description: "对话式 AI 助手，在隔离工作区中执行命令、读写文件、联网搜索。",
  title: "Cortex",
};

// Set HeroUI's theme before first paint, including on the login route.
const initialTheme = `(() => {
  let value;
  try { value = localStorage.getItem("cortex-theme"); } catch {}
  const theme = value === "dark" || value === "light" ? value : "system";
  const root = document.documentElement;
  root.dataset.appearance = theme;
  root.classList.toggle("dark", theme === "dark" ||
    (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches));
})();`;

export default function RootLayout({children}: {children: ReactNode}) {
  return (
    <html suppressHydrationWarning className="bg-background text-foreground" lang="zh-CN">
      <head>
        <script dangerouslySetInnerHTML={{__html: initialTheme}} />
      </head>
      <body className="font-sans antialiased">
        <CortexProvider>{children}</CortexProvider>
      </body>
    </html>
  );
}
