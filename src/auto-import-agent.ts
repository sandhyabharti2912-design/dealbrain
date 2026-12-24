import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DealBrainEngine } from "./deal-brain-engine.ts";

const AUDIO_MIME_MAP: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".opus": "audio/opus",
  ".webm": "audio/webm",
};

export interface AutoImportRunSummary {
  atIso: string;
  trigger: "SCHEDULE" | "MANUAL";
  scannedFiles: number;
  importedFiles: number;
  importedMessages: number;
  skippedFiles: number;
  byChannel: {
    whatsapp: number;
    calls: number;
    emails: number;
  };
  errors: string[];
}

export interface AutoImportState {
  enabled: boolean;
  watchFolder: string;
  scheduleTime: string; // "HH:MM" 24-hour local time
  lastRunAtIso: string | null;
  lastRunDateKey: string | null;
  importedHashes: string[];
  history: AutoImportRunSummary[];
}

export function inferBuyerNameFromAudioFile(fileName: string): string {
  const base = path.basename(fileName, path.extname(fileName));
  const cleaned = base
    .replace(/^(call[_\s-]*recording|recording|call|audio|rec)[_\s-]*/i, "")
    .replace(/[_\s-]*\d{6,14}$/g, "")
    .replace(/[_\s-]*\d{1,2}[-_/]\d{1,2}[-_/]\d{2,4}$/g, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length >= 2 ? cleaned : "Call Buyer";
}

export class AutoImportAgent {
  private readonly statePath: string;
  private readonly engine: DealBrainEngine;
  private readonly defaultWatchFolder: string;
  private state: AutoImportState;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(opts: { dataDir: string; defaultWatchFolder: string; engine: DealBrainEngine }) {
    this.engine = opts.engine;
    this.defaultWatchFolder = opts.defaultWatchFolder;
    this.statePath = path.join(opts.dataDir, "auto-import-state.json");
    this.state = this.loadState();
    this.ensureWatchFolder(this.state.watchFolder);
  }

  private ensureWatchFolder(folderPath: string) {
    try {
      fs.mkdirSync(folderPath, { recursive: true });
      const guidePath = path.join(folderPath, "README.txt");
      fs.writeFileSync(
        guidePath,
        [
          "DealBrain — Super Inbox (WhatsApp + Call Recording + Email)",
          "-----------------------------------------------------------",
          "Is folder mein teeno channels ki files daal sakte hain:",
          "  1) WhatsApp exports: .txt / .zip",
          "  2) Call recordings:  .mp3 / .wav / .m4a / .ogg / .opus / .webm",
          "     (Tip: file ka naam 'Sharma Ji.mp3' rakhein to buyer khud match hoga)",
          "  3) Emails:           .eml",
          "",
          "DealBrain Agent har roz subah set time par (default 08:30 AM)",
          "saari nayi files ko merge karke 1-Tap Agent Actions taiyaar karega.",
          "Already imported files duplicate nahi hoti hain.",
        ].join("\n"),
        "utf8",
      );
    } catch {
      // Invalid custom path will be surfaced via status/run response
    }
  }

  private localDateKey(d = new Date()): string {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  private localHHMM(d = new Date()): string {
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  private getFileChannel(fileName: string): "WHATSAPP" | "CALL" | "EMAIL" | null {
    const lower = fileName.toLowerCase();
    if (lower === "readme.txt") return null;
    if (lower.endsWith(".eml")) return "EMAIL";
    if (lower.endsWith(".txt") || lower.endsWith(".zip")) return "WHATSAPP";
    const ext = path.extname(lower);
    if (ext in AUDIO_MIME_MAP) return "CALL";
    return null;
  }

  private countPendingFiles(): {
    totalSupported: number;
    newPending: number;
    pendingByChannel: { whatsapp: number; calls: number; emails: number };
    folderExists: boolean;
  } {
    const pendingByChannel = { whatsapp: 0, calls: 0, emails: 0 };
    if (!fs.existsSync(this.state.watchFolder)) {
      return { totalSupported: 0, newPending: 0, pendingByChannel, folderExists: false };
    }
    const known = new Set(this.state.importedHashes);
    let totalSupported = 0;
    let newPending = 0;

    try {
      const entries = fs.readdirSync(this.state.watchFolder, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const ch = this.getFileChannel(entry.name);
        if (!ch) continue;
        totalSupported += 1;
        const buf = fs.readFileSync(path.join(this.state.watchFolder, entry.name));
        const hash = createHash("sha256").update(buf).digest("hex");
        if (!known.has(hash)) {
          newPending += 1;
          if (ch === "WHATSAPP") pendingByChannel.whatsapp += 1;
          if (ch === "CALL") pendingByChannel.calls += 1;
          if (ch === "EMAIL") pendingByChannel.emails += 1;
        }
      }
    } catch {
      return { totalSupported: 0, newPending: 0, pendingByChannel, folderExists: false };
    }

    return { totalSupported, newPending, pendingByChannel, folderExists: true };
  }

  private computeNextRunLabel(): string {
    if (!this.state.enabled) return "Paused (Off)";
    const now = new Date();
    const [hh, mm] = this.state.scheduleTime.split(":").map((v) => Number(v) || 0);
    const target = new Date(now);
    target.setHours(hh, mm, 0, 0);
    const isToday = target.getTime() > now.getTime() && this.state.lastRunDateKey !== this.localDateKey(now);
    return isToday ? `Aaj ${this.state.scheduleTime}` : `Kal subah ${this.state.scheduleTime}`;
  }

  public getStatus() {
    const counts = this.countPendingFiles();
    return {
      enabled: this.state.enabled,
      watchFolder: this.state.watchFolder,
      scheduleTime: this.state.scheduleTime,
      lastRunAtIso: this.state.lastRunAtIso,
      nextRunLabel: this.computeNextRunLabel(),
      folderExists: counts.folderExists,
      totalFilesInFolder: counts.totalSupported,
      pendingNewFiles: counts.newPending,
      pendingByChannel: counts.pendingByChannel,
      totalImportedUniqueFiles: this.state.importedHashes.length,
      lastSummary: this.state.history[0] ?? null,
      history: this.state.history.slice(0, 5),
    };
  }

  public updateSettings(opts: {
    enabled?: boolean;
    watchFolder?: string;
    scheduleTime?: string;
  }) {
    if (typeof opts.enabled === "boolean") this.state.enabled = opts.enabled;
    if (opts.scheduleTime && /^\d{2}:\d{2}$/.test(opts.scheduleTime.trim())) {
      this.state.scheduleTime = opts.scheduleTime.trim();
    }
    if (opts.watchFolder !== undefined && opts.watchFolder.trim()) {
      this.state.watchFolder = path.resolve(opts.watchFolder.trim());
      this.ensureWatchFolder(this.state.watchFolder);
    }
    this.saveState();
    return this.getStatus();
  }

  public async runNow(trigger: "SCHEDULE" | "MANUAL" = "MANUAL"): Promise<AutoImportRunSummary> {
    if (this.running) {
      return {
        atIso: new Date().toISOString(),
        trigger,
        scannedFiles: 0,
        importedFiles: 0,
        importedMessages: 0,
        skippedFiles: 0,
        byChannel: { whatsapp: 0, calls: 0, emails: 0 },
        errors: ["Import already running."],
      };
    }

    this.running = true;
    const summary: AutoImportRunSummary = {
      atIso: new Date().toISOString(),
      trigger,
      scannedFiles: 0,
      importedFiles: 0,
      importedMessages: 0,
      skippedFiles: 0,
      byChannel: { whatsapp: 0, calls: 0, emails: 0 },
      errors: [],
    };

    try {
      if (!fs.existsSync(this.state.watchFolder)) {
        summary.errors.push(`Folder not found: ${this.state.watchFolder}`);
        return summary;
      }

      const known = new Set(this.state.importedHashes);
      const entries = fs.readdirSync(this.state.watchFolder, { withFileTypes: true });
      const waInputs: Array<{ fileName: string; contentText?: string; zipBase64?: string }> = [];
      const waHashes: string[] = [];

      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const ch = this.getFileChannel(entry.name);
        if (!ch) continue;
        summary.scannedFiles += 1;

        const fullPath = path.join(this.state.watchFolder, entry.name);
        try {
          const buf = fs.readFileSync(fullPath);
          const hash = createHash("sha256").update(buf).digest("hex");
          if (known.has(hash)) {
            summary.skippedFiles += 1;
            continue;
          }

          if (ch === "EMAIL") {
            const res = this.engine.ingestEmail({
              consentAccepted: true,
              fileName: entry.name,
              rawEmlOrText: buf.toString("utf8"),
            });
            summary.importedFiles += 1;
            summary.byChannel.emails += 1;
            summary.importedMessages += res.importedMessages ?? 1;
            known.add(hash);
            this.state.importedHashes.push(hash);
          } else if (ch === "CALL") {
            const ext = path.extname(entry.name).toLowerCase();
            const stat = fs.statSync(fullPath);
            const buyerName = inferBuyerNameFromAudioFile(entry.name);
            const res = await this.engine.ingestCallRecording({
              consentAccepted: true,
              buyerName,
              audioFileName: entry.name,
              audioBase64: buf.toString("base64"),
              mimeType: AUDIO_MIME_MAP[ext] ?? "audio/mpeg",
              callDateIso: stat.mtime.toISOString(),
            });
            summary.importedFiles += 1;
            summary.byChannel.calls += 1;
            summary.importedMessages += res.importedMessages ?? 1;
            known.add(hash);
            this.state.importedHashes.push(hash);
          } else if (entry.name.toLowerCase().endsWith(".zip")) {
            waInputs.push({ fileName: entry.name, zipBase64: buf.toString("base64") });
            waHashes.push(hash);
          } else {
            waInputs.push({ fileName: entry.name, contentText: buf.toString("utf8") });
            waHashes.push(hash);
          }
        } catch (err) {
          summary.errors.push(`${entry.name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (waInputs.length > 0) {
        try {
          const res = this.engine.ingestExports(waInputs, undefined, true, false);
          summary.importedFiles += waInputs.length;
          summary.byChannel.whatsapp += waInputs.length;
          summary.importedMessages += res.importedMessages ?? 0;
          for (const h of waHashes) {
            if (!this.state.importedHashes.includes(h)) this.state.importedHashes.push(h);
          }
        } catch (err) {
          summary.errors.push(`WhatsApp batch: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      this.state.lastRunAtIso = summary.atIso;
      if (trigger === "SCHEDULE") {
        this.state.lastRunDateKey = this.localDateKey();
      }
      this.state.history.unshift(summary);
      this.state.history = this.state.history.slice(0, 10);
      this.saveState();
      return summary;
    } finally {
      this.running = false;
    }
  }

  public start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (!this.state.enabled) return;
      const now = new Date();
      const todayKey = this.localDateKey(now);
      if (this.state.lastRunDateKey === todayKey) return;
      if (this.localHHMM(now) === this.state.scheduleTime) {
        void this.runNow("SCHEDULE").then((res) => {
          console.log(
            `[AutoImportAgent] Scheduled run (${this.state.scheduleTime}): WA=${res.byChannel.whatsapp}, Calls=${res.byChannel.calls}, Emails=${res.byChannel.emails}, msgs=${res.importedMessages}, skipped=${res.skippedFiles}.`,
          );
        });
      }
    }, 30_000);
    this.timer.unref?.();
  }

  public stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private loadState(): AutoImportState {
    if (fs.existsSync(this.statePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.statePath, "utf8")) as Partial<AutoImportState>;
        return {
          enabled: parsed.enabled ?? true,
          watchFolder: parsed.watchFolder || this.defaultWatchFolder,
          scheduleTime: parsed.scheduleTime || "08:30",
          lastRunAtIso: parsed.lastRunAtIso ?? null,
          lastRunDateKey: parsed.lastRunDateKey ?? null,
          importedHashes: Array.isArray(parsed.importedHashes) ? parsed.importedHashes : [],
          history: Array.isArray(parsed.history) ? parsed.history : [],
        };
      } catch {
        // Fallback to defaults
      }
    }
    return {
      enabled: true,
      watchFolder: this.defaultWatchFolder,
      scheduleTime: "08:30",
      lastRunAtIso: null,
      lastRunDateKey: null,
      importedHashes: [],
      history: [],
    };
  }

  private saveState() {
    const tmp = `${this.statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
    fs.renameSync(tmp, this.statePath);
  }
}
