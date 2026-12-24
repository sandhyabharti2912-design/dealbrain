import { createHmac, randomBytes, randomInt, scryptSync, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AutoImportAgent, inferBuyerNameFromAudioFile } from "./auto-import-agent.ts";
import { DealBrainEngine } from "./deal-brain-engine.ts";
import { parseMultipartFormData } from "./multipart.ts";
import {
  checkSupabaseHealth,
  isSupabaseConfigured,
  loadRemoteStore,
  saveRemoteStore,
} from "./supabase-store.ts";
import {
  parseDeadLeadsInput,
  SAMPLE_DEAD_LEADS_CSV,
} from "./revival-engine.ts";
import {
  getWhatsAppApiStatus,
  normalizeWhatsAppNumber,
  sendWhatsAppSmartOtp,
  sendWhatsAppSmartReport,
  sendWhatsAppTemplateMessage,
  sendWhatsAppTextMessage,
} from "./whatsapp-sender.ts";
import {
  generateSixDigitOtp,
  getSaaSUser,
  saveLoginOtp,
  signWorkspaceToken,
  upsertSaaSUser,
  verifyAndConsumeLoginOtp,
  verifyWorkspaceToken,
} from "./workspace-registry.ts";
import type { DealBrainStoreData, StagingStyle, ToughPersonaId, VoiceVisitDraft } from "./types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const isVercel = Boolean(process.env.VERCEL);
const dataDir = isVercel ? path.join("/tmp", ".dealbrain-data") : path.join(projectRoot, ".dealbrain-data");
const watchDir = isVercel ? path.join("/tmp", "whatsapp-inbox") : path.join(projectRoot, "whatsapp-inbox");
const publicDir = path.join(projectRoot, "public");
const supabaseStoreKey = process.env.SUPABASE_STORE_KEY?.trim() || "primary";

