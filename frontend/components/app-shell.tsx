"use client";

import { Menu } from "@base-ui/react/menu";
import { cn } from "cn";
import { ChevronDown, LogOut, Settings, ShieldAlert, UserRound } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect } from "react";

import { HealthIndicator } from "@/components/health-indicator";
import { NotificationBell, TimeZoneSync } from "@/components/notifications";
import { buttonVariants } from "@/components/ui/button";
import { hasRole, useAuth, useMe } from "@/lib/auth";
import { applyTheme, usePreferences } from "@/lib/preferences";
import type { Role } from "@/lib/types";

interface NavLink {
  href: string;
  label: string;
  minimum: Role;
  /** Other paths that belong to this item (it is highlighted on them too). */
  also?: string[];
}

/** A menu of links under one name, such as Triage setup. */
interface NavMenu {
  label: string;
  items: NavLink[];
}

type NavEntry = NavLink | NavMenu;

const NAV: NavEntry[] = [
  // One row per incident; each incident's own page is /incidents/<id>.
  { href: "/alerts", label: "Alerts & tickets", minimum: "viewer", also: ["/incidents", "/tickets"] },
  { href: "/status", label: "Status", minimum: "viewer" },
  { href: "/services", label: "Services", minimum: "viewer" },
  { href: "/runbooks", label: "Runbooks", minimum: "viewer" },
  { href: "/maintenance", label: "Maintenance", minimum: "viewer" },
  { href: "/oncall", label: "Schedule", minimum: "viewer" },
  { href: "/action-items", label: "Action items", minimum: "viewer" },
  { href: "/reports", label: "Reports", minimum: "viewer" },
  // Triage setup, in the order it is done: the system profile, then the questions made from it.
  {
    label: "Triage setup",
    items: [
      { href: "/triage/profiles", label: "System profile", minimum: "admin" },
      { href: "/triage/questions", label: "Questions", minimum: "admin" },
      { href: "/triage/feedback", label: "AI feedback", minimum: "admin" },
    ],
  },
  { href: "/admin", label: "Admin", minimum: "admin" },
];

const linkClass = (active: boolean) =>
  cn(
    "flex items-center gap-1 rounded-lg px-3 py-1.5 font-medium whitespace-nowrap transition-colors",
    active ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground",
  );

function isActive(item: NavLink, pathname: string): boolean {
  return [item.href, ...(item.also ?? [])].some((href) => pathname === href || pathname.startsWith(`${href}/`));
}

