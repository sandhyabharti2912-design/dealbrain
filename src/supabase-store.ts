export function isSupabaseConfigured(): boolean {
  return Boolean(
    process.env.SUPABASE_URL?.trim() &&
      process.env.SUPABASE_SERVICE_ROLE_KEY?.trim(),
  );
}

function getSupabaseHeaders() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!.trim();
  return {
    apikey: key,
    Authorization: `Bearer ${key}`,
    "Content-Type": "application/json",
  };
}

function getBaseUrl(): string {
  return process.env.SUPABASE_URL!.trim().replace(/\/+$/, "");
}

export async function loadRemoteStore<T>(storeId: string): Promise<T | null> {
  if (!isSupabaseConfigured()) return null;

  const url = `${getBaseUrl()}/rest/v1/dealbrain_store?id=eq.${encodeURIComponent(storeId)}&select=payload`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: getSupabaseHeaders(),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Supabase GET failed (${res.status})`);
    }
    const rows = (await res.json()) as Array<{ payload?: T }>;
    return rows[0]?.payload ?? null;
  } finally {
    clearTimeout(timer);
  }
}

export async function saveRemoteStore(storeId: string, payload: unknown): Promise<void> {
  if (!isSupabaseConfigured()) return;

  const url = `${getBaseUrl()}/rest/v1/dealbrain_store?on_conflict=id`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        ...getSupabaseHeaders(),
        Prefer: "resolution=merge-duplicates,return=minimal",
      },
      signal: controller.signal,
      body: JSON.stringify({
        id: storeId,
        payload,
        updated_at: new Date().toISOString(),
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Supabase upsert failed (${res.status}): ${detail.slice(0, 160)}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function checkSupabaseHealth(): Promise<{
  configured: boolean;
  ok: boolean;
  error: string | null;
}> {
  if (!isSupabaseConfigured()) {
    return { configured: false, ok: false, error: null };
  }
  const url = `${getBaseUrl()}/rest/v1/dealbrain_store?select=id&limit=1`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: getSupabaseHeaders(),
      signal: controller.signal,
    });
    if (res.ok) return { configured: true, ok: true, error: null };
    return { configured: true, ok: false, error: `HTTP ${res.status}` };
  } catch (err) {
    return {
      configured: true,
      ok: false,
      error: err instanceof Error ? err.message : "Network error",
    };
  } finally {
    clearTimeout(timer);
  }
}
