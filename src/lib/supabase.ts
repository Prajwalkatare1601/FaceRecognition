import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const STORAGE_URL_KEY = 'setmefit_supabase_url';
const STORAGE_ANON_KEY = 'setmefit_supabase_anon_key';

export interface SupabaseConnectionConfig {
  url: string;
  publishableKey: string;
  source: 'env' | 'device';
}

let cachedClient: SupabaseClient | null = null;
let cachedConfigSignature = '';

function isForbiddenSecretKey(key: string): boolean {
  const trimmed = key.trim();
  if (trimmed.startsWith('sb_secret_')) return true;

  // Inspect JWT payload if legacy JWT format is provided to block service_role keys
  const parts = trimmed.split('.');
  if (parts.length === 3) {
    try {
      const payloadJson = atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'));
      const payload = JSON.parse(payloadJson) as { role?: string };
      if (payload.role === 'service_role') {
        return true;
      }
    } catch {
      // Non-JWT key format
    }
  }
  return false;
}

export function validateSupabaseConfigInput(url: string, key: string): string | null {
  const cleanUrl = url.trim();
  const cleanKey = key.trim();

  if (!cleanUrl || !cleanKey) {
    return 'Both Supabase Project URL and Publishable / Anon Key are required.';
  }

  let parsed: URL;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    return 'Please enter a valid HTTPS Supabase Project URL (e.g. https://xyz.supabase.co).';
  }

  if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
    return 'Supabase URL must use HTTPS.';
  }

  if (isForbiddenSecretKey(cleanKey)) {
    return 'Security block: Never use a service_role or sb_secret_ key in a client or kiosk app. Use your Publishable (sb_publishable_...) or Anon key.';
  }

  return null;
}

export function getSupabaseConfig(): SupabaseConnectionConfig | null {
  const envUrl = (import.meta.env.VITE_SUPABASE_URL as string | undefined)?.trim() ?? '';
  const envKey = (import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined)?.trim() ?? '';

  if (
    envUrl &&
    envKey &&
    !envUrl.includes('YOUR_PROJECT_REF') &&
    !envKey.includes('sb_publishable_or_anon_key_here') &&
    !isForbiddenSecretKey(envKey)
  ) {
    return { url: envUrl, publishableKey: envKey, source: 'env' };
  }

  try {
    const storedUrl = localStorage.getItem(STORAGE_URL_KEY)?.trim() ?? '';
    const storedKey = localStorage.getItem(STORAGE_ANON_KEY)?.trim() ?? '';
    if (storedUrl && storedKey && !isForbiddenSecretKey(storedKey)) {
      return { url: storedUrl, publishableKey: storedKey, source: 'device' };
    }
  } catch {
    // Storage unavailable
  }

  return null;
}

export function saveDeviceSupabaseConfig(url: string, publishableKey: string): void {
  const err = validateSupabaseConfigInput(url, publishableKey);
  if (err) {
    throw new Error(err);
  }
  localStorage.setItem(STORAGE_URL_KEY, url.trim().replace(/\/+$/, ''));
  localStorage.setItem(STORAGE_ANON_KEY, publishableKey.trim());
  cachedClient = null;
  cachedConfigSignature = '';
}

export function clearDeviceSupabaseConfig(): void {
  localStorage.removeItem(STORAGE_URL_KEY);
  localStorage.removeItem(STORAGE_ANON_KEY);
  cachedClient = null;
  cachedConfigSignature = '';
}

export function getSupabaseClient(): SupabaseClient | null {
  const cfg = getSupabaseConfig();
  if (!cfg) return null;

  const sig = `${cfg.url}::${cfg.publishableKey}`;
  if (cachedClient && cachedConfigSignature === sig) {
    return cachedClient;
  }

  cachedClient = createClient(cfg.url, cfg.publishableKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: false,
      storageKey: 'setmefit_face_auth',
    },
  });
  cachedConfigSignature = sig;
  return cachedClient;
}
