"use client";

// Sign-in state for the whole dashboard (FR-32).
//
// People sign in with Supabase Auth (email + password). The access token is
// sent to the backend, which verifies it and looks up the person's role, so
// the role shown here always comes from the backend (GET /auth/me).

import type { Session } from "@supabase/supabase-js";
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";

import { ApiClient, ApiError } from "./api";
import { config, missingConfig } from "./config";
import { getSupabase } from "./supabase";
import type { Me, Role } from "./types";

type AuthState =
  { status: "loading" } | { status: "signed_out"; error?: string } | { status: "signed_in"; session: Session; me: Me };

interface AuthContextValue {
  state: AuthState;
  api: ApiClient;
  signIn: (email: string, password: string) => Promise<string | null>;
  signOut: () => Promise<void>;
  /** Sign in with a session from an invitation link (the /welcome page, FR-55). */
  adoptSession: (
    accessToken: string,
    refreshToken: string,
  ) => Promise<string | null>;
  /** Read the signed-in person again (after they change their own name). */
  refreshMe: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

const ROLE_RANK: Record<Role, number> = { viewer: 0, responder: 1, admin: 2 };

export function hasRole(me: Me | null | undefined, minimum: Role): boolean {
  return !!me && ROLE_RANK[me.role] >= ROLE_RANK[minimum];
}

/** Responders and administrators write runbooks; only administrators archive them. */
export function writesRunbooks(me: Me | null | undefined): boolean {
  return hasRole(me, "responder");
}

/** Only responders work on incidents: administrators set AegisFlow up and, like viewers, only look. */
export function worksIncidents(me: Me | null | undefined): boolean {
  return me?.role === "responder";
}

/**
 * Who an incident belongs to now: its assignee, unless we know they are no longer an
 * active responder (`responders` is GET /people), which leaves it free to pick up.
 */
export function incidentOwner(
  incident: { assigned_to: string | null },
  responders: { user_id: string }[] | undefined,
): string | null {
  const owner = incident.assigned_to;
  if (!owner) return null;
  return !responders || responders.some((p) => p.user_id === owner) ? owner : null;
}

/** Whether `me` may change this incident's status: a responder, and it's theirs or nobody's. */
export function canChangeIncident(
  me: Me | null | undefined,
  incident: { assigned_to: string | null; status: string },
  responders: { user_id: string }[] | undefined,
): boolean {
  if (!worksIncidents(me) || incident.status === "closed") return false;
  const owner = incidentOwner(incident, responders);
  return !owner || owner === me!.user_id;
}

async function currentToken(): Promise<string | null> {
  // getSession refreshes an expiring token on its own.
  const { data } = await getSupabase().auth.getSession();
  return data.session?.access_token ?? null;
}

function signInError(message: string): string {
  if (/invalid login credentials/i.test(message)) return "Wrong email or password.";
  if (/email not confirmed/i.test(message)) return "Please confirm your email address first.";
  if (/banned/i.test(message)) return "This account is switched off. Ask an administrator.";
  if (/fetch|network/i.test(message)) return "Can't reach the sign-in service. Check your connection.";
  return message;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<AuthState>(() =>
    missingConfig().length
      ? { status: "signed_out", error: `Dashboard is not configured: set ${missingConfig().join(", ")}.` }
      : { status: "loading" },
  );
  const api = useMemo(() => new ApiClient(config.apiUrl, currentToken), []);

  // Ask the backend who this is and what role they have.
  const loadMe = useCallback(
    async (session: Session | null) => {
      if (!session) {
        setState((prev) => (prev.status === "signed_out" ? prev : { status: "signed_out" }));
        return;
      }
      try {
        const me = await api.me();
        setState({ status: "signed_in", session, me });
      } catch (err) {
        const error =
          err instanceof ApiError && err.status === 403
            ? /switched off/i.test(err.detail)
              ? "This account is switched off. Ask an administrator."
              : "Your account has no role yet. Ask an administrator to give you access."
            : err instanceof ApiError
              ? err.detail
              : "Could not check your account.";
        await getSupabase().auth.signOut();
        setState({ status: "signed_out", error });
      }
    },
    [api],
  );

  useEffect(() => {
    if (missingConfig().length) return;
    const supabase = getSupabase();
    let active = true;
    supabase.auth.getSession().then(({ data }) => {
      if (active) void loadMe(data.session);
    });
    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      if (!active) return;
      if (event === "SIGNED_OUT") setState({ status: "signed_out" });
      // Token refreshes keep the same person and role: just swap the session.
      if (event === "TOKEN_REFRESHED" && session) {
        setState((prev) => (prev.status === "signed_in" ? { ...prev, session } : prev));
      }
    });
    return () => {
      active = false;
      sub.subscription.unsubscribe();
    };
  }, [loadMe]);

  const signIn = useCallback(
    async (email: string, password: string): Promise<string | null> => {
      const { data, error } = await getSupabase().auth.signInWithPassword({ email: email.trim(), password });
      if (error) return signInError(error.message);
      await loadMe(data.session);
      return null;
    },
    [loadMe],
  );

  const signOut = useCallback(async () => {
    await getSupabase().auth.signOut();
    setState({ status: "signed_out" });
  }, []);

  const adoptSession = useCallback(
    async (accessToken: string, refreshToken: string): Promise<string | null> => {
      const { data, error } = await getSupabase().auth.setSession({
        access_token: accessToken,
        refresh_token: refreshToken,
      });
      if (error || !data.session) return signInError(error?.message ?? "This link has expired or was already used.");
      await loadMe(data.session);
      return null;
    },
    [loadMe],
  );

  const refreshMe = useCallback(async () => {
    const me = await api.me();
    setState((prev) => (prev.status === "signed_in" ? { ...prev, me } : prev));
  }, [api]);

  const value = useMemo(
    () => ({ state, api, signIn, signOut, adoptSession, refreshMe }),
    [state, api, signIn, signOut, adoptSession, refreshMe],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>");
  return ctx;
}

/** The signed-in person (only call inside pages wrapped by <RequireAuth>). */
export function useMe(): Me {
  const { state } = useAuth();
  if (state.status !== "signed_in") throw new Error("useMe called while signed out");
  return state.me;
}
