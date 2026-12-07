"use client";

import { cn } from "cn";
import { LogOut, ShieldAlert } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";

import { HealthIndicator, IncidentSummary } from "@/components/health-indicator";
import { Button } from "@/components/ui/button";
import { hasRole, useAuth, useMe } from "@/lib/auth";

const NAV = [
  { href: "/incidents", label: "Incidents", minimum: "viewer" as const },
  { href: "/alerts/new", label: "Report an alert", minimum: "responder" as const },
  { href: "/services", label: "Services", minimum: "viewer" as const },
  { href: "/maintenance", label: "Maintenance", minimum: "viewer" as const },
  { href: "/triage/questions", label: "Triage questions", minimum: "viewer" as const },
  { href: "/triage/profiles", label: "System profile", minimum: "admin" as const },
  { href: "/admin", label: "Admin", minimum: "admin" as const },
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const { signOut } = useAuth();
  const me = useMe();
  const pathname = usePathname() || "";

  return (
    <div className="flex min-h-full flex-1 flex-col">
      <header className="sticky top-0 z-10 border-b bg-background/90 backdrop-blur">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-3 gap-y-1.5 px-4 pt-2.5 sm:gap-x-6">
          <Link href="/incidents" className="flex shrink-0 items-center gap-2 font-semibold">
            <ShieldAlert className="size-5" aria-hidden />
            AegisFlow
          </Link>
          <nav className="order-last -mx-2.5 flex w-full min-w-0 items-center gap-1 overflow-x-auto pb-2 text-sm" aria-label="Main">
            {NAV.filter((item) => hasRole(me, item.minimum)).map((item) => {
              const active = pathname === item.href || pathname.startsWith(`${item.href}/`);
              return (
                <Link
                  key={item.href}
                  href={item.href}
                  aria-current={active ? "page" : undefined}
                  className={cn(
                    "rounded-md px-2.5 py-1.5 whitespace-nowrap transition-colors hover:bg-muted",
                    active ? "bg-muted font-medium text-foreground" : "text-muted-foreground",
                  )}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>
          <div className="ml-auto flex shrink-0 items-center gap-2 sm:gap-3">
            <IncidentSummary />
            <HealthIndicator />
            <div className="hidden text-right text-xs leading-tight lg:block">
              <div className="font-medium">{me.email ?? "Signed in"}</div>
              <div className="text-muted-foreground capitalize">{me.role}</div>
            </div>
            <Button variant="ghost" size="sm" onClick={() => void signOut()} aria-label="Sign out">
              <LogOut aria-hidden />
              <span className="hidden sm:inline">Sign out</span>
            </Button>
          </div>
        </div>
      </header>
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6">{children}</main>
    </div>
  );
}
