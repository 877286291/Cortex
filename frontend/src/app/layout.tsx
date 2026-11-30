import type {Metadata} from "next";
import type {ReactNode} from "react";

import {CortexProvider} from "../lib/cortex-context";

import "./globals.css";

export const metadata: Metadata = {
  description: "基于 HeroUI Pro 构建的对话式聊天起步模板。",
  title: "HeroUI Pro - 聊天模板",
};

export default function RootLayout({children}: {children: ReactNode}) {
  return (
    <html suppressHydrationWarning className="bg-background text-foreground" lang="zh-CN">
      <body className="font-sans antialiased">
        <CortexProvider>{children}</CortexProvider>
      </body>
    </html>
  );
}
