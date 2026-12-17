"use client";

import { cn } from "cn";
import { LogOut, ShieldAlert } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Fragment } from "react";

import { HealthIndicator, IncidentSummary } from "@/components/health-indicator";
import { NotificationBell, TimeZoneSync } from "@/components/notifications";
import { Button } from "@/components/ui/button";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import type { Role } from "@/lib/types";

interface NavItem {
  href: string;
  label: string;
  minimum: Role;
  /** Items of one group sit together under its name. */
  group?: string;
  /** Other paths that belong to this item (it is highlighted on them too). */
  also?: string[];
}

const NAV: NavItem[] = [
  // One row per incident; each incident's own page is /incidents/<id>.
  { href: "/alerts", label: "Alerts & tickets", minimum: "viewer", also: ["/incidents", "/tickets"] },
  { href: "/services", label: "Services", minimum: "viewer" },
  { href: "/maintenance", label: "Maintenance", minimum: "viewer" },
  { href: "/oncall", label: "On-call", minimum: "viewer" },
  // Triage setup, in the order it is done: the system profile, then the questions made from it.
  { href: "/triage/profiles", label: "System profile", minimum: "admin", group: "Triage setup" },
  { href: "/triage/questions", label: "Questions", minimum: "viewer", group: "Triage setup" },
  { href: "/admin", label: "Admin", minimum: "admin" },
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const { signOut } = useAuth();
  const me = useMe();
  const pathname = usePathname() || "";

  return (
    <div className="flex min-h-full flex-1 flex-col">
      <header className="sticky top-0 z-10 border-b bg-background/90 backdrop-blur">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-3 gap-y-1.5 px-4 pt-2.5 sm:gap-x-6">
          <Link href="/alerts" className="flex shrink-0 items-center gap-2 font-semibold">
            <ShieldAlert className="size-5" aria-hidden />
            AegisFlow
          </Link>
          <nav
            className="order-last -mx-2.5 flex w-full min-w-0 items-center gap-1 overflow-x-auto pb-2 text-sm"
            aria-label="Main"
          >
            {NAV.filter((item) => hasRole(me, item.minimum)).map((item, i, shown) => {
              const active = [item.href, ...(item.also ?? [])].some(
                (href) => pathname === href || pathname.startsWith(`${href}/`),
              );
              const group = item.group;
              const prevGroup = shown[i - 1]?.group;
              const nextGroup = shown[i + 1]?.group;
              return (
                <Fragment key={item.href}>
                  {group && group !== prevGroup ? (
                    <span className="ml-1 flex items-center gap-1 border-l pl-2 text-xs whitespace-nowrap text-muted-foreground">
                      {group}:
                    </span>
                  ) : null}
                  <Link
                    href={item.href}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "rounded-md px-2.5 py-1.5 whitespace-nowrap transition-colors hover:bg-muted",
                      active ? "bg-muted font-medium text-foreground" : "text-muted-foreground",
                    )}
                  >
                    {item.label}
                  </Link>
                  {group && group !== nextGroup ? <span className="mx-1 h-4 border-l" aria-hidden /> : null}
                </Fragment>
              );
            })}
          </nav>
          <div className="ml-auto flex shrink-0 items-center gap-2 sm:gap-3">
            <IncidentSummary />
            <HealthIndicator />
            <NotificationBell />
            <TimeZoneSync />
            <Link
              href="/account"
              title="My account"
              aria-current={pathname === "/account" ? "page" : undefined}
              className="rounded-md px-2 py-1 text-right text-xs leading-tight transition-colors hover:bg-muted"
            >
              <span className="hidden font-medium lg:block">
                {me.display_name || me.email || "Signed in"}
              </span>
              <span className="hidden text-muted-foreground capitalize lg:block">
                {me.role}
              </span>
              <span className="lg:hidden">My account</span>
            </Link>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void signOut()}
              aria-label="Sign out"
            >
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
