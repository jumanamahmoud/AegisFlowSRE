"use client";

// Settings: your display and notification preferences for everyone; delivery
// channels, evidence sources, allowed actions and the history of setup changes for administrators.

import { cn } from "cn";
import Link from "next/link";
import { usePathname } from "next/navigation";

import { hasRole, useMe } from "@/lib/auth";
import type { Role } from "@/lib/types";

const SECTIONS: { href: string; label: string; minimum?: Role }[] = [
  { href: "/settings", label: "General" },
  { href: "/settings/notifications", label: "Notifications" },
  { href: "/settings/channels", label: "Delivery channels", minimum: "admin" },
  { href: "/settings/evidence", label: "Evidence sources", minimum: "admin" },
  { href: "/settings/actions", label: "Actions", minimum: "admin" },
  { href: "/settings/history", label: "History", minimum: "admin" },
];

export default function SettingsLayout({ children }: { children: React.ReactNode }) {
  const me = useMe();
  const pathname = usePathname() || "";
  const shown = SECTIONS.filter((s) => !s.minimum || hasRole(me, s.minimum));
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold tracking-tight">Settings</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          How AegisFlow looks and reaches you
          {hasRole(me, "admin") ? ", how pages are delivered, where evidence comes from, what may be done to services, and a record of setup changes" : ""}.
        </p>
      </div>
      <div className="grid items-start gap-6 md:grid-cols-[12rem_minmax(0,1fr)]">
        <nav aria-label="Settings sections" className="flex gap-1 overflow-x-auto md:flex-col">
          {shown.map((s) => {
            const active = pathname === s.href;
            return (
              <Link
                key={s.href}
                href={s.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "rounded-md px-3 py-2 text-sm font-medium whitespace-nowrap text-muted-foreground hover:bg-muted hover:text-foreground",
                  active && "bg-muted text-foreground",
                )}
              >
                {s.label}
              </Link>
            );
          })}
        </nav>
        <div className="min-w-0 space-y-5">{children}</div>
      </div>
    </div>
  );
}
