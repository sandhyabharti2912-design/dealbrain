import { randomUUID } from "node:crypto";
import { normalizeWhatsAppNumber } from "./whatsapp-sender.ts";

export interface RevivalLeadItem {
  id: string;
  name: string;
  phone: string;
  requirement: string;
  draftMessage: string;
  waUrl: string;
  status: "READY" | "SENT" | "FAILED" | "REPLIED";
  statusDetail: string | null;
  messageId: string | null;
  sentAtIso: string | null;
  repliedAtIso: string | null;
}

export interface RevivalBatch {
  id: string;
  createdAtIso: string;
  templateName: string | null;
  languageCode: string;
  leads: RevivalLeadItem[];
}

function splitCsvLine(line: string): string[] {
  const result: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if ((ch === "," || ch === "\t") && !inQuotes) {
      result.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  result.push(cur.trim());
  return result;
}

export function buildRevivalDraft(name: string, requirement: string): string {
  const cleanName = name.trim() || "Ji";
  const req = requirement.trim() || "property inquiry";
  return `Namaste ${cleanName}, aapki purani ${req} inquiry ke baare mein update dena tha — ab kuch acche ready options available hain. Kya main details share karun ya call karoon?`;
}

export function parseDeadLeadsInput(rawText: string): RevivalLeadItem[] {
  const lines = rawText
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const items: RevivalLeadItem[] = [];
  const seenPhones = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const cols = splitCsvLine(lines[i]);
    if (cols.length < 2) continue;

    // Skip header row
    if (
      i === 0 &&
      /^(name|lead|buyer|customer)/i.test(cols[0]) &&
      /(phone|mobile|number|contact)/i.test(cols[1])
    ) {
      continue;
    }

    const name = cols[0].replace(/^["']|["']$/g, "").trim() || `Buyer ${items.length + 1}`;
    const rawPhone = cols[1].replace(/^["']|["']$/g, "").trim();
    const normPhone = normalizeWhatsAppNumber(rawPhone);
    if (!normPhone || seenPhones.has(normPhone)) continue;
    seenPhones.add(normPhone);

    const requirement =
      cols.slice(2).join(", ").replace(/^["']|["']$/g, "").trim() || "Noida property";
    const draftMessage = buildRevivalDraft(name, requirement);

    items.push({
      id: `rev_${randomUUID().slice(0, 8)}`,
      name,
      phone: normPhone,
      requirement,
      draftMessage,
      waUrl: `https://wa.me/${normPhone}?text=${encodeURIComponent(draftMessage)}`,
      status: "READY",
      statusDetail: null,
      messageId: null,
      sentAtIso: null,
      repliedAtIso: null,
    });
  }

  return items.slice(0, 100);
}

export const SAMPLE_DEAD_LEADS_CSV = [
  "Name,Phone,Requirement",
  "Amit Sharma,+91 98111 22334,3BHK Sector 150 Noida under 1.75 Cr",
  "Priya Nair,+91 98204 55667,2BHK Sector 76 Noida ready to move",
  "Karanveer Singh,+91 99100 88990,3BHK Noida Expressway budget 2 Cr",
  "Deepak Verma,+91 98711 44556,2BHK Gaur City 65 Lakh",
  "Sunita Kapoor,+91 98180 33221,3BHK near Metro Noida",
].join("\n");
