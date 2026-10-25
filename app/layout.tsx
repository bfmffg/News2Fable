import type { Metadata } from "next";
import { Providers } from "@/components/Providers";
import "./globals.css";

/**
 * 字体说明：这里刻意不用 next/font/google。
 * 之前用 Noto_Sans_SC / Noto_Serif_SC，会在「首次编译首页」时去 fonts.gstatic.com
 * 下载中文字体包；国内网络下这一步会长时间挂住，表现为 next dev 一直停在
 * "Compiling / ..."、浏览器白屏（但 /api/* 正常，因为 API 路由不经过 layout）。
 * 现在改成系统字体栈（见 globals.css 的 --font-sans / --font-serif），零网络依赖。
 * 如果以后想换回思源字体，请用 next/font/local 把字体文件放进项目再引用。
 */

export const metadata: Metadata = {
  title: "News2Fable · 新闻变成童话",
  description: "输入新闻 URL 或正文，先抽取关键事实，再生成保真度可控的童话、寓言或幽默日报。优先本地 GGUF。",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="zh-CN">
      <body className="font-sans">
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
