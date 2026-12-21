"use client";

// The bell in the top bar: what you were paged about (FR-21), and the
// browser's own notifications for new pages while any AegisFlow tab is
// open, even in the background. Also keeps your time zone up to date, so
// on-call emails show times as you see them.

import { Bell, BellRing } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { useAuth, useMe } from "@/lib/auth";
import { formatDateTime } from "@/lib/format";
import { usePreferences, viewerTimeZone } from "@/lib/preferences";
import type { AppNotification } from "@/lib/types";
import { useQuery } from "@/lib/use-query";

/** The viewer's time zone, e.g. "Europe/London": the one chosen in Settings, else the computer's
 * (null if it can't say). */
export function browserTimeZone(): string | null {
  return viewerTimeZone();
}

/** Saves your time zone on your account when it differs, so on-call emails use it. */
export function TimeZoneSync() {
  const { api, refreshMe } = useAuth();
  const me = useMe();
  const tried = useRef<string | null>(null);
  const prefs = usePreferences();
  useEffect(() => {
    const zone = prefs.timeZone ?? viewerTimeZone();
    if (tried.current === zone || !zone || zone === me.time_zone) return;
    tried.current = zone;
    api
      .updateMe({ time_zone: zone })
      .then(() => refreshMe())
      .catch(() => undefined); // not worth bothering anyone about
  }, [api, me.time_zone, refreshMe, prefs.timeZone]);
  return null;
}

type Permission = NotificationPermission | "unsupported";

export function desktopPermission(): Permission {
  return typeof window !== "undefined" && "Notification" in window ? Notification.permission : "unsupported";
}

export async function askDesktopPermission(): Promise<Permission> {
  if (desktopPermission() === "unsupported") return "unsupported";
  return Notification.requestPermission();
}

/** Shows a browser notification for each page that arrived since the last check. */
function useDesktopAlerts(items: AppNotification[] | undefined) {
  const router = useRouter();
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!items) return;
    if (seen.current === null) {
      // The first load only remembers what's there: no pop-ups for old pages.
      seen.current = new Set(items.map((n) => n.id));
      return;
    }
    const fresh = items.filter((n) => !seen.current!.has(n.id) && !n.read_at);
    for (const n of items) seen.current.add(n.id);
    if (desktopPermission() !== "granted") return;
    for (const n of fresh) {
      const shown = new Notification(n.title, { body: n.body ?? undefined, tag: n.id });
      shown.onclick = () => {
        window.focus();
        if (n.incident_id) router.push(`/incidents/${n.incident_id}`);
        shown.close();
      };
    }
  }, [items, router]);
}

export function NotificationBell() {
  const { api } = useAuth();
  const [open, setOpen] = useState(false);
  // Only shown once the panel is opened, so reading it on first render is safe.
  const [permission, setPermission] = useState<Permission>(() => desktopPermission());
  const list = useQuery("notifications", () => api.notifications(), { intervalMs: 15_000, background: true });
  const box = useRef<HTMLDivElement>(null);
  useDesktopAlerts(list.data?.items);

  // Close when clicking elsewhere.
  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [open]);

  const unread = list.data?.unread ?? 0;
  const items = list.data?.items ?? [];

  async function markAll() {
    await api.markNotificationsRead();
    await list.refresh();
  }

  async function openOne(n: AppNotification) {
    setOpen(false);
    if (!n.read_at) {
      await api.markNotificationsRead([n.id]).catch(() => undefined);
      void list.refresh();
    }
  }

  return (
    <div className="relative" ref={box}>
      <Button
        variant="outline"
        size="icon"
        className="relative rounded-lg"
        aria-label={unread ? `Notifications: ${unread} unread` : "Notifications"}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {unread ? <BellRing aria-hidden /> : <Bell aria-hidden />}
        {unread ? (
          <span className="absolute -top-1.5 -right-1.5 flex min-w-5 items-center justify-center rounded-full bg-destructive px-1 text-[0.65rem] leading-5 font-semibold text-white ring-2 ring-background">
            {unread > 99 ? "99+" : unread}
          </span>
        ) : null}
      </Button>
      {open ? (
        <div
          role="dialog"
          aria-label="Notifications"
          className="absolute right-0 z-20 mt-1 w-80 max-w-[90vw] rounded-md border bg-background p-2 shadow-lg"
        >
          <div className="flex items-center justify-between px-1 pb-1.5">
            <span className="text-sm font-medium">Paged to you</span>
            {unread ? (
              <Button size="sm" variant="ghost" onClick={() => void markAll()}>
                Mark all read
              </Button>
            ) : null}
          </div>
          {permission === "default" ? (
            <div className="mb-2 rounded-md bg-muted p-2 text-xs">
              Get a pop-up when you&apos;re paged, while AegisFlow is open in any tab.{" "}
              <Button
                size="sm"
                variant="outline"
                className="mt-1"
                onClick={() => void askDesktopPermission().then(setPermission)}
              >
                Turn on desktop notifications
              </Button>
            </div>
          ) : permission === "denied" ? (
            <p className="mb-2 px-1 text-xs text-muted-foreground">
              Desktop notifications are blocked for this site in your browser&apos;s settings.
            </p>
          ) : null}
          {items.length ? (
            <ul className="max-h-80 divide-y overflow-y-auto text-sm">
              {items.map((n) => (
                <li key={n.id} className="py-1.5">
                  <Link
                    href={n.incident_id ? `/incidents/${n.incident_id}` : "/oncall"}
                    onClick={() => void openOne(n)}
                    className="block rounded px-1 hover:bg-muted"
                  >
                    <span className={n.read_at ? "text-muted-foreground" : "font-medium"}>{n.title}</span>
                    {n.body ? <span className="block text-xs text-muted-foreground">{n.body}</span> : null}
                    <span className="block text-xs text-muted-foreground">{formatDateTime(n.created_at)}</span>
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <p className="px-1 py-3 text-sm text-muted-foreground">Nothing yet. Pages for you show up here.</p>
          )}
        </div>
      ) : null}
    </div>
  );
}
