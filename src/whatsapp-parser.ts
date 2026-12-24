import { inflateRawSync } from "node:zlib";
import { scrubSensitivePii } from "./pii-scrubber.ts";

export interface ParsedRawWhatsAppMessage {
  sender: string;
  sentAtIso: string;
  displayTime: string;
  rawText: string;
  maskedText: string;
  isVoiceNotePlaceholder: boolean;
  piiRedactedCount: number;
}

export interface ParsedWhatsAppChat {
  sourceName: string;
  inferredBuyerName: string;
  messages: ParsedRawWhatsAppMessage[];
}

// Android: "14/11/25, 4:12 pm - Sharma Ji: text" or "14/11/2025, 16:12 - Sharma Ji: text"
const ANDROID_LINE_RE =
  /^(\d{1,2}\/\d{1,2}\/\d{2,4}),\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[apAP][mM])?)\s+-\s+([^:]+?):\s+(.*)$/;

// iOS: "[14/11/25, 4:12:09 PM] Sharma Ji: text"
const IOS_LINE_RE =
  /^\[(\d{1,2}\/\d{1,2}\/\d{2,4}),\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[apAP][mM])?)\]\s+([^:]+?):\s+(.*)$/;

// System lines without colon after sender (e.g., "14/11/25, 4:10 pm - Messages and calls are end-to-end encrypted.")
const SYSTEM_LINE_RE =
  /^(?:\[)?(\d{1,2}\/\d{1,2}\/\d{2,4}),\s+(\d{1,2}:\d{2}(?::\d{2})?(?:\s*[apAP][mM])?)(?:\]\s+|\s+-\s+)(.+)$/;

const SYSTEM_MARKERS = [
  "messages and calls are end-to-end encrypted",
  "created group",
  "added you",
  "changed the subject",
  "changed this group",
  "security code changed",
];

function parseWhatsAppDateTime(dateStr: string, timeStr: string): string {
  const parts = dateStr.split("/").map(Number);
  let day = parts[0];
  let month = parts[1];
  let year = parts[2];

  // Handle US mm/dd/yy fallback if middle part > 12
  if (month > 12 && day <= 12) {
    const tmp = day;
    day = month;
    month = tmp;
  }
  if (year < 100) year += 2000;

  const tMatch = timeStr.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]m)?$/i);
  let hour = tMatch ? Number(tMatch[1]) : 12;
  const min = tMatch ? Number(tMatch[2]) : 0;
  const sec = tMatch && tMatch[3] ? Number(tMatch[3]) : 0;
  const ampm = tMatch?.[4]?.toLowerCase();

  if (ampm === "pm" && hour < 12) hour += 12;
  if (ampm === "am" && hour === 12) hour = 0;

  // Build IST (+05:30) timestamp converted to ISO UTC
  const pad = (n: number) => String(n).padStart(2, "0");
  const isoIst = `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(min)}:${pad(sec)}+05:30`;
  const parsed = new Date(isoIst);
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

function isVoicePlaceholder(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes(".opus") ||
    lower.includes("ptt-") ||
    lower.includes("audio omitted") ||
    lower.includes("voice message")
  );
}

function inferBuyerNameFromMessages(
  messages: ParsedRawWhatsAppMessage[],
  brokerName: string,
  sourceName: string,
): string {
  const brokerLower = brokerName.trim().toLowerCase();
  const counts = new Map<string, number>();

  for (const m of messages) {
    const sLower = m.sender.trim().toLowerCase();
    if (sLower === brokerLower || sLower === "you" || sLower === "me" || sLower === "broker") continue;
    counts.set(m.sender, (counts.get(m.sender) ?? 0) + 1);
  }

  let bestSender: string | null = null;
  let bestCount = -1;
  for (const [sender, count] of counts.entries()) {
    if (count > bestCount) {
      bestSender = sender;
      bestCount = count;
    }
  }
  if (bestSender) return bestSender;

  // Fallback to filename: "WhatsApp Chat with Sharma Ji.txt" -> "Sharma Ji"
  const cleanName = sourceName
    .replace(/\.txt$/i, "")
    .replace(/^whatsapp chat with\s+/i, "")
    .trim();
  return cleanName || "Unknown Buyer";
}

