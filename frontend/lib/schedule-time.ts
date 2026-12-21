// Rotation handover times, shown in each viewer's own time zone.

import { clockText, zonedParts } from "@/lib/format";
import type { Schedule } from "@/lib/types";

const WEEKDAYS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];

/** The UTC instant of ``date`` ``time`` (wall clock) in ``zone``. */
export function zonedInstant(date: string, time: string, zone: string): Date {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  const wall = Date.UTC(y, m - 1, d, hh, mm);
  // Two passes settle the zone's offset, also across a daylight-saving change.
  let guess = wall;
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(new Date(guess), zone);
    const seen = Date.UTC(p.year, p.month, p.day, p.hour, p.minute);
    guess += wall - seen;
  }
  return new Date(guess);
}

/** "Tuesdays at 09:00 (UTC)", and when the viewer is elsewhere: " · Tuesdays at 06:00 your time". */
export function handoverText(s: Pick<Schedule, "starts_on" | "handover_time" | "time_zone">, viewer?: string | null): string {
  const day = new Date(`${s.starts_on}T12:00:00Z`).getUTCDay();
  const [hh, mm] = s.handover_time.split(":").map(Number);
  const theirs = `${WEEKDAYS[day]} at ${clockText(hh, mm)} (${s.time_zone})`;
  if (!viewer || viewer === s.time_zone) return theirs;
  let at: Date;
  try {
    at = zonedInstant(s.starts_on, s.handover_time, s.time_zone);
  } catch {
    return theirs;
  }
  const mine = zonedParts(at, viewer);
  const same = zonedParts(at, s.time_zone);
  if (mine.hour === same.hour && mine.minute === same.minute && mine.weekday === same.weekday) return theirs;
  return `${theirs} · ${WEEKDAYS[mine.weekday]} at ${clockText(mine.hour, mine.minute)} your time`;
}

