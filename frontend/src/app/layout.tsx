import type {Metadata} from "next";
import type {ReactNode} from "react";

import {CortexProvider} from "../lib/cortex-context";

import "./globals.css";

export const metadata: Metadata = {
  description: "对话式 AI 助手，在隔离工作区中执行命令、读写文件、联网搜索。",
  title: "Cortex",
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
