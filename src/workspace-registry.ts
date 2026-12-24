import { createHmac, randomBytes, randomInt, scryptSync, timingSafeEqual } from "node:crypto";
import { isSupabaseConfigured, loadRemoteStore, saveRemoteStore } from "./supabase-store.ts";

export interface SaaSUserRecord {
  phone: string;
  name: string;
  workspaceKey: string;
  plan: "TRIAL" | "SOLO" | "PRO" | "AGENCY";
  createdAtIso: string;
  trialEndsAtIso: string;
}

interface StoredOtpRecord {
  otpHash: string;
  expiresAtIso: string;
  attempts: number;
  name?: string;
}

const REGISTRY_KEY = "saas_users_registry";
const memoryRegistry = new Map<string, SaaSUserRecord>();
const memoryOtps = new Map<string, StoredOtpRecord>();

export function hashSecret(value: string): string {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(value, salt, 32).toString("hex");
  return `${salt}:${derived}`;
}

export function verifySecret(value: string, stored: string): boolean {
  const parts = stored.split(":");
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  const actualBuf = scryptSync(value, salt, 32);
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

export function signWorkspaceToken(phone: string, secret: string): string {
  const payload = Buffer.from(phone, "utf8").toString("base64url");
  const sig = createHmac("sha256", secret).update(`ws:${payload}`).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyWorkspaceToken(token: string, secret: string): string | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expected = createHmac("sha256", secret).update(`ws:${payload}`).digest("base64url");
  if (sig.length !== expected.length) return null;
  if (!timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const phone = Buffer.from(payload, "base64url").toString("utf8");
    return /^\d{11,15}$/.test(phone) ? phone : null;
  } catch {
    return null;
  }
}

export function generateSixDigitOtp(): string {
  return String(randomInt(100000, 999999));
}

export async function saveLoginOtp(phone: string, otp: string, name?: string) {
  const record: StoredOtpRecord = {
    otpHash: hashSecret(otp),
    expiresAtIso: new Date(Date.now() + 10 * 60_000).toISOString(),
    attempts: 0,
    name: name?.trim() || undefined,
  };
  memoryOtps.set(phone, record);
  if (isSupabaseConfigured()) {
    await saveRemoteStore(`otp_${phone}`, record);
  }
}

export async function verifyAndConsumeLoginOtp(
  phone: string,
  otp: string,
): Promise<{ ok: boolean; error?: string; name?: string }> {
  let record: StoredOtpRecord | null = memoryOtps.get(phone) ?? null;
  if (isSupabaseConfigured()) {
    record = (await loadRemoteStore<StoredOtpRecord>(`otp_${phone}`)) ?? record;
  }

  if (!record || !record.otpHash) {
    return { ok: false, error: "Pehle OTP request karein." };
  }
  if (Date.now() > new Date(record.expiresAtIso).getTime()) {
    memoryOtps.delete(phone);
    if (isSupabaseConfigured()) await saveRemoteStore(`otp_${phone}`, {});
    return { ok: false, error: "OTP expire ho gaya. Naya OTP mangwayein." };
  }
  if (record.attempts >= 5) {
    memoryOtps.delete(phone);
    if (isSupabaseConfigured()) await saveRemoteStore(`otp_${phone}`, {});
    return { ok: false, error: "Bahut zyada galat tries. Naya OTP mangwayein." };
  }

  if (!verifySecret(otp, record.otpHash)) {
    const next = { ...record, attempts: record.attempts + 1 };
    memoryOtps.set(phone, next);
    if (isSupabaseConfigured()) await saveRemoteStore(`otp_${phone}`, next);
    return { ok: false, error: "Galat OTP. Dubara check karein." };
  }

  memoryOtps.delete(phone);
  if (isSupabaseConfigured()) await saveRemoteStore(`otp_${phone}`, {});
  return { ok: true, name: record.name };
}

export async function upsertSaaSUser(phone: string, name?: string): Promise<SaaSUserRecord> {
  let users: Record<string, SaaSUserRecord> = {};
  if (isSupabaseConfigured()) {
    users = (await loadRemoteStore<Record<string, SaaSUserRecord>>(REGISTRY_KEY)) ?? {};
  } else {
    for (const [k, v] of memoryRegistry.entries()) users[k] = v;
  }

  const existing = users[phone];
  if (existing) {
    if (name?.trim() && existing.name !== name.trim()) {
      existing.name = name.trim();
      users[phone] = existing;
      memoryRegistry.set(phone, existing);
      if (isSupabaseConfigured()) await saveRemoteStore(REGISTRY_KEY, users);
    }
    return existing;
  }

  const now = new Date();
  const trialEnd = new Date(now.getTime() + 7 * 86_400_000);
  const created: SaaSUserRecord = {
    phone,
    name: name?.trim() || `Broker ${phone.slice(-4)}`,
    workspaceKey: `ws_${phone}`,
    plan: "TRIAL",
    createdAtIso: now.toISOString(),
    trialEndsAtIso: trialEnd.toISOString(),
  };

  users[phone] = created;
  memoryRegistry.set(phone, created);
  if (isSupabaseConfigured()) {
    await saveRemoteStore(REGISTRY_KEY, users);
  }
  return created;
}

export async function getSaaSUser(phone: string): Promise<SaaSUserRecord | null> {
  if (isSupabaseConfigured()) {
    const users = (await loadRemoteStore<Record<string, SaaSUserRecord>>(REGISTRY_KEY)) ?? {};
    return users[phone] ?? null;
  }
  return memoryRegistry.get(phone) ?? null;
}