// Zero-dep .env loader — MUST run BEFORE constructing DealBrainEngine so GROQ/GEMINI keys load!
const envPath = path.join(projectRoot, ".env");
if (fs.existsSync(envPath)) {
  for (const rawLine of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

interface WorkspaceEntry {
  storeKey: string;
  engine: DealBrainEngine;
  hydrated: boolean;
  dirty: boolean;
}

const workspacePool = new Map<string, WorkspaceEntry>();

function createWorkspaceEntry(storeKey: string, customDataDir: string): WorkspaceEntry {
  const wsEngine = new DealBrainEngine(customDataDir);
  const entry: WorkspaceEntry = {
    storeKey,
    engine: wsEngine,
    hydrated: false,
    dirty: false,
  };
  wsEngine.setPersistHook(() => {
    if (isSupabaseConfigured()) {
      entry.dirty = true;
    }
  });
  workspacePool.set(storeKey, entry);
  return entry;
}

function getWorkspaceEntry(storeKey: string): WorkspaceEntry {
  const existing = workspacePool.get(storeKey);
  if (existing) return existing;
  const safeKey = storeKey.replace(/[^a-zA-Z0-9_-]/g, "_");
  const wsDir = path.join(dataDir, "workspaces", safeKey);
  // Keep pool bounded on long-running Node servers
  if (workspacePool.size > 40) {
    for (const [k] of workspacePool) {
      if (k !== supabaseStoreKey) {
        workspacePool.delete(k);
        break;
      }
    }
  }
  return createWorkspaceEntry(safeKey, wsDir);
}

const defaultWorkspace = createWorkspaceEntry(supabaseStoreKey, dataDir);
export const engine = defaultWorkspace.engine;
export const autoImportAgent = new AutoImportAgent({
  dataDir,
  defaultWatchFolder: watchDir,
  engine,
});

async function ensureHydratedFromSupabase(ws: WorkspaceEntry) {
  if (!isSupabaseConfigured()) return;
  // On Vercel serverless, always fetch fresh remote state on cold start
  if (ws.hydrated && !isVercel) return;
  try {
    const remote = await loadRemoteStore<DealBrainStoreData>(ws.storeKey);
    if (remote && (remote.threads?.length || remote.messages?.length || remote.brokerName)) {
      ws.engine.replaceStoreData(remote);
    }
    ws.hydrated = true;
  } catch (err) {
    console.error(`[Supabase] Hydrate failed (${ws.storeKey}):`, err instanceof Error ? err.message : String(err));
  }
}

async function flushSupabaseIfDirty(ws: WorkspaceEntry) {
  if (!ws.dirty || !isSupabaseConfigured()) return;
  ws.dirty = false;
  try {
    await saveRemoteStore(ws.storeKey, ws.engine.exportStoreData());
  } catch (err) {
    console.error(`[Supabase] Persist failed (${ws.storeKey}):`, err instanceof Error ? err.message : String(err));
  }
}

const envAccessPin = process.env.DEAL_BRAIN_PIN?.trim() || "";
const sessionSecret = process.env.DEAL_BRAIN_SESSION_SECRET?.trim() || "dealbrain-local-session-secret";

function parseCookieValue(req: http.IncomingMessage, name: string): string | null {
  const cookieHeader = req.headers.cookie || "";
  const match = cookieHeader.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return match ? match[1].trim() : null;
}

function getAuthenticatedSaasPhone(req: http.IncomingMessage): string | null {
  const token = parseCookieValue(req, "db_ws");
  if (!token) return null;
  return verifyWorkspaceToken(token, sessionSecret);
}

function hashPin(pin: string): string {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(pin, salt, 32).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPinHash(pin: string, stored: string): boolean {
  const parts = stored.split(":");
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  const actualBuf = scryptSync(pin, salt, 32);
  const expectedBuf = Buffer.from(expectedHex, "hex");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

function getActivePinState(wsEngine: DealBrainEngine): { required: boolean; source: "APP" | "ENV" | "NONE"; marker: string } {
  const appHash = wsEngine.getAppPinHash();
  if (appHash) return { required: true, source: "APP", marker: appHash };
  // Only apply global env PIN to the default single-tenant workspace
  if (wsEngine === defaultWorkspace.engine && envAccessPin) {
    return { required: true, source: "ENV", marker: envAccessPin };
  }
  return { required: false, source: "NONE", marker: "" };
}

function verifySubmittedPin(wsEngine: DealBrainEngine, pin: string): boolean {
  const appHash = wsEngine.getAppPinHash();
  if (appHash) return verifyPinHash(pin, appHash);
  if (wsEngine === defaultWorkspace.engine && envAccessPin) {
    const a = Buffer.from(pin);
    const b = Buffer.from(envAccessPin);
    return a.length === b.length && timingSafeEqual(a, b);
  }
  return true;
}

function signAuthCookie(marker: string): string {
  return createHmac("sha256", sessionSecret).update(`pin:${marker}`).digest("hex");
}

function isRequestAuthenticated(req: http.IncomingMessage, wsEngine: DealBrainEngine): boolean {
  const st = getActivePinState(wsEngine);
  if (!st.required) return true;
  const actual = parseCookieValue(req, "db_auth");
  if (!actual) return false;
  const expected = signAuthCookie(st.marker);
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

async function readRawBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const raw = (await readRawBody(req)).toString("utf8");
  return (raw ? JSON.parse(raw) : {}) as T;
}

function isSingleAgencyMode(): boolean {
  const raw = (process.env.SINGLE_AGENCY_MODE ?? "").trim().toLowerCase();
  return raw !== "false" && raw !== "0" && raw !== "no";
}

export async function handleDealBrainRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const rewrittenPath = url.searchParams.get("__path");
  if (rewrittenPath) {
    url.pathname = rewrittenPath.startsWith("/") ? rewrittenPath : `/${rewrittenPath}`;
    url.searchParams.delete("__path");
  }
  const pathname = url.pathname;
  const singleAgency = isSingleAgencyMode();
  const saasPhone = singleAgency ? null : getAuthenticatedSaasPhone(req);
  const activeWs = saasPhone ? getWorkspaceEntry(`ws_${saasPhone}`) : defaultWorkspace;
  const engine = activeWs.engine;

  try {
    // Fast-path WhatsApp webhook challenge verification BEFORE Supabase hydration (supports Meta & whatapi.in)
    if (req.method === "GET" && pathname === "/api/webhook/whatsapp") {
      // Note: whatapi.in sends `?echo=true&challange=<token>` (misspelled "challange"!)
      const challenge =
        url.searchParams.get("hub.challenge") ??
        url.searchParams.get("hub_challenge") ??
        url.searchParams.get("challenge") ??
        url.searchParams.get("challange") ??
        url.searchParams.get("echo") ??
        "";
      const token =
        url.searchParams.get("hub.verify_token") ??
        url.searchParams.get("hub_verify_token") ??
        "";
      const strictToken = /^(1|true|yes)$/i.test(
        (process.env.WHATSAPP_STRICT_VERIFY_TOKEN || "").trim(),
      );
      const expectedToken = (
        process.env.WHATSAPP_VERIFY_TOKEN?.trim() || engine.getWhatsAppVerifyToken()
      );
      if (challenge && (!strictToken || !token || token === expectedToken)) {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end(challenge);
      }
      if (!challenge && token && token === expectedToken) {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("OK");
      }
      return sendJson(res, 403, { error: "Invalid verify_token or missing challenge" });
    }

    // Fast-path POST webhook challenge reply + Meta/whatapi.in message ingest
    if (req.method === "POST" && pathname === "/api/webhook/whatsapp") {
      const rawBuf = await readRawBody(req);
      const rawText = rawBuf.toString("utf8");
      let parsed: Record<string, unknown> = {};
      try {
        parsed = (rawText ? JSON.parse(rawText) : {}) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      const postChallenge =
        typeof parsed.challenge === "string" || typeof parsed.challenge === "number"
          ? String(parsed.challenge)
          : typeof parsed.challange === "string" || typeof parsed.challange === "number"
            ? String(parsed.challange)
            : typeof parsed["hub.challenge"] === "string" || typeof parsed["hub.challenge"] === "number"
              ? String(parsed["hub.challenge"])
              : typeof parsed.hub_challenge === "string" || typeof parsed.hub_challenge === "number"
                ? String(parsed.hub_challenge)
                : null;

      if (postChallenge && !parsed.entry) {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end(postChallenge);
      }

      await ensureHydratedFromSupabase(activeWs);
      const resSync = engine.ingestMetaWhatsAppWebhook(parsed);
      return sendJson(res, 200, { ok: true, ...resSync });
    }

    // Hydrate from Supabase before serving API or share-target routes
    if (pathname.startsWith("/api/") || pathname === "/share-target") {
      await ensureHydratedFromSupabase(activeWs);
    }

    // ─── Multi-User SaaS: WhatsApp OTP Signup / Login ───────────────────────
    if (req.method === "POST" && pathname === "/api/saas/request-otp") {
      const body = await readJsonBody<{ phone?: string; name?: string }>(req);
      const normPhone = normalizeWhatsAppNumber(body.phone);
      if (!normPhone) {
        return sendJson(res, 400, { error: "Valid WhatsApp number daalein (e.g. 98xxxxxxxx)." });
      }
      if (!getWhatsAppApiStatus().configured) {
        return sendJson(res, 503, { error: "WhatsApp Business API configured nahi hai." });
      }
      const otp = generateSixDigitOtp();
      await saveLoginOtp(normPhone, otp, body.name);
      const msg = `🔐 *DealBrain Login OTP*\n\nAapka 6-digit OTP hai: *${otp}*\nYe 10 minute ke liye valid hai.\n\nWelcome to DealBrain!`;
      const sendRes = await sendWhatsAppSmartOtp({ to: normPhone, otp, fallbackText: msg });
      if (!sendRes.sent) {
        return sendJson(res, 502, {
          error: `OTP WhatsApp par send nahi hua: ${sendRes.reason}${sendRes.deliveryMode === "TEMPLATE" ? "" : " (Tip: 24h window se bahar bhejne ke liye WHATSAPP_OTP_TEMPLATE_NAME set karein.)"}`,
        });
      }
      return sendJson(res, 200, {
        ok: true,
        phone: normPhone,
        deliveryMode: sendRes.deliveryMode,
        templateUsed: sendRes.templateUsed ?? null,
        message: `OTP +${normPhone.slice(0, 2)} ••••${normPhone.slice(-4)} par bhej diya gaya hai! ✅`,
      });
    }

    if (req.method === "POST" && pathname === "/api/saas/verify-otp") {
      const body = await readJsonBody<{ phone?: string; otp?: string; name?: string; newPin?: string }>(req);
      const normPhone = normalizeWhatsAppNumber(body.phone);
      const otp = (body.otp ?? "").trim();
      const newPin = (body.newPin ?? "").trim();
      if (!normPhone) return sendJson(res, 400, { error: "Valid WhatsApp number zaroori hai." });
      if (!/^\d{6}$/.test(otp)) return sendJson(res, 400, { error: "6-digit OTP daalein." });
      if (newPin && !/^\d{4,8}$/.test(newPin)) {
        return sendJson(res, 400, { error: "Naya PIN 4 se 8 digits ka hona chahiye." });
      }

      const check = await verifyAndConsumeLoginOtp(normPhone, otp);
      if (!check.ok) {
        return sendJson(res, 401, { error: check.error || "Galat OTP." });
      }

      const secureAttr = isVercel ? "; Secure" : "";

      // Single-Agency Mode: always log in / reset PIN into the unified `primary` agency workspace
      if (singleAgency) {
        await ensureHydratedFromSupabase(defaultWorkspace);
        const summary = defaultWorkspace.engine.getStateSummary();
        if (!summary.reportPhone || (body.name && summary.brokerName === "You")) {
          defaultWorkspace.engine.updateSettings({
            brokerName: body.name || check.name || summary.brokerName,
            reportPhone: summary.reportPhone || normPhone,
          });
        }

        let authCookieHeader = `db_auth=; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=0`;
        if (newPin) {
          const hashed = hashPin(newPin);
          defaultWorkspace.engine.setAppPinHash(hashed);
          authCookieHeader = `db_auth=${signAuthCookie(hashed)}; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=604800`;
        } else {
          const pinSt = getActivePinState(defaultWorkspace.engine);
          if (pinSt.required) {
            authCookieHeader = `db_auth=${signAuthCookie(pinSt.marker)}; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=604800`;
          }
        }
        await flushSupabaseIfDirty(defaultWorkspace);

        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Set-Cookie": [
            `db_ws=; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=0`,
            authCookieHeader,
          ],
        });
        return res.end(
          JSON.stringify({ ok: true, workspace: "default", singleAgency: true, pinUpdated: Boolean(newPin) }),
        );
      }

      // Multi-Tenant Mode: check isolated workspace ws_<phone> first
      const userWs = getWorkspaceEntry(`ws_${normPhone}`);
      await ensureHydratedFromSupabase(userWs);
      const wsPinHash = userWs.engine.getAppPinHash();

      // If resetting PIN for an owner whose PIN & reportPhone live on defaultWorkspace (and no ws_<phone> PIN exists)
      if (newPin && !wsPinHash) {
        await ensureHydratedFromSupabase(defaultWorkspace);
        const defHash = defaultWorkspace.engine.getAppPinHash();
        const defPhone = normalizeWhatsAppNumber(defaultWorkspace.engine.getReportConfig().reportPhone);
        if (defHash && defPhone && defPhone === normPhone) {
          const hashed = hashPin(newPin);
          defaultWorkspace.engine.setAppPinHash(hashed);
          await flushSupabaseIfDirty(defaultWorkspace);
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Set-Cookie": [
              `db_ws=; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=0`,
              `db_auth=${signAuthCookie(hashed)}; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=604800`,
            ],
          });
          return res.end(JSON.stringify({ ok: true, workspace: "default", pinUpdated: true }));
        }
      }

      const user = await upsertSaaSUser(normPhone, body.name || check.name);
      const summary = userWs.engine.getStateSummary();
      if (!summary.reportPhone || summary.brokerName === "You") {
        userWs.engine.updateSettings({
          brokerName: user.name,
          reportPhone: user.phone,
        });
      }

      let authCookieHeader = `db_auth=; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=0`;
      if (newPin) {
        const hashed = hashPin(newPin);
        userWs.engine.setAppPinHash(hashed);
        authCookieHeader = `db_auth=${signAuthCookie(hashed)}; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=604800`;
      }
      await flushSupabaseIfDirty(userWs);

      const wsToken = signWorkspaceToken(user.phone, sessionSecret);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Set-Cookie": [
          `db_ws=${wsToken}; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=2592000`,
          authCookieHeader,
        ],
      });
      return res.end(JSON.stringify({ ok: true, workspace: "multi-tenant", user, pinUpdated: Boolean(newPin) }));
    }

    if (req.method === "POST" && pathname === "/api/saas/login-pin") {
      const body = await readJsonBody<{ phone?: string; pin?: string }>(req);
      const normPhone = normalizeWhatsAppNumber(body.phone);
      const pin = (body.pin ?? "").trim();
      if (!normPhone) return sendJson(res, 400, { error: "Valid WhatsApp number daalein." });
      if (!/^\d{4,8}$/.test(pin)) return sendJson(res, 400, { error: "4 se 8 digits ka PIN daalein." });

      const secureAttr = isVercel ? "; Secure" : "";

      // 1. In Multi-Tenant Mode, check isolated workspace ws_<phone> first
      if (!singleAgency) {
        const userWs = getWorkspaceEntry(`ws_${normPhone}`);
        await ensureHydratedFromSupabase(userWs);
        const wsPinHash = userWs.engine.getAppPinHash();
        if (wsPinHash) {
          if (!verifyPinHash(pin, wsPinHash)) {
            return sendJson(res, 401, { error: "Galat PIN. Dubara try karein ya OTP se login karein." });
          }
          const user = await upsertSaaSUser(normPhone);
          const wsToken = signWorkspaceToken(normPhone, sessionSecret);
          const authToken = signAuthCookie(wsPinHash);
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Set-Cookie": [
              `db_ws=${wsToken}; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=2592000`,
              `db_auth=${authToken}; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=604800`,
            ],
          });
          return res.end(JSON.stringify({ ok: true, workspace: "multi-tenant", user }));
        }
      }

      // 2. Unified Single-Agency (or fallback default workspace): verify against `primary`
      await ensureHydratedFromSupabase(defaultWorkspace);
      const defHash = defaultWorkspace.engine.getAppPinHash();
      const defPhone = normalizeWhatsAppNumber(defaultWorkspace.engine.getReportConfig().reportPhone);
      if (defHash && (singleAgency ? (!defPhone || defPhone === normPhone) : (defPhone && defPhone === normPhone))) {
        if (!verifyPinHash(pin, defHash)) {
          return sendJson(res, 401, { error: "Galat PIN. Dubara try karein." });
        }
        const authToken = signAuthCookie(defHash);
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Set-Cookie": [
            `db_ws=; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=0`,
            `db_auth=${authToken}; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=604800`,
          ],
        });
        return res.end(JSON.stringify({ ok: true, workspace: "default", singleAgency }));
      }

      return sendJson(res, 404, {
        error: "Is number par PIN set nahi hai. Pehle WhatsApp OTP se login karke Profile mein PIN set karein.",
      });
    }

    if (req.method === "GET" && pathname === "/api/saas/me") {
      if (singleAgency || !saasPhone) {
        return sendJson(res, 200, {
          loggedIn: singleAgency ? isRequestAuthenticated(req, defaultWorkspace.engine) : false,
          user: null,
          workspaceKey: "primary",
          singleAgency,
        });
      }
      const user = await getSaaSUser(saasPhone);
      return sendJson(res, 200, {
        loggedIn: Boolean(user),
        user,
        workspaceKey: activeWs.storeKey,
      });
    }

    if (req.method === "POST" && pathname === "/api/saas/logout") {
      const secureAttr = isVercel ? "; Secure" : "";
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Set-Cookie": [
          `db_ws=; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=0`,
          `db_auth=; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=0`,
        ],
      });
      return res.end(JSON.stringify({ ok: true }));
    }

    if (req.method === "GET" && pathname === "/api/health") {
      const sb = await checkSupabaseHealth();
      const pinState = getActivePinState(engine);
      const saasUser = saasPhone ? await getSaaSUser(saasPhone) : null;
      return sendJson(res, 200, {
        service: "Deal Brain",
        version: "0.2.0-pilot",
        runtime: isVercel ? "vercel-serverless" : "node-server",
        storage: sb.configured ? "supabase" : "local-disk",
        supabaseOk: sb.ok,
        supabaseError: sb.error,
        workspaceMode: singleAgency ? "single-agency" : saasPhone ? "multi-tenant" : "default",
        singleAgencyMode: singleAgency,
        saasUser: saasUser
          ? {
              name: saasUser.name,
              phoneMasked: `••••${saasUser.phone.slice(-4)}`,
              plan: saasUser.plan,
              trialEndsAtIso: saasUser.trialEndsAtIso,
            }
          : null,
        pinRequired: pinState.required,
        pinSource: pinState.source,
        authenticated: isRequestAuthenticated(req, engine),
        aiEngine: engine.getActiveAiMode(),
        whatsappApiConfigured: getWhatsAppApiStatus().configured,
        whatsappTemplates: getWhatsAppApiStatus().templates,
        totalThreads: engine.getStateSummary().totalThreads,
        totalMessages: engine.getStateSummary().totalMessages,
      });
    }

    // Vercel Daily Morning Cron (0 3 * * * UTC = 08:30 AM IST)
    if (req.method === "GET" && pathname === "/api/cron/morning-brief") {
      const cronSecret = process.env.CRON_SECRET?.trim();
      if (cronSecret) {
        const auth = req.headers.authorization || "";
        if (auth !== `Bearer ${cronSecret}`) {
          return sendJson(res, 401, { error: "Unauthorized cron invocation" });
        }
      }
      const actions = engine.getAgentActions();
      const briefing = engine.getDailyBriefing();
      const cfg = engine.getReportConfig();
      const reportText = engine.buildMorningWhatsAppReport();
      let whatsappSent = false;
      let whatsappDetail = "Report phone not configured or reports paused.";
      let deliveryMode: string | null = null;
      let templateUsed: string | null = null;
      if (cfg.dailyReportsEnabled && cfg.reportPhone) {
        const sendRes = await sendWhatsAppSmartReport({
          to: cfg.reportPhone,
          kind: "morning",
          bodyParams: engine.getMorningTemplateParams(),
          fallbackText: reportText,
        });
        whatsappSent = sendRes.sent;
        whatsappDetail = sendRes.reason;
        deliveryMode = sendRes.deliveryMode ?? null;
        templateUsed = sendRes.templateUsed ?? null;
      }
      return sendJson(res, 200, {
        ok: true,
        type: "morning",
        ranAtIso: new Date().toISOString(),
        pendingAgentActions: actions.pendingCount,
        hotBuyers: briefing.hotBuyers.length,
        silenceAlerts: briefing.silenceAlerts.length,
        topBuyer: briefing.hotBuyers[0]?.buyerName ?? null,
        whatsappSent,
        whatsappDetail,
        deliveryMode,
        templateUsed,
        reportText,
      });
    }

    // Vercel Daily Night Cron (30 15 * * * UTC = 09:00 PM IST)
    if (req.method === "GET" && pathname === "/api/cron/night-report") {
      const cronSecret = process.env.CRON_SECRET?.trim();
      if (cronSecret) {
        const auth = req.headers.authorization || "";
        if (auth !== `Bearer ${cronSecret}`) {
          return sendJson(res, 401, { error: "Unauthorized cron invocation" });
        }
      }
      const cfg = engine.getReportConfig();
      const reportText = engine.buildNightWhatsAppReport();
      let whatsappSent = false;
      let whatsappDetail = "Report phone not configured or reports paused.";
      let deliveryMode: string | null = null;
      let templateUsed: string | null = null;
      if (cfg.dailyReportsEnabled && cfg.reportPhone) {
        const sendRes = await sendWhatsAppSmartReport({
          to: cfg.reportPhone,
          kind: "night",
          bodyParams: engine.getNightTemplateParams(),
          fallbackText: reportText,
        });
        whatsappSent = sendRes.sent;
        whatsappDetail = sendRes.reason;
        deliveryMode = sendRes.deliveryMode ?? null;
        templateUsed = sendRes.templateUsed ?? null;
      }
      return sendJson(res, 200, {
        ok: true,
        type: "night",
        ranAtIso: new Date().toISOString(),
        whatsappSent,
        whatsappDetail,
        deliveryMode,
        templateUsed,
        reportText,
      });
    }

    if (req.method === "POST" && pathname === "/api/auth/login") {
      const body = await readJsonBody<{ pin?: string }>(req);
      const st = getActivePinState(engine);
      if (!st.required || (body.pin && verifySubmittedPin(engine, body.pin.trim()))) {
        const nextSt = getActivePinState(engine);
        const token = nextSt.required ? signAuthCookie(nextSt.marker) : "open";
        const secureAttr = isVercel ? "; Secure" : "";
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Set-Cookie": `db_auth=${token}; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=604800`,
        });
        return res.end(JSON.stringify({ ok: true }));
      }
      return sendJson(res, 401, { error: "Galat PIN. Dubara try karein." });
    }

    if (req.method === "POST" && pathname === "/api/auth/set-pin") {
      if (!isRequestAuthenticated(req, engine)) {
        return sendJson(res, 401, { error: "PIN required", pinRequired: true });
      }
      const body = await readJsonBody<{ newPin?: string; currentPin?: string }>(req);
      const st = getActivePinState(engine);
      if (st.required) {
        if (!body.currentPin?.trim() || !verifySubmittedPin(engine, body.currentPin.trim())) {
          return sendJson(res, 403, { error: "Purana PIN galat hai." });
        }
      }
      const newPin = (body.newPin ?? "").trim();
      const secureAttr = isVercel ? "; Secure" : "";
      if (!newPin) {
        engine.setAppPinHash(null);
        await flushSupabaseIfDirty(activeWs);
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Set-Cookie": `db_auth=open; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=0`,
        });
        return res.end(JSON.stringify({ ok: true, pinRequired: Boolean(envAccessPin && !saasPhone), message: "App PIN hata diya gaya." }));
      }
      if (!/^\d{4,8}$/.test(newPin)) {
        return sendJson(res, 400, { error: "PIN 4 se 8 digits (sirf numbers) ka hona chahiye." });
      }
      const hashed = hashPin(newPin);
      engine.setAppPinHash(hashed);
      await flushSupabaseIfDirty(activeWs);
      const token = signAuthCookie(hashed);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Set-Cookie": `db_auth=${token}; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=604800`,
      });
      return res.end(JSON.stringify({ ok: true, pinRequired: true, message: "App Lock PIN save ho gaya! 🔒" }));
    }

    // ─── Forgot PIN: 6-Digit WhatsApp OTP Reset (via reportPhone only) ──────
    if (req.method === "POST" && pathname === "/api/auth/request-otp") {
      const cfg = engine.getReportConfig();
      if (!cfg.reportPhone) {
        return sendJson(res, 400, {
          error: "Pehle Profile mein Report WhatsApp number set hona chahiye.",
        });
      }
      if (!getWhatsAppApiStatus().configured) {
        return sendJson(res, 503, {
          error: "WhatsApp Business API configured nahi hai.",
        });
      }

      const otp = String(randomInt(100000, 999999));
      const expiresAtIso = new Date(Date.now() + 10 * 60_000).toISOString();
      engine.setPinResetOtp({ otpHash: hashPin(otp), expiresAtIso, attempts: 0 });
      await flushSupabaseIfDirty(activeWs);

      const msg = `🔐 *DealBrain PIN Reset OTP*\n\nAapka 6-digit OTP hai: *${otp}*\nYe 10 minute ke liye valid hai.\n\nAgar aapne request nahi ki toh ignore karein.`;
      const sendRes = await sendWhatsAppSmartOtp({ to: cfg.reportPhone, otp, fallbackText: msg });
      if (!sendRes.sent) {
        return sendJson(res, 502, {
          error: `OTP WhatsApp par send nahi hua: ${sendRes.reason}`,
        });
      }
      const digits = cfg.reportPhone.replace(/\D/g, "");
      const maskedPhone = digits.length >= 4 ? `••••${digits.slice(-4)}` : "registered WhatsApp";
      return sendJson(res, 200, {
        ok: true,
        deliveryMode: sendRes.deliveryMode,
        templateUsed: sendRes.templateUsed ?? null,
        message: `OTP aapke WhatsApp (${maskedPhone}) par bhej diya gaya hai! (10 min valid)`,
      });
    }

    if (req.method === "POST" && pathname === "/api/auth/reset-pin") {
      const body = await readJsonBody<{ otp?: string; newPin?: string }>(req);
      const otp = (body.otp ?? "").trim();
      const newPin = (body.newPin ?? "").trim();

      if (!/^\d{6}$/.test(otp)) {
        return sendJson(res, 400, { error: "6-digit OTP daalein." });
      }
      if (!/^\d{4,8}$/.test(newPin)) {
        return sendJson(res, 400, { error: "Naya PIN 4 se 8 digits ka hona chahiye." });
      }

      const record = engine.getPinResetOtp();
      if (!record) {
        return sendJson(res, 400, { error: "Pehle OTP request karein." });
      }
      if (Date.now() > new Date(record.expiresAtIso).getTime()) {
        engine.setPinResetOtp(null);
        await flushSupabaseIfDirty(activeWs);
        return sendJson(res, 400, { error: "OTP expire ho gaya. Naya OTP mangwayein." });
      }
      if (record.attempts >= 5) {
        engine.setPinResetOtp(null);
        await flushSupabaseIfDirty(activeWs);
        return sendJson(res, 429, { error: "Bahut zyada galat tries. Naya OTP mangwayein." });
      }

      if (!verifyPinHash(otp, record.otpHash)) {
        engine.setPinResetOtp({ ...record, attempts: record.attempts + 1 });
        await flushSupabaseIfDirty(activeWs);
        return sendJson(res, 401, { error: "Galat OTP. Dubara check karein." });
      }

      const hashed = hashPin(newPin);
      engine.setAppPinHash(hashed);
      await flushSupabaseIfDirty(activeWs);
      const secureAttr = isVercel ? "; Secure" : "";
      const token = signAuthCookie(hashed);
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Set-Cookie": `db_auth=${token}; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=604800`,
      });
      return res.end(JSON.stringify({ ok: true, message: "PIN reset ho gaya! ✅" }));
    }

    if (req.method === "POST" && pathname === "/api/auth/logout") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Set-Cookie": "db_auth=; Path=/; HttpOnly; Max-Age=0",
      });
      return res.end(JSON.stringify({ ok: true }));
    }

    // Protect all private data routes when PIN is configured (keep Meta Webhook, SaaS login & static PWA public)
    const isPublicRoute =
      pathname === "/" ||
      pathname === "/index.html" ||
      pathname === "/welcome" ||
      pathname === "/welcome.html" ||
      pathname === "/login" ||
      pathname === "/login.html" ||
      pathname === "/pro" ||
      pathname === "/pro.html" ||
      pathname === "/manifest.json" ||
      pathname === "/sw.js" ||
      pathname === "/icon.svg" ||
      pathname === "/icon-192.png" ||
      pathname === "/icon-512.png" ||
      pathname === "/icon-maskable-512.png" ||
      pathname === "/api/webhook/whatsapp" ||
      pathname === "/api/ecosystem/lead" ||
      pathname === "/api/ecosystem/booking-confirmed" ||
      pathname === "/api/saas/request-otp" ||
      pathname === "/api/saas/verify-otp" ||
      pathname === "/api/saas/login-pin" ||
      pathname === "/api/saas/me" ||
      pathname === "/api/saas/logout";
    if (!isPublicRoute && !isRequestAuthenticated(req, engine)) {
      return sendJson(res, 401, { error: "PIN required", pinRequired: true });
    }

    if (req.method === "GET" && pathname === "/api/briefing/today") {
      return sendJson(res, 200, engine.getDailyBriefing());
    }

    if (req.method === "GET" && pathname === "/api/silence-alerts") {
      const days = Number(url.searchParams.get("days") ?? 7);
      return sendJson(res, 200, { alerts: engine.getSilenceAlerts(days) });
    }

    // ─── Agentic Mode: 1-Tap Proactive Actions ──────────────────────────────
    if (req.method === "GET" && pathname === "/api/agent/actions") {
      return sendJson(res, 200, engine.getAgentActions());
    }

    if (req.method === "POST" && pathname === "/api/agent/actions/approve") {
      const body = await readJsonBody<{
        actionId?: string;
        threadId?: string;
        type?: import("./types.ts").AgentActionType;
        draftMessage?: string;
      }>(req);
      if (!body.actionId || !body.threadId || !body.type) {
        return sendJson(res, 400, { error: "actionId, threadId, and type are required." });
      }
      const approval = engine.approveAgentAction({
        actionId: body.actionId,
        threadId: body.threadId,
        type: body.type,
        draftMessage: body.draftMessage,
      });

      // If WhatsApp Cloud API (whatapi.in / Meta) is configured, attempt direct send first
      let apiSent = false;
      let apiDetail: string | null = null;
      if (body.type !== "AUTO_REMINDER" && getWhatsAppApiStatus().configured) {
        const thread = engine.getStateSummary().threads.find((t) => t.threadId === body.threadId);
        const text = body.draftMessage || thread?.signals.recommendedNextMessage || "";
        if (thread?.phone && text) {
          const sendRes = await sendWhatsAppTextMessage({ to: thread.phone, text });
          apiSent = sendRes.sent;
          apiDetail = sendRes.reason;
        }
      }

      return sendJson(res, 200, {
        ...approval,
        apiSent,
        apiDetail,
        message: apiSent
          ? `✅ WhatsApp Business API se direct bhej diya!`
          : approval.message,
      });
    }

    // ─── WhatsApp Cloud API (whatapi.in / Meta) Status & Direct Send Test ───
    if (req.method === "GET" && pathname === "/api/whatsapp/status") {
      return sendJson(res, 200, getWhatsAppApiStatus());
    }

    if (req.method === "POST" && pathname === "/api/whatsapp/send-test") {
      const body = await readJsonBody<{ to?: string; text?: string }>(req);
      if (!body.to?.trim() || !body.text?.trim()) {
        return sendJson(res, 400, { error: "Phone number ('to') aur message ('text') zaroori hain." });
      }
      const result = await sendWhatsAppTextMessage({ to: body.to, text: body.text });
      return sendJson(res, result.sent ? 200 : 502, result);
    }

    // ─── Dead-Lead Revival Engine (CSV -> Template/Text -> Reply Tracking) ──
    if (req.method === "GET" && pathname === "/api/revival") {
      return sendJson(res, 200, {
        leads: engine.getRevivalLeads(),
        stats: engine.getRevivalStats(),
        sampleCsv: SAMPLE_DEAD_LEADS_CSV,
      });
    }

    if (req.method === "POST" && pathname === "/api/revival/parse") {
      const body = await readJsonBody<{ rawText?: string }>(req);
      if (!body.rawText?.trim()) {
        return sendJson(res, 400, { error: "CSV rows paste ya upload karein (Name, Phone, Requirement)." });
      }
      const parsedLeads = parseDeadLeadsInput(body.rawText);
      if (parsedLeads.length === 0) {
        return sendJson(res, 400, { error: "Koi valid lead row nahi mili. Format: Name, +9198..., Requirement" });
      }
      engine.setRevivalLeads(parsedLeads);
      return sendJson(res, 200, {
        leads: parsedLeads,
        stats: engine.getRevivalStats(),
      });
    }

    if (req.method === "POST" && pathname === "/api/revival/send") {
      const body = await readJsonBody<{
        leadIds?: string[];
        templateName?: string;
        languageCode?: string;
      }>(req);
      const all = engine.getRevivalLeads();
      const targetIds = body.leadIds?.length ? new Set(body.leadIds) : null;
      const toSend = all.filter(
        (l) => l.status !== "REPLIED" && l.status !== "SENT" && (!targetIds || targetIds.has(l.id)),
      );
      if (toSend.length === 0) {
        return sendJson(res, 400, { error: "Send karne ke liye koi READY lead nahi hai." });
      }

      const tpl = body.templateName?.trim();
      const lang = body.languageCode?.trim() || "en";
      let sentCount = 0;
      let failedCount = 0;

      for (const lead of toSend.slice(0, 25)) {
        const resSend = tpl
          ? await sendWhatsAppTemplateMessage({
              to: lead.phone,
              templateName: tpl,
              languageCode: lang,
              bodyParams: [lead.name, lead.requirement],
            })
          : await sendWhatsAppTextMessage({ to: lead.phone, text: lead.draftMessage });

        if (resSend.sent) {
          lead.status = "SENT";
          lead.messageId = resSend.messageId;
          lead.sentAtIso = new Date().toISOString();
          lead.statusDetail = resSend.reason;
          sentCount += 1;
        } else {
          lead.status = "FAILED";
          lead.statusDetail = resSend.reason;
          failedCount += 1;
        }
      }

      engine.setRevivalLeads(all);
      return sendJson(res, 200, {
        ok: true,
        sentCount,
        failedCount,
        leads: all,
        stats: engine.getRevivalStats(),
      });
    }

    if (req.method === "POST" && pathname === "/api/revival/clear") {
      engine.setRevivalLeads([]);
      return sendJson(res, 200, { ok: true, leads: [], stats: engine.getRevivalStats() });
    }

    if (req.method === "POST" && pathname === "/api/agent/actions/dismiss") {
      const body = await readJsonBody<{ actionId?: string }>(req);
      if (!body.actionId) return sendJson(res, 400, { error: "actionId is required." });
      return sendJson(res, 200, engine.dismissAgentAction(body.actionId));
    }

    // ─── Morning Auto-Import Agent (Folder Watcher + Scheduler) ─────────────
    if (req.method === "GET" && pathname === "/api/agent/auto-import") {
      return sendJson(res, 200, autoImportAgent.getStatus());
    }

    if (req.method === "POST" && pathname === "/api/agent/auto-import/settings") {
      const body = await readJsonBody<{
        enabled?: boolean;
        watchFolder?: string;
        scheduleTime?: string;
      }>(req);
      return sendJson(res, 200, autoImportAgent.updateSettings(body));
    }

    if (req.method === "POST" && pathname === "/api/agent/auto-import/run") {
      const summary = await autoImportAgent.runNow("MANUAL");
      return sendJson(res, 200, { summary, status: autoImportAgent.getStatus() });
    }

    if (req.method === "GET" && pathname === "/api/state") {
      return sendJson(res, 200, {
        ...engine.getStateSummary(),
        callList: engine.getTopCallList(5),
      });
    }

    if (req.method === "POST" && pathname === "/api/settings") {
      const body = await readJsonBody<{
        brokerName?: string;
        leadPulseWebhookUrl?: string;
        whatsappVerifyToken?: string;
        geminiApiKey?: string;
        openaiApiKey?: string;
        reportPhone?: string | null;
        dailyReportsEnabled?: boolean;
      }>(req);
      engine.updateSettings(body);
      return sendJson(res, 200, { ok: true, aiEngine: engine.getActiveAiMode() });
    }

    // ─── Sales Agent Layer (Team Config & Buyer Assignment) ─────────────────
    if (req.method === "GET" && pathname === "/api/team") {
      return sendJson(res, 200, {
        ...engine.getTeamConfig(),
        agentBreakdown: engine.getAgentBreakdown(),
      });
    }

    if (req.method === "POST" && pathname === "/api/team/settings") {
      const body = await readJsonBody<{
        teamAgents?: string[];
        autoAssignRoundRobin?: boolean;
      }>(req);
      const updated = engine.updateTeamConfig(body);
      return sendJson(res, 200, { ok: true, ...updated });
    }

    // ─── Manual Preview & Send for Morning / Night Reports ──────────────────
    if (req.method === "GET" && pathname === "/api/reports/preview") {
      const type = url.searchParams.get("type") === "night" ? "night" : "morning";
      const reportText =
        type === "night"
          ? engine.buildNightWhatsAppReport()
          : engine.buildMorningWhatsAppReport();
      return sendJson(res, 200, { type, reportText, ...engine.getReportConfig() });
    }

    if (req.method === "POST" && pathname === "/api/reports/send-now") {
      const body = await readJsonBody<{ type?: "morning" | "night"; phone?: string }>(req);
      const type = body.type === "night" ? "night" : "morning";
      const cfg = engine.getReportConfig();
      const targetPhone = body.phone?.trim() || cfg.reportPhone;
      const reportText =
        type === "night"
          ? engine.buildNightWhatsAppReport()
          : engine.buildMorningWhatsAppReport();

      if (!targetPhone) {
        return sendJson(res, 400, { error: "Report WhatsApp number daalein.", reportText });
      }
      const bodyParams =
        type === "night"
          ? engine.getNightTemplateParams()
          : engine.getMorningTemplateParams();
      const sendRes = await sendWhatsAppSmartReport({
        to: targetPhone,
        kind: type,
        bodyParams,
        fallbackText: reportText,
      });
      return sendJson(res, sendRes.sent ? 200 : 502, {
        ok: sendRes.sent,
        type,
        reportText,
        ...sendRes,
      });
    }

    // (POST /api/webhook/whatsapp handled above fast-path)

    // PWA Web Share Target: receives WhatsApp "Export Chat", Call Audio & Email directly from phone Share Sheet
    if (req.method === "POST" && pathname === "/share-target") {
      const rawBuf = await readRawBody(req);
      const ct = req.headers["content-type"] ?? "";
      let imported = 0;

      if (ct.includes("multipart/form-data")) {
        const parsed = parseMultipartFormData(rawBuf, ct);
        const waInputs: Array<{ fileName: string; contentText?: string; zipBase64?: string }> = [];

        for (const f of parsed.files) {
          const lower = f.fileName.toLowerCase();
          if (lower.endsWith(".eml")) {
            const resEmail = engine.ingestEmail({
              consentAccepted: true,
              fileName: f.fileName,
              rawEmlOrText: f.data.toString("utf8"),
            });
            imported += resEmail.importedMessages ?? 1;
          } else if (/\.(mp3|wav|m4a|ogg|opus|webm)$/.test(lower)) {
            const resCall = await engine.ingestCallRecording({
              consentAccepted: true,
              buyerName: parsed.fields.title?.trim() || inferBuyerNameFromAudioFile(f.fileName),
              audioFileName: f.fileName,
              audioBase64: f.data.toString("base64"),
              mimeType: f.mimeType || "audio/mpeg",
            });
            imported += resCall.importedMessages ?? 1;
          } else if (lower.endsWith(".zip")) {
            waInputs.push({ fileName: f.fileName, zipBase64: f.data.toString("base64") });
          } else {
            waInputs.push({ fileName: f.fileName, contentText: f.data.toString("utf8") });
          }
        }

        if (waInputs.length === 0 && parsed.files.length === 0 && parsed.fields.text) {
          waInputs.push({ fileName: `${parsed.fields.title || "Shared Chat"}.txt`, contentText: parsed.fields.text });
        }
        if (waInputs.length > 0) {
          const resIng = engine.ingestExports(waInputs, undefined, true, false);
          imported += resIng.importedMessages;
        }
      }

      res.writeHead(303, { Location: `/?shared=1&imported=${imported}` });
      return res.end();
    }

    if (req.method === "POST" && pathname === "/api/ingest/sample") {
      const body = await readJsonBody<{ consentAccepted?: boolean }>(req);
      const result = await engine.loadSampleChats(Boolean(body.consentAccepted));
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && pathname === "/api/ingest/call") {
      const body = await readJsonBody<{
        consentAccepted?: boolean;
        buyerName?: string;
        audioFileName?: string;
        audioBase64?: string;
        mimeType?: string;
        transcriptText?: string;
        callDateIso?: string;
      }>(req);
      const result = await engine.ingestCallRecording({
        consentAccepted: Boolean(body.consentAccepted),
        buyerName: body.buyerName ?? "Call Buyer",
        audioFileName: body.audioFileName,
        audioBase64: body.audioBase64,
        mimeType: body.mimeType,
        transcriptText: body.transcriptText,
        callDateIso: body.callDateIso,
      });
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && pathname === "/api/ingest/email") {
      const body = await readJsonBody<{
        consentAccepted?: boolean;
        fileName?: string;
        rawEmlOrText?: string;
        buyerNameOverride?: string;
      }>(req);
      const result = engine.ingestEmail({
        consentAccepted: Boolean(body.consentAccepted),
        fileName: body.fileName,
        rawEmlOrText: body.rawEmlOrText ?? "",
        buyerNameOverride: body.buyerNameOverride,
      });
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && pathname === "/api/ingest/upload") {
      const body = await readJsonBody<{
        consentAccepted?: boolean;
        brokerName?: string;
        replaceExisting?: boolean;
        files?: Array<{
          fileName: string;
          contentText?: string;
          zipBase64?: string;
          buyerNameOverride?: string;
        }>;
      }>(req);
      const result = engine.ingestExports(
        body.files ?? [],
        body.brokerName,
        Boolean(body.consentAccepted),
        Boolean(body.replaceExisting),
      );
      return sendJson(res, 200, result);
    }

    if (req.method === "PATCH" && pathname.startsWith("/api/threads/") && pathname.endsWith("/phone")) {
      const threadId = pathname.split("/")[3];
      const body = await readJsonBody<{ phone?: string }>(req);
      if (!body.phone?.trim()) return sendJson(res, 400, { error: "phone is required." });
      const thread = engine.updateThreadPhone(threadId, body.phone);
      return sendJson(res, 200, { thread });
    }

    if (
      (req.method === "PATCH" || req.method === "POST") &&
      pathname.startsWith("/api/threads/") &&
      pathname.endsWith("/assign")
    ) {
      const threadId = pathname.split("/")[3];
      const body = await readJsonBody<{ agentName?: string | null }>(req);
      const thread = engine.assignThreadAgent(threadId, body.agentName ?? null);
      return sendJson(res, 200, {
        ok: true,
        thread,
        teamAgents: engine.getTeamConfig().teamAgents,
        agentBreakdown: engine.getAgentBreakdown(),
      });
    }

    if (req.method === "GET" && pathname.startsWith("/api/threads/") && pathname.endsWith("/messages")) {
      const threadId = pathname.split("/")[3];
      return sendJson(res, 200, { messages: engine.getThreadMessages(threadId) });
    }

    if (
      (req.method === "GET" || req.method === "POST") &&
      pathname.startsWith("/api/threads/") &&
      pathname.endsWith("/intelligence")
    ) {
      const threadId = pathname.split("/")[3];
      const brief = await engine.analyzeThreadIntelligence(threadId);
      return sendJson(res, 200, brief);
    }

    if (req.method === "POST" && pathname.startsWith("/api/threads/") && pathname.endsWith("/sync-leadpulse")) {
      const threadId = pathname.split("/")[3];
      const result = await engine.syncThreadToLeadPulse(threadId);
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && pathname.startsWith("/api/threads/") && pathname.endsWith("/sync-crm")) {
      const threadId = pathname.split("/")[3];
      const result = await engine.syncThreadToCrm(threadId);
      return sendJson(res, result.synced ? 200 : 502, result);
    }

    if (
      req.method === "DELETE" &&
      pathname.startsWith("/api/threads/") &&
      pathname.split("/").length === 4
    ) {
      const threadId = pathname.split("/")[3];
      const result = engine.deleteThread(threadId);
      return sendJson(res, result.deleted ? 200 : 404, {
        ok: result.deleted,
        ...result,
        agentBreakdown: engine.getAgentBreakdown(),
      });
    }

    if (req.method === "POST" && pathname === "/api/ask") {
      const body = await readJsonBody<{ question?: string }>(req);
      if (!body.question?.trim()) {
        return sendJson(res, 400, { error: "Question is required." });
      }
      const answer = await engine.answerHinglishQuestion(body.question);
      return sendJson(res, 200, answer);
    }

    if (req.method === "POST" && pathname === "/api/voice-visit/parse") {
      const body = await readJsonBody<{ transcript?: string }>(req);
      if (!body.transcript?.trim()) {
        return sendJson(res, 400, { error: "Voice transcript is required." });
      }
      const draft = engine.parseVoiceVisitNote(body.transcript);
      return sendJson(res, 200, draft);
    }

    if (req.method === "POST" && pathname === "/api/voice-visit/confirm") {
      const body = await readJsonBody<VoiceVisitDraft>(req);
      const saved = engine.confirmVoiceVisit(body);
      return sendJson(res, 200, saved);
    }

    if (req.method === "POST" && pathname === "/api/video-report/analyze") {
      const body = await readJsonBody<{
        propertyTitle?: string;
        locality?: string;
        bhk?: number;
        askingPriceLakhs?: number;
        brokerNotes?: string;
        frames?: Array<{ index: number; timestampLabel: string; jpegBase64: string }>;
      }>(req);
      const report = await engine.analyzeVideoWalkthrough({
        propertyTitle: body.propertyTitle,
        locality: body.locality,
        bhk: body.bhk,
        askingPriceLakhs: body.askingPriceLakhs,
        brokerNotes: body.brokerNotes,
        frames: body.frames ?? [],
      });
      return sendJson(res, 200, report);
    }

    if (req.method === "POST" && pathname === "/api/video-report/add-inventory") {
      const body = await readJsonBody<{
        title: string;
        locality: string;
        bhk: number;
        priceLakhs: number;
        highlights: string;
      }>(req);
      const item = engine.addPropertyToInventory(body);
      return sendJson(res, 200, { item });
    }

    if (req.method === "DELETE" && pathname.startsWith("/api/inventory/")) {
      const id = pathname.split("/")[3];
      const deleted = engine.deleteInventoryItem(id);
      return sendJson(res, deleted ? 200 : 404, { deleted });
    }

    if (req.method === "POST" && pathname.startsWith("/api/reminders/") && pathname.endsWith("/toggle")) {
      const id = pathname.split("/")[3];
      const reminder = engine.toggleReminderStatus(id);
      return sendJson(res, 200, { reminder });
    }

    if (req.method === "POST" && pathname === "/api/reminders/auto") {
      const body = await readJsonBody<{
        threadId?: string;
        triggerType?: "CALL" | "VISIT" | "MANUAL";
        dueDateLabel?: string;
        customNote?: string;
      }>(req);
      if (!body.threadId) return sendJson(res, 400, { error: "threadId is required." });
      const reminder = engine.createAutoReminder({
        threadId: body.threadId,
        triggerType: body.triggerType ?? "MANUAL",
        dueDateLabel: body.dueDateLabel,
        customNote: body.customNote,
      });
      return sendJson(res, 200, { reminder });
    }

    if (req.method === "POST" && pathname === "/api/data/clear") {
      engine.clearAllCustomerData();
      return sendJson(res, 200, { ok: true });
    }

    // ─── Commission Tracker routes ───────────────────────────────────────────
    if (req.method === "GET" && pathname === "/api/deals") {
      return sendJson(res, 200, engine.getCommissionSummary());
    }

    if (req.method === "POST" && pathname === "/api/deals") {
      const body = await readJsonBody<{
        buyerName?: string;
        threadId?: string;
        propertyTitle?: string;
        locality?: string;
        bhk?: number;
        salePriceLakhs?: number;
        agreedCommissionPct?: number;
        builderOfferedCommissionPct?: number;
        status?: string;
        notes?: string;
      }>(req);
      if (!body.buyerName?.trim())       return sendJson(res, 400, { error: "buyerName is required." });
      if (!body.propertyTitle?.trim())   return sendJson(res, 400, { error: "propertyTitle is required." });
      if (!body.salePriceLakhs)          return sendJson(res, 400, { error: "salePriceLakhs is required." });
      if (!body.agreedCommissionPct)     return sendJson(res, 400, { error: "agreedCommissionPct is required." });
      const deal = engine.logDeal({
        buyerName: body.buyerName,
        threadId: body.threadId,
        propertyTitle: body.propertyTitle,
        locality: body.locality ?? "",
        bhk: body.bhk,
        salePriceLakhs: body.salePriceLakhs,
        agreedCommissionPct: body.agreedCommissionPct,
        builderOfferedCommissionPct: body.builderOfferedCommissionPct ?? body.agreedCommissionPct,
        status: (body.status as import("./types.ts").DealStatus) ?? "NEGOTIATING",
        notes: body.notes,
      });
      return sendJson(res, 200, { deal });
    }

    if (req.method === "PATCH" && pathname.startsWith("/api/deals/") && pathname.endsWith("/status")) {
      const dealId = pathname.split("/")[3];
      const body = await readJsonBody<{ status?: string }>(req);
      if (!body.status) return sendJson(res, 400, { error: "status is required." });
      const deal = engine.updateDealStatus(dealId, body.status as import("./types.ts").DealStatus);
      return sendJson(res, 200, { deal });
    }

    if (req.method === "DELETE" && pathname.startsWith("/api/deals/")) {
      const dealId = pathname.split("/")[3];
      const deleted = engine.deleteDeal(dealId);
      return sendJson(res, deleted ? 200 : 404, { deleted });
    }

    // ─── Ecosystem Bridge: Status, Settings & Inbound Lead/Booking Routes ───
    const isEcosystemAuthorized = (): boolean => {
      if (isRequestAuthenticated(req, engine)) return true;
      const expected = process.env.ECOSYSTEM_SECRET?.trim();
      if (!expected) return false;
      const actual = String(req.headers["x-ecosystem-secret"] || "").trim();
      if (!actual || actual.length !== expected.length) return false;
      return timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
    };

    if (req.method === "GET" && pathname === "/api/ecosystem/status") {
      return sendJson(res, 200, engine.getEcosystemStatus());
    }

    if (req.method === "POST" && pathname === "/api/ecosystem/settings") {
      const body = await readJsonBody<{
        leadPulseWebhookUrl?: string;
        builderPulseUrl?: string;
        crmApiUrl?: string;
        crmTenantSlug?: string;
      }>(req);
      return sendJson(res, 200, { ok: true, ...engine.updateEcosystemConfig(body) });
    }

    if (req.method === "POST" && pathname === "/api/ecosystem/lead") {
      if (!isEcosystemAuthorized()) {
        return sendJson(res, 401, { error: "Valid x-ecosystem-secret or PIN session required." });
      }
      const body = await readJsonBody<{
        source?: string;
        leadName?: string;
        name?: string;
        phone?: string;
        leadPhone?: string;
        email?: string;
        channel?: "WHATSAPP" | "CALL" | "EMAIL";
        message?: string;
        rawInquiry?: string;
        assignedAgent?: string;
        sentAtIso?: string;
      }>(req);
      const msg = (body.message || body.rawInquiry || "").trim();
      const leadName = (body.leadName || body.name || "").trim();
      if (!leadName || !msg) {
        return sendJson(res, 400, { error: "leadName and message (or rawInquiry) required." });
      }
      const result = engine.ingestEcosystemLead({
        source: body.source || "LEADPULSE",
        leadName,
        phone: body.phone || body.leadPhone || null,
        email: body.email || null,
        channel: body.channel,
        message: msg,
        assignedAgent: body.assignedAgent || null,
        sentAtIso: body.sentAtIso,
      });
      return sendJson(res, 200, result);
    }

    // ─── Ecosystem: Push buyer to BuilderPulse ──────────────────────────────
    if (req.method === "POST" && pathname.startsWith("/api/threads/") && pathname.endsWith("/push-to-builder")) {
      const threadId = pathname.split("/")[3];
      const body = await readJsonBody<{
        builderPulseUrl?: string;
        propertyTitle?: string;
        execName?: string;
      }>(req);
      const result = await engine.pushToBuilderPulse(threadId, body);
      return sendJson(res, result.ok ? 200 : 502, result);
    }

    // ─── Ecosystem: Receive booking confirmation from BuilderPulse ──────────
    if (req.method === "POST" && pathname === "/api/ecosystem/booking-confirmed") {
      if (!isEcosystemAuthorized()) {
        return sendJson(res, 401, { error: "Valid x-ecosystem-secret or PIN session required." });
      }
      const body = await readJsonBody<{
        threadId?: string;
        buyerName?: string;
        propertyTitle?: string;
        salePriceLakhs?: number;
        agreedCommissionPct?: number;
        builderOfferedCommissionPct?: number;
      }>(req);
      if (!body.threadId && !body.buyerName) {
        return sendJson(res, 400, { error: "threadId or buyerName required." });
      }
      // Auto-log commission deal
      if (body.salePriceLakhs && body.agreedCommissionPct) {
        const deal = engine.logDeal({
          buyerName: body.buyerName ?? "Buyer",
          threadId: body.threadId,
          propertyTitle: body.propertyTitle ?? "Builder Property",
          locality: "",
          salePriceLakhs: body.salePriceLakhs,
          agreedCommissionPct: body.agreedCommissionPct,
          builderOfferedCommissionPct: body.builderOfferedCommissionPct ?? body.agreedCommissionPct,
          status: "REGISTERED",
          notes: "Auto-logged via BuilderPulse ecosystem bridge",
        });
        return sendJson(res, 200, { ok: true, deal, message: "Commission deal auto-logged!" });
      }
      return sendJson(res, 200, { ok: true, message: "Booking confirmed received." });
    }

    if (req.method === "POST" && pathname === "/api/pitch/generate") {
      const body = await readJsonBody<{
        threadId?: string;
        propertyId?: string;
        visitSlot?: string;
      }>(req);
      if (!body.threadId) {
        return sendJson(res, 400, { error: "threadId is required." });
      }
      const pitch = await engine.generatePersonalizedBuyerScript(
        body.threadId,
        body.propertyId,
        body.visitSlot?.trim() || "kal shaam 5 baje",
      );
      return sendJson(res, 200, pitch);
    }

    if (req.method === "POST" && pathname === "/api/roleplay/start") {
      const body = await readJsonBody<{
        repName?: string;
        personaId?: ToughPersonaId;
        propertyId?: string;
        threadId?: string;
      }>(req);
      const session = engine.startRolePlay(body);
      return sendJson(res, 200, { session });
    }

    if (req.method === "POST" && pathname === "/api/roleplay/turn") {
      const body = await readJsonBody<{ sessionId?: string; message?: string }>(req);
      if (!body.sessionId || !body.message?.trim()) {
        return sendJson(res, 400, { error: "sessionId and message are required." });
      }
      const result = await engine.submitRolePlayTurn(body.sessionId, body.message);
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && pathname === "/api/roleplay/evaluate") {
      const body = await readJsonBody<{ sessionId?: string }>(req);
      if (!body.sessionId) {
        return sendJson(res, 400, { error: "sessionId is required." });
      }
      const result = engine.finishRolePlay(body.sessionId);
      return sendJson(res, 200, result);
    }

    if (req.method === "POST" && pathname === "/api/staging/generate") {
      const body = await readJsonBody<{
        roomType?: string;
        style?: StagingStyle;
        propertyTitle?: string;
        imageBase64?: string;
        mimeType?: string;
      }>(req);
      const result = await engine.stageEmptyRoom(body);
      return sendJson(res, 200, result);
    }

    if (req.method === "GET" && pathname === "/manifest.json") {
      res.writeHead(200, { "Content-Type": "application/manifest+json; charset=utf-8" });
      return res.end(fs.readFileSync(path.join(publicDir, "manifest.json"), "utf8"));
    }

    if (req.method === "GET" && pathname === "/sw.js") {
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
      return res.end(fs.readFileSync(path.join(publicDir, "sw.js"), "utf8"));
    }

    if (req.method === "GET" && pathname === "/icon.svg") {
      res.writeHead(200, { "Content-Type": "image/svg+xml; charset=utf-8" });
      return res.end(fs.readFileSync(path.join(publicDir, "icon.svg"), "utf8"));
    }

    if (
      req.method === "GET" &&
      (pathname === "/icon-192.png" ||
        pathname === "/icon-512.png" ||
        pathname === "/icon-maskable-512.png")
    ) {
      const fileName = pathname.slice(1);
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Cache-Control": "public, max-age=86400",
      });
      return res.end(fs.readFileSync(path.join(publicDir, fileName)));
    }

    // Serve WhatsApp OTP Broker Login Page
    if (req.method === "GET" && (pathname === "/login" || pathname === "/login.html")) {
      const loginPath = path.join(publicDir, "login.html");
      const html = fs.readFileSync(loginPath, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }

    // Serve Landing & Pricing Page
    if (req.method === "GET" && (pathname === "/welcome" || pathname === "/welcome.html")) {
      const welcomePath = path.join(publicDir, "welcome.html");
      const html = fs.readFileSync(welcomePath, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }

    // Serve Full Pro Dashboard UI
    if (req.method === "GET" && (pathname === "/pro" || pathname === "/pro.html")) {
      const proPath = path.join(publicDir, "pro.html");
      const html = fs.readFileSync(proPath, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }

    // Serve Simple Common-User UI
    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      const htmlPath = path.join(publicDir, "index.html");
      const html = fs.readFileSync(htmlPath, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }

    return sendJson(res, 404, { error: "Not found" });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return sendJson(res, 400, { error: message });
  } finally {
    await flushSupabaseIfDirty(activeWs);
  }
}
