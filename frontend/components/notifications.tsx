"use client";

// The bell in the top bar: what you were paged about (FR-21), and the
// browser's own notifications for new pages while any AegisFlow tab is
// open, even in the background. Also keeps your time zone up to date, so
// on-call emails show times as you see them.

import { cn } from "cn";
import { Bell, BellRing } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import { ownerName } from "@/components/assignee-control";
import { SeverityBadge } from "@/components/incident-badges";
import { countdown, useNow } from "@/components/oncall";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import { ApiError } from "@/lib/api";
import { useAuth, useMe, worksIncidents } from "@/lib/auth";
import { agoText, formatDateTime, incidentRef, incidentTitle, STATUS_LABELS } from "@/lib/format";
import { usePreferences, viewerTimeZone } from "@/lib/preferences";
import type { AppNotification, Person } from "@/lib/types";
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
        if (n.incident_id) router.push(`/incidents/${n.incident_id}${n.kind === "page" ? "" : kindOf(n.kind).hash}`);
        shown.close();
      };
    }
  }, [items, router]);
}

const APPROVAL = "Approval needed: ";

/** What a notification that isn't a page is about, and where it leads. */
const KINDS: Record<string, { label: string; open: string; hash: string }> = {
  action: { label: "Action", open: "Open request", hash: "#remediation" },
  update_reminder: { label: "Status update", open: "Write update", hash: "#postmortem-update" },
  action_item: { label: "Action item", open: "Open action item", hash: "#postmortem-actions" },
};
const kindOf = (kind: string) => KINDS[kind] ?? KINDS.action;

