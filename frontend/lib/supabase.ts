"use client";

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { config } from "./config";

let client: SupabaseClient | null = null;

/** The browser's Supabase client, used only for signing in and out. */
export function getSupabase(): SupabaseClient {
  if (!client) {
    client = createClient(config.supabaseUrl, config.supabasePublishableKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false },
    });
  }
  return client;
}
