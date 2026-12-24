"use client";

import { useState } from "react";

import { formatTimeShort } from "@/lib/format";

export interface ChartMark {
  /** ISO time. */
  at: string;
  label: string;
  kind: "opened" | "deploy";
}

const secondsOf = (iso: string) => new Date(iso).getTime() / 1000;
const isoOf = (seconds: number) => new Date(seconds * 1000).toISOString();

/** The line in pieces, so a stretch without data stays a gap. */
export function segments(points: [number, number][]): [number, number][][] {
  if (!points.length) return [];
  const steps = points.slice(1).map((p, i) => p[0] - points[i][0]);
  const usual = Math.min(...steps);
  const out: [number, number][][] = [[points[0]]];
  points.slice(1).forEach((p, i) => {
    if (steps[i] > usual * 2.5) out.push([p]);
    else out[out.length - 1].push(p);
  });
  return out;
}

/** One metric over time, with the opening and any deploys marked. */
export function MetricChart({
  name,
  points,
  range,
  marks,
  format,
}: {
  name: string;
  points: [number, number][];
  /** First and last second to show, so charts under each other line up. */
  range?: [number, number];
  marks: ChartMark[];
  format: (value: number) => string;
}) {
  const [at, setAt] = useState<number | null>(null);
  if (points.length < 2) return null;
  const [start, end] = range ?? [points[0][0], points[points.length - 1][0]];
  const values = points.map((p) => p[1]);
  const high = Math.max(...values, 0);
  const low = Math.min(...values, 0);
  const span = high - low || 1;
  const x = (t: number) => ((t - start) / (end - start)) * 100;
  const y = (v: number) => 100 - ((v - low) / span) * 100;
  const inside = marks.filter((m) => secondsOf(m.at) >= start && secondsOf(m.at) <= end);
  const shown = at === null ? null : points[Math.min(at, points.length - 1)];

  function move(e: React.PointerEvent<HTMLDivElement>) {
    const box = e.currentTarget.getBoundingClientRect();
    const t = start + ((e.clientX - box.left) / box.width) * (end - start);
    let best = 0;
    points.forEach((p, i) => {
      if (Math.abs(p[0] - t) < Math.abs(points[best][0] - t)) best = i;
    });
    setAt(best);
  }

  function key(e: React.KeyboardEvent) {
    const by = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!by) return;
    e.preventDefault();
    setAt((i) => Math.max(0, Math.min(points.length - 1, (i ?? points.length - 1) + by)));
  }

  return (
    <div className="mt-2">
      <p className="mb-1 text-right text-xs text-muted-foreground tabular-nums">Highest {format(high)}</p>
      <div
        role="img"
        tabIndex={0}
        aria-label={`${name} from ${formatTimeShort(isoOf(start))} to ${formatTimeShort(isoOf(end))}: from ${format(values[0])} to ${format(values[values.length - 1])}, highest ${format(high)}`}
        className="relative h-20 touch-pan-y rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onPointerMove={move}
        onPointerLeave={() => setAt(null)}
        onKeyDown={key}
        onBlur={() => setAt(null)}
      >
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 size-full overflow-visible" aria-hidden>
          <line x1="0" x2="100" y1="0" y2="0" className="stroke-border" vectorEffect="non-scaling-stroke" />
          <line x1="0" x2="100" y1={y(0)} y2={y(0)} className="stroke-border" vectorEffect="non-scaling-stroke" />
          {inside.map((m) => (
            <line
              key={`${m.kind}-${m.at}-${m.label}`}
              x1={x(secondsOf(m.at))}
              x2={x(secondsOf(m.at))}
              y1="0"
              y2="100"
              strokeDasharray={m.kind === "opened" ? undefined : "4 3"}
              className="stroke-foreground/60"
              strokeWidth="1.5"
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {segments(points).map((part) => (
            <polyline
              key={part[0][0]}
              // A single point still needs some length to be seen.
              points={(part.length > 1 ? part : [part[0], part[0]]).map((p) => `${x(p[0])},${y(p[1])}`).join(" ")}
              fill="none"
              strokeWidth="2"
              strokeLinejoin="round"
              strokeLinecap="round"
              className="stroke-[#257de0] dark:stroke-[#338ced]"
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </svg>
        {shown ? (
          <>
            <span className="absolute inset-y-0 w-px bg-foreground/40" style={{ left: `${x(shown[0])}%` }} aria-hidden />
            <span
              className="absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[#257de0] ring-2 ring-card dark:bg-[#338ced]"
              style={{ left: `${x(shown[0])}%`, top: `${y(shown[1])}%` }}
              aria-hidden
            />
            <span
              role="status"
              className="pointer-events-none absolute -top-8 z-10 rounded-md border bg-popover px-2 py-1 text-xs whitespace-nowrap shadow-sm"
              style={x(shown[0]) > 50 ? { right: `${100 - x(shown[0])}%` } : { left: `${x(shown[0])}%` }}
            >
              <strong>{format(shown[1])}</strong>{" "}
              <span className="text-muted-foreground">{formatTimeShort(isoOf(shown[0]))}</span>
            </span>
          </>
        ) : null}
      </div>
      <p className="mt-1 flex justify-between text-xs text-muted-foreground tabular-nums">
        <span>{formatTimeShort(isoOf(start))}</span>
        <span>{formatTimeShort(isoOf(end))}</span>
      </p>
    </div>
  );
}

/** What the vertical lines mean; one for all the charts. */
export function ChartKey({ marks }: { marks: ChartMark[] }) {
  return (
    <ul aria-label="On the charts" className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      {marks.map((m) => (
        <li key={`${m.kind}-${m.at}-${m.label}`} className="flex items-center gap-1.5">
          <span
            className={`h-3.5 border-l-[1.5px] border-foreground/60 ${m.kind === "opened" ? "" : "border-dashed"}`}
            aria-hidden
          />
          {m.label}, {formatTimeShort(m.at)}
        </li>
      ))}
    </ul>
  );
}
