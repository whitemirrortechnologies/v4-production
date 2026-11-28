import type { Metadata, Viewport } from "next";
import "@fontsource-variable/inter";
import "@fontsource-variable/plus-jakarta-sans";
import "./globals.css";
import { env, isSupabaseConfigured } from "@/lib/env";
import { getExamInfo } from "@/lib/catalog";
import { Toaster } from "@/components/toaster";
import { Motion } from "@/components/motion";
import { NavProgress } from "@/components/nav-progress";
import { Suspense } from "react";
import { connection } from "next/server";

export async function generateMetadata(): Promise<Metadata> {
  let label = "";
  if (isSupabaseConfigured) { try { label = (await getExamInfo()).label; } catch { /* database unreachable: keep generic */ } }
  return {
    metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000"),
    title: { default: `${env.siteName} — Learn. Practice. Test.`, template: `%s · ${env.siteName}` },
    description: `Courses, topic-wise practice and full-length mock tests${label ? ` for ${label}` : ""}.`,
    openGraph: { type: "website", siteName: env.siteName },
    twitter: { card: "summary_large_image" },
  };
}
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#050505",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // The Content-Security-Policy nonce (src/proxy.ts) exists only per request, so every page must render
  // on request rather than at build time. Cached catalog queries (src/lib/catalog.ts) keep this fast.
  await connection();
  return (
    <html lang="en">
      <body>
        {children}
        <Toaster />
        <Motion />
        <Suspense fallback={null}><NavProgress /></Suspense>
      </body>
    </html>
  );
}
