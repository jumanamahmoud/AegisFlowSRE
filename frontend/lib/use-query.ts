"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { ApiError } from "./api";

export interface QueryResult<T> {
  data: T | undefined;
  error: string | null;
  /** True only for the first load (refreshes keep showing the old data). */
  loading: boolean;
  refresh: () => Promise<void>;
}

interface QueryOptions<T> {
  /** Reload on this interval (ms) while the tab is visible. May depend on the current data. */
  intervalMs?: number | null | ((data: T | undefined) => number | null);
  enabled?: boolean;
  /** Keep reloading while the tab is hidden too (e.g. notifications). */
  background?: boolean;
}

interface State<T> {
  key: string;
  data: T | undefined;
  error: string | null;
  loading: boolean;
}

function message(err: unknown): string {
  if (err instanceof ApiError) return err.detail;
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Loads data for `key`; a new key starts a fresh load. */
export function useQuery<T>(key: string, load: () => Promise<T>, options: QueryOptions<T> = {}): QueryResult<T> {
  const { intervalMs = null, enabled = true, background = false } = options;
  const [state, setState] = useState<State<T>>({ key, data: undefined, error: null, loading: enabled });
  const loadRef = useRef(load);

  useEffect(() => {
    loadRef.current = load;
  });

  // A new key resets the result (React's "adjust state while rendering" pattern).
  let current = state;
  if (state.key !== key) {
    current = { key, data: undefined, error: null, loading: enabled };
    setState(current);
  }

  const run = useCallback(async () => {
    try {
      const data = await loadRef.current();
      setState((s) => (s.key === key ? { key, data, error: null, loading: false } : s));
    } catch (err) {
      setState((s) => (s.key === key ? { ...s, error: message(err), loading: false } : s));
    }
  }, [key]);

  useEffect(() => {
    if (enabled) void run();
  }, [enabled, run]);

  const interval = typeof intervalMs === "function" ? intervalMs(current.data) : intervalMs;
  useEffect(() => {
    if (!enabled || !interval) return;
    const timer = setInterval(() => {
      if (background || typeof document === "undefined" || document.visibilityState === "visible") void run();
    }, interval);
    return () => clearInterval(timer);
  }, [enabled, interval, run, background]);

  return { data: current.data, error: current.error, loading: current.loading, refresh: run };
}