function NavDropdown({ menu, items, pathname }: { menu: NavMenu; items: NavLink[]; pathname: string }) {
  const active = items.some((item) => isActive(item, pathname));
  return (
    <Menu.Root>
      <Menu.Trigger className={cn(linkClass(active), "group data-[popup-open]:bg-muted data-[popup-open]:text-foreground")}>
        {menu.label}
        <ChevronDown className="size-3.5 transition-transform group-data-[popup-open]:rotate-180" aria-hidden />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={4} align="start" className="z-50">
          <Menu.Popup className="min-w-44 rounded-lg border bg-popover p-1 text-sm text-popover-foreground shadow-md outline-none">
            {items.map((item) => {
              const here = isActive(item, pathname);
              return (
                <Menu.LinkItem
                  key={item.href}
                  closeOnClick
                  aria-current={here ? "page" : undefined}
                  render={<Link href={item.href} />}
                  className={cn(
                    "block rounded-md px-2.5 py-1.5 outline-none select-none data-[highlighted]:bg-muted",
                    here ? "font-medium text-foreground" : "text-muted-foreground data-[highlighted]:text-foreground",
                  )}
                >
                  {item.label}
                </Menu.LinkItem>
              );
            })}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const { signOut } = useAuth();
  const me = useMe();
  const pathname = usePathname() || "";
  const prefs = usePreferences();
  // Follow the theme chosen in Settings (and the system's, when that's the choice).
  useEffect(() => {
    applyTheme(prefs.theme);
    if (prefs.theme !== "system" || !window.matchMedia) return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const follow = () => applyTheme("system");
    media.addEventListener("change", follow);
    return () => media.removeEventListener("change", follow);
  }, [prefs.theme]);

  return (
    <div className="flex min-h-full flex-1 flex-col">
      <header className="sticky top-0 z-10 border-b bg-card/95 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 sm:px-6 2xl:flex-nowrap 2xl:gap-x-6">
          <Link href="/alerts" className="flex shrink-0 items-center gap-2 text-lg font-bold tracking-tight">
            <span className="flex size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground">
              <ShieldAlert className="size-4.5" aria-hidden />
            </span>
            AegisFlow
          </Link>
          <nav
            className="order-last -mx-1 flex w-full min-w-0 items-center gap-1 overflow-x-auto text-sm 2xl:order-none 2xl:mx-0 2xl:w-auto"
            aria-label="Main"
          >
            {NAV.map((entry) => {
              if ("items" in entry) {
                const items = entry.items.filter((item) => hasRole(me, item.minimum));
                return items.length ? (
                  <NavDropdown key={entry.label} menu={entry} items={items} pathname={pathname} />
                ) : null;
              }
              if (!hasRole(me, entry.minimum)) return null;
              const active = isActive(entry, pathname);
              return (
                <Link
                  key={entry.href}
                  href={entry.href}
                  aria-current={active ? "page" : undefined}
                  className={linkClass(active)}
                >
                  {entry.label}
                </Link>
              );
            })}
          </nav>
          <div className="ml-auto flex shrink-0 items-center gap-2 sm:gap-3">
            <HealthIndicator />
            <NotificationBell />
            <TimeZoneSync />
            <Link
              href="/settings"
              aria-label="Settings"
              title="Settings"
              aria-current={pathname.startsWith("/settings") ? "page" : undefined}
              className={cn(
                buttonVariants({ variant: "ghost", size: "icon-sm" }),
                pathname.startsWith("/settings") && "bg-muted text-foreground",
              )}
            >
              <Settings aria-hidden />
            </Link>
            <AccountMenu
              name={me.display_name || me.email || "Signed in"}
              role={me.role}
              active={pathname === "/account"}
              onSignOut={() => void signOut()}
            />
          </div>
        </div>
      </header>
      {/* Changing the clock or time zone in Settings redraws every time on the page. */}
      <main key={`${prefs.clock}-${prefs.timeZone ?? ""}`} className="mx-auto w-full max-w-7xl flex-1 px-4 py-8 sm:px-6">
        {children}
      </main>
    </div>
  );
}

/** The person icon, name and role: a menu with My Profile and (in red) Sign out. */
function AccountMenu({
  name,
  role,
  active,
  onSignOut,
}: {
  name: string;
  role: string;
  active: boolean;
  onSignOut: () => void;
}) {
  return (
    <Menu.Root>
      <Menu.Trigger
        aria-label="Account menu"
        className={cn(
          "group flex items-center gap-2 rounded-md px-2 py-1 text-left text-xs leading-tight transition-colors hover:bg-muted data-[popup-open]:bg-muted",
          active && "bg-muted",
        )}
      >
        <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-muted group-hover:bg-card">
          <UserRound className="size-4" aria-hidden />
        </span>
        <span className="hidden md:block">
          <span className="block font-medium">{name}</span>
          <span className="block text-muted-foreground capitalize">{role}</span>
        </span>
        <ChevronDown
          className="size-3.5 text-muted-foreground transition-transform group-data-[popup-open]:rotate-180"
          aria-hidden
        />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner sideOffset={4} align="end" className="z-50">
          <Menu.Popup className="min-w-44 rounded-lg border bg-popover p-1 text-sm text-popover-foreground shadow-md outline-none">
            <Menu.LinkItem
              render={<Link href="/account" />}
              closeOnClick
              className="flex items-center gap-2 rounded-md px-2.5 py-1.5 outline-none data-[highlighted]:bg-muted"
            >
              <UserRound className="size-4" aria-hidden />
              My Profile
            </Menu.LinkItem>
            <Menu.Item
              onClick={onSignOut}
              className="flex cursor-pointer items-center gap-2 rounded-md px-2.5 py-1.5 text-destructive outline-none data-[highlighted]:bg-destructive/10"
            >
              <LogOut className="size-4" aria-hidden />
              Sign out
            </Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}