/** One notification: which incident, what about, and what to do next. */
function NotificationItem({
  n,
  latest,
  now,
  people,
  onRead,
  onClose,
}: {
  n: AppNotification;
  /** The newest one about its incident: older ones don't offer to pick it up again. */
  latest: boolean;
  now: Date;
  people: Person[] | undefined;
  /** Marks it read and reloads the list. */
  onRead: () => Promise<void>;
  onClose: () => void;
}) {
  const { api } = useAuth();
  const me = useMe();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { incident, paging } = n;
  const page = n.kind === "page";
  const ref = incident && n.incident_id ? incidentRef({ id: n.incident_id, number: incident.number }) : null;
  const canPickUp =
    page && latest && incident?.status === "open" && worksIncidents(me) && (!incident.assigned_to || incident.assigned_to === me.user_id);

  async function pickUp() {
    setBusy(true);
    setError(null);
    try {
      await api.changeStatus(n.incident_id!, "mitigating");
    } catch (e) {
      setError(e instanceof ApiError ? e.detail : "Couldn't pick it up.");
      setBusy(false);
      return;
    }
    await onRead();
    setBusy(false);
  }

  let line: React.ReactNode = n.body;
  if (page && incident) {
    if (paging) {
      line = (
        <span className="font-semibold text-red-700 tabular-nums dark:text-red-300">
          Paging you{paging.target ? ` as ${paging.target}` : ""}
          {paging.next_at && paging.next_target ? ` · Escalates in ${countdown(paging.next_at, now)}` : ""}
        </span>
      );
    } else if (incident.status !== "open") {
      const who = ownerName(incident, people);
      line =
        incident.status === "mitigating" ? `Picked up${who ? ` by ${who}` : ""}` : `Now ${STATUS_LABELS[incident.status]}`;
    } else {
      line = "Not picked up yet";
    }
  }

  return (
    <li
      aria-label={`${n.read_at ? "" : "Unread: "}${n.title}`}
      className={cn("space-y-2 px-5 py-4", !n.read_at && "bg-sky-50/70 dark:bg-sky-950/30")}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 flex-wrap items-center gap-2">
          {n.read_at ? null : <span className="size-2 shrink-0 rounded-full bg-destructive" aria-hidden />}
          {ref ? <span className="font-mono text-xs text-muted-foreground">{ref}</span> : null}
          {page ? (
            incident ? <SeverityBadge severity={incident.severity} /> : null
          ) : (
            <Badge tone="info">{n.title.startsWith(APPROVAL) ? "Approval needed" : kindOf(n.kind).label}</Badge>
          )}
        </span>
        <time dateTime={n.created_at} title={formatDateTime(n.created_at)} className="shrink-0 font-mono text-xs text-muted-foreground">
          {agoText(n.created_at, now)}
        </time>
      </div>
      <div>
        <p className={cn("break-words", n.read_at ? "text-muted-foreground" : "font-semibold")}>
          {page && incident ? incidentTitle(incident) : n.title.replace(APPROVAL, "")}
        </p>
        {page && incident ? <p className="font-mono text-xs text-muted-foreground">{incident.service_id}</p> : null}
        {line ? <p className="mt-0.5 text-sm break-words text-muted-foreground">{line}</p> : null}
      </div>
      {n.incident_id ? (
        <div className="flex flex-wrap items-center gap-2">
          {canPickUp ? (
            <Button size="sm" disabled={busy} onClick={() => void pickUp()}>
              {busy ? "Picking up…" : "Pick up"}
            </Button>
          ) : null}
          <Link
            href={`/incidents/${n.incident_id}${page ? "" : kindOf(n.kind).hash}`}
            aria-label={`${page ? "Open incident" : kindOf(n.kind).open} ${ref ?? n.title}`}
            onClick={() => {
              onClose();
              if (!n.read_at) void onRead();
            }}
            className={buttonVariants({ size: "sm", variant: "outline" })}
          >
            {page ? "Open incident" : kindOf(n.kind).open}
          </Link>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
    </li>
  );
}

const POPUP_TEXT: Record<Permission, string> = {
  granted: "Desktop pop-ups on",
  default: "Desktop pop-ups off",
  denied: "Desktop pop-ups blocked by your browser",
  unsupported: "No desktop pop-ups in this browser",
};

export function NotificationBell() {
  const { api } = useAuth();
  const [open, setOpen] = useState(false);
  // Only shown once the panel is opened, so reading it on first render is safe.
  const [permission, setPermission] = useState<Permission>(() => desktopPermission());
  const list = useQuery("notifications", () => api.notifications(), { intervalMs: 15_000, background: true });
  const people = useQuery("people", () => api.listPeople(), { enabled: open });
  const box = useRef<HTMLDivElement>(null);
  const bell = useRef<HTMLButtonElement>(null);
  useDesktopAlerts(list.data?.items);

  const unread = list.data?.unread ?? 0;
  const items = list.data?.items ?? [];
  const now = useNow(open);

  // Close when clicking elsewhere, or with Escape.
  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      bell.current?.focus();
    };
    document.addEventListener("mousedown", onClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  async function read(ids?: string[]) {
    await (ids ? api.markNotificationsRead(ids) : api.markNotificationsRead()).catch(() => undefined);
    await list.refresh();
  }

  return (
    <div className="relative" ref={box}>
      <Button
        ref={bell}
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
          className="fixed inset-x-3 top-14 z-20 flex max-h-[80vh] flex-col overflow-hidden rounded-xl border bg-card shadow-lg sm:absolute sm:inset-x-auto sm:top-full sm:right-0 sm:mt-2 sm:w-[400px]"
        >
          <header className="flex items-center justify-between gap-2 border-b px-5 py-3">
            <div className="flex items-center gap-2">
              <h2 className="text-lg font-semibold tracking-tight">Notifications</h2>
              <Badge tone={unread ? "danger" : "neutral"}>{unread} unread</Badge>
            </div>
            {unread ? (
              <Button size="sm" variant="ghost" onClick={() => void read()}>
                Mark all read
              </Button>
            ) : null}
          </header>
          {items.length ? (
            <ul className="min-h-0 flex-1 divide-y overflow-y-auto">
              {items.map((n, i) => (
                <NotificationItem
                  key={n.id}
                  n={n}
                  latest={items.findIndex((o) => o.kind === n.kind && o.incident_id === n.incident_id) === i}
                  now={now}
                  people={people.data}
                  onRead={() => read([n.id])}
                  onClose={() => setOpen(false)}
                />
              ))}
            </ul>
          ) : (
            <p className="px-5 py-8 text-center text-sm text-muted-foreground">
              {list.error ? `Couldn't load them: ${list.error}` : !list.data ? "Loading…" : "Nothing yet. Pages, approvals and reminders for you show up here."}
            </p>
          )}
          <footer className="flex flex-wrap items-center justify-between gap-2 border-t bg-muted/50 px-5 py-3 text-sm">
            <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              {POPUP_TEXT[permission]}
              {permission === "default" ? (
                <Button size="sm" variant="outline" onClick={() => void askDesktopPermission().then(setPermission)}>
                  Turn on
                </Button>
              ) : null}
            </span>
            <Link href="/settings/notifications" onClick={() => setOpen(false)} className="font-semibold hover:underline">
              Settings
            </Link>
          </footer>
        </div>
      ) : null}
    </div>
  );
}