export function parseWhatsAppTxt(
  txtContent: string,
  sourceName = "chat.txt",
  brokerName = "You",
): ParsedWhatsAppChat {
  // Normalize BOM & invisible LRM/RLM markers WhatsApp often inserts
  const normalized = txtContent.replace(/^\uFEFF/, "").replace(/[\u200E\u200F\u202A-\u202E]/g, "");
  const lines = normalized.split(/\r?\n/);

  const rawEntries: Array<{ sender: string; dateStr: string; timeStr: string; textLines: string[] }> = [];

  for (const line of lines) {
    const match = line.match(IOS_LINE_RE) || line.match(ANDROID_LINE_RE);
    if (match) {
      const [, dateStr, timeStr, sender, text] = match;
      const trimmedText = text.trim();
      if (SYSTEM_MARKERS.some((sys) => trimmedText.toLowerCase().includes(sys))) {
        continue;
      }
      rawEntries.push({
        sender: sender.trim(),
        dateStr,
        timeStr,
        textLines: [text],
      });
      continue;
    }

    if (SYSTEM_LINE_RE.test(line) && SYSTEM_MARKERS.some((sys) => line.toLowerCase().includes(sys))) {
      continue;
    }

    // Continuation of multi-line WhatsApp message
    if (rawEntries.length > 0 && line.trim().length > 0) {
      rawEntries[rawEntries.length - 1].textLines.push(line);
    }
  }

  const messages: ParsedRawWhatsAppMessage[] = rawEntries.map((entry) => {
    const rawText = entry.textLines.join("\n").trim();
    const { maskedText, redactedCount } = scrubSensitivePii(rawText);
    return {
      sender: entry.sender,
      sentAtIso: parseWhatsAppDateTime(entry.dateStr, entry.timeStr),
      displayTime: `${entry.dateStr}, ${entry.timeStr}`,
      rawText,
      maskedText,
      isVoiceNotePlaceholder: isVoicePlaceholder(rawText),
      piiRedactedCount: redactedCount,
    };
  });

  return {
    sourceName,
    inferredBuyerName: inferBuyerNameFromMessages(messages, brokerName, sourceName),
    messages,
  };
}

/**
 * Extracts `.txt` chat transcripts from a standard PKZIP WhatsApp export archive
 * using Node's built-in `zlib` (supports Stored=0 and Deflate=8 entries, zero dependencies).
 */
export function extractTxtFilesFromZip(zipBuffer: Buffer): Array<{ name: string; content: string }> {
  const files: Array<{ name: string; content: string }> = [];
  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive: End of Central Directory not found.");
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  let cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  for (let idx = 0; idx < totalEntries && cdOffset + 46 <= zipBuffer.length; idx++) {
    if (zipBuffer.readUInt32LE(cdOffset) !== 0x02014b50) break;

    const method = zipBuffer.readUInt16LE(cdOffset + 10);
    const compressedSize = zipBuffer.readUInt32LE(cdOffset + 20);
    const nameLen = zipBuffer.readUInt16LE(cdOffset + 28);
    const extraLen = zipBuffer.readUInt16LE(cdOffset + 30);
    const commentLen = zipBuffer.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cdOffset + 42);

    const fileName = zipBuffer.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString("utf8");
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (!fileName.toLowerCase().endsWith(".txt")) continue;
    if (localHeaderOffset + 30 > zipBuffer.length) continue;
    if (zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compressedSlice = zipBuffer.subarray(dataStart, dataStart + compressedSize);

    let rawContent: Buffer;
    if (method === 0) {
      rawContent = compressedSlice;
    } else if (method === 8) {
      rawContent = inflateRawSync(compressedSlice);
    } else {
      continue;
    }

    files.push({
      name: fileName,
      content: rawContent.toString("utf8"),
    });
  }

  return files;
}
