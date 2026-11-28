import Link from "next/link";
import { requireStaff } from "@/lib/auth";
import { env } from "@/lib/env";
import { Logo } from "@/components/logo";
import { AdminNav } from "@/components/admin-nav";
import { Credit } from "@/components/credit";

const links = [
  { href: "/admin", label: "Overview", icon: "overview" as const },
  { href: "/admin/courses", label: "Courses", icon: "courses" as const },
  { href: "/admin/questions", label: "Questions", icon: "questions" as const },
  { href: "/admin/tests", label: "Tests", icon: "tests" as const },
  { href: "/admin/users", label: "Students", icon: "users" as const, adminOnly: true },
  { href: "/admin/orders", label: "Orders", icon: "orders" as const, adminOnly: true },
  { href: "/admin/security", label: "Security", icon: "security" as const, adminOnly: true },
  { href: "/admin/syllabus", label: "Topics (syllabus)", icon: "syllabus" as const, heading: "Setup" },
  { href: "/admin/exams", label: "Exams", icon: "exams" as const },
];

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const { profile } = await requireStaff();
  const nav = links.filter((l) => !l.adminOnly || profile.role === "admin");
  return (
    <div className="min-h-dvh bg-[#fafafa] lg:grid lg:grid-cols-[16rem_1fr]">
      <aside className="bg-night text-white lg:sticky lg:top-0 lg:flex lg:h-dvh lg:flex-col">
        <div className="flex items-center justify-between px-5 py-4 lg:block lg:px-6 lg:py-6">
          <Link href="/" aria-label="Home" className="inline-flex items-center"><Logo name={env.siteName} className="h-14" /></Link>
          <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-violet-300 lg:mt-3">{profile.role} console</p>
        </div>
        <AdminNav links={nav} />
        <div className="mt-auto hidden border-t border-night-line p-4 lg:block">
          <p className="truncate text-sm font-medium">{profile.full_name ?? profile.email}</p>
          <Link href="/app" className="mt-1 block text-xs text-night-ink hover:text-white">Switch to student view →</Link>
        </div>
      </aside>
      <div className="flex min-w-0 flex-col px-4 py-8 sm:px-8 lg:px-12 lg:py-10">
        <div className="flex-1">{children}</div>
        <Credit className="mt-16 border-t border-line pt-6" />
      </div>
    </div>
  );
}
