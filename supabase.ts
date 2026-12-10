import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { config, isSupabaseConfigured } from '../config';

let client: SupabaseClient | null = null;
let lastDbError: string | null = null;

if (isSupabaseConfigured) {
  client = createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export function getSupabaseClient(): SupabaseClient | null {
  return client;
}

export function getLastDbError(): string | null {
  return lastDbError;
}

export async function runDbSafely<T>(label: string, fn: (sb: SupabaseClient) => Promise<T>): Promise<T | null> {
  if (!client) return null;
  try {
    const res = await fn(client);
    lastDbError = null;
    return res;
  } catch (err) {
    lastDbError = (err as Error).message || 'Supabase unavailable';
    console.warn(`[Supabase] ${label} failed (falling back safely to memory):`, lastDbError);
    return null;
  }
}

export async function checkSupabaseHealth(): Promise<boolean> {
  if (!client) return false;
  const res = await runDbSafely('health', async (sb) => {
    const { error } = await sb.from('vc_worlds').select('id', { count: 'exact', head: true });
    if (error) throw error;
    return true;
  });
  return res === true;
}

/** Run a persistence operation without silently treating a failed write as success. */
export async function runDbRequired<T>(label: string, fn: (sb: SupabaseClient) => Promise<T>): Promise<T> {
  if (!client) throw new Error(`Supabase is not configured; cannot complete ${label}. Configure SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.`);
  try {
    const result = await fn(client);
    lastDbError = null;
    return result;
  } catch (err) {
    lastDbError = (err as Error).message || 'Supabase unavailable';
    console.error(`[Supabase] ${label} failed:`, lastDbError);
    throw new Error(`Database operation '${label}' failed: ${lastDbError}`);
  }
}
