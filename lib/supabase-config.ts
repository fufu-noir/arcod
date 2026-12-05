"use client";
import type { SupabaseClient } from '@supabase/supabase-js';

// Auth is 100% local (SQLite + HS256 JWT). Export an offline no-op stub so
// legacy imports never initialize GoTrueClient, acquire Web Locks, or make
// network requests to the decommissioned Supabase project.
export const supabase: SupabaseClient = {
  auth: {
    getSession: async () => ({ data: { session: null }, error: null }),
    refreshSession: async () => ({ data: { session: null }, error: null }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    signOut: async () => ({ error: null }),
  },
} as unknown as SupabaseClient;
