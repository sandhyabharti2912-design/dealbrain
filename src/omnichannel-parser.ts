import { scrubSensitivePii } from "./pii-scrubber.ts";

export interface ParsedEmailMessage {
  buyerName: string;
  buyerEmail: string | null;
  sender: string;
  isBroker: boolean;
  subject: string;
  sentAtIso: string;
  displayTime: string;
  rawText: string;
  maskedText: string;
  piiRedactedCount: number;
}

export interface ParsedCallTurn {
  speaker: string;
  isBroker: boolean;
  timestampLabel: string;
  rawText: string;
  maskedText: string;
  piiRedactedCount: number;
}

function decodeQuotedPrintable(input: string): string {
  return input
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    );
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function parseFromHeader(fromVal: string): { name: string; email: string | null } {
  const angleMatch = fromVal.match(/^"?([^"<]+?)"?\s*<([^>]+)>$/);
  if (angleMatch) {
    return { name: angleMatch[1].trim(), email: angleMatch[2].trim() };
  }
  const emailMatch = fromVal.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  if (emailMatch) {
    const local = emailMatch[0].split("@")[0].replace(/[._-]+/g, " ");
    const titleCased = local.replace(/\b\w/g, (c) => c.toUpperCase());
    return { name: titleCased, email: emailMatch[0] };
  }
  return { name: fromVal.trim() || "Email Buyer", email: null };
}

/**
 * Parses raw `.eml` (RFC-822 / MIME) or plain-text pasted email content.
 */
export function parseEmailContent(
  rawEmail: string,
  brokerName = "You",
  buyerNameOverride?: string,
): ParsedEmailMessage {
  const normalized = rawEmail.replace(/\r\n/g, "\n");
  const splitIdx = normalized.indexOf("\n\n");
  const hasHeaders = /^(From|Subject|Date|To):/im.test(
    splitIdx > 0 ? normalized.slice(0, splitIdx) : normalized.slice(0, 400),
  );

  let headerText = "";
  let bodyText = normalized;

  if (hasHeaders && splitIdx > 0) {
    headerText = normalized.slice(0, splitIdx);
    bodyText = normalized.slice(splitIdx + 2);
  } else if (hasHeaders) {
    // Line-by-line header fallback for pasted emails without blank line
    const lines = normalized.split("\n");
    const hdrLines: string[] = [];
    const bodyLines: string[] = [];
    let inHeaders = true;
    for (const line of lines) {
      if (inHeaders && /^(From|To|Subject|Date|Content-Type|Content-Transfer-Encoding):/i.test(line)) {
        hdrLines.push(line);
      } else {
        inHeaders = false;
        bodyLines.push(line);
      }
    }
    headerText = hdrLines.join("\n");
    bodyText = bodyLines.join("\n");
  }

  const getHeader = (name: string): string => {
    const m = headerText.match(new RegExp(`^${name}:\\s*(.+)$`, "im"));
    return m ? m[1].trim() : "";
  };

  const fromHeader = getHeader("From");
  const subject = getHeader("Subject") || "Property Inquiry Email";
  const dateHeader = getHeader("Date");
  const contentType = getHeader("Content-Type");
  const transferEnc = getHeader("Content-Transfer-Encoding");

  // Handle basic multipart MIME by extracting text/plain or text/html part
  const boundaryMatch = contentType.match(/boundary="?([^";\s]+)"?/i);
  if (boundaryMatch) {
    const parts = bodyText.split(`--${boundaryMatch[1]}`);
    const plainPart = parts.find((p) => /Content-Type:\s*text\/plain/i.test(p));
    const htmlPart = parts.find((p) => /Content-Type:\s*text\/html/i.test(p));
    const chosen = plainPart ?? htmlPart ?? "";
    const partSplit = chosen.indexOf("\n\n");
    if (partSplit > 0) {
      const partHdr = chosen.slice(0, partSplit);
      let partBody = chosen.slice(partSplit + 2).replace(/--\s*$/, "").trim();
      if (/quoted-printable/i.test(partHdr)) partBody = decodeQuotedPrintable(partBody);
      if (/text\/html/i.test(partHdr) || /<html|<div|<p>/i.test(partBody)) {
        partBody = stripHtml(partBody);
      }
      bodyText = partBody;
    }
  } else {
    if (/quoted-printable/i.test(transferEnc)) bodyText = decodeQuotedPrintable(bodyText);
    if (/text\/html/i.test(contentType) || /<html|<body|<p>/i.test(bodyText)) {
      bodyText = stripHtml(bodyText);
    }
  }

  // Remove common email reply footer noise ("On Mon, ... wrote:")
  const cleanBody = bodyText.split(/\nOn\s.+wrote:\s*\n/i)[0].trim();

  const fromParsed = parseFromHeader(fromHeader || buyerNameOverride || "Email Buyer");
  const brokerLower = brokerName.trim().toLowerCase();
  const isBroker =
    fromParsed.name.toLowerCase() === brokerLower ||
    fromParsed.name.toLowerCase() === "you" ||
    fromParsed.name.toLowerCase() === "broker";

  const buyerName = buyerNameOverride?.trim() || (!isBroker ? fromParsed.name : "Email Buyer");
  const parsedDate = dateHeader ? new Date(dateHeader) : new Date();
  const sentAtIso = Number.isNaN(parsedDate.getTime()) ? new Date().toISOString() : parsedDate.toISOString();

  const d = new Date(sentAtIso);
  const pad = (n: number) => String(n).padStart(2, "0");
  const displayTime = `Email • ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${String(d.getFullYear()).slice(-2)}`;

  const fullText = `Subject: ${subject}\n${cleanBody}`.trim();
  const { maskedText, redactedCount } = scrubSensitivePii(fullText);

  return {
    buyerName,
    buyerEmail: !isBroker ? fromParsed.email : null,
    sender: fromParsed.name,
    isBroker,
    subject,
    sentAtIso,
    displayTime,
    rawText: fullText,
    maskedText,
    piiRedactedCount: redactedCount,
  };
}

/**
 * Parses speaker-labeled call transcripts like:
 *   [00:15] Sharma Ji: East facing unit chahiye...
 *   Broker: Ji bilkul...
 * Or falls back to a single buyer/call note entry if unlabeled.
 */
export function parseCallTranscript(
  transcript: string,
  buyerName: string,
  brokerName = "You",
  callDateIso?: string,
): ParsedCallTurn[] {
  const lines = transcript
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  const turns: ParsedCallTurn[] = [];
  const brokerLower = brokerName.trim().toLowerCase();

  // Pattern: optional [00:15] + Speaker: text
  const turnRe = /^(?:\[(\d{1,2}:\d{2}(?::\d{2})?)\]\s*)?([^:]{2,35}):\s+(.+)$/;

  for (const line of lines) {
    const m = line.match(turnRe);
    if (m) {
      const ts = m[1] || "Call";
      const speakerRaw = m[2].trim();
      const text = m[3].trim();
      const sLower = speakerRaw.toLowerCase();
      const isBroker =
        sLower === brokerLower ||
        sLower === "broker" ||
        sLower === "agent" ||
        sLower === "you" ||
        sLower === "me";
      const { maskedText, redactedCount } = scrubSensitivePii(text);

      turns.push({
        speaker: isBroker ? brokerName : buyerName || speakerRaw,
        isBroker,
        timestampLabel: ts,
        rawText: text,
        maskedText,
        piiRedactedCount: redactedCount,
      });
    } else if (turns.length > 0) {
      const prev = turns[turns.length - 1];
      const combined = `${prev.rawText} ${line}`;
      const { maskedText, redactedCount } = scrubSensitivePii(combined);
      prev.rawText = combined;
      prev.maskedText = maskedText;
      prev.piiRedactedCount = redactedCount;
    } else {
      const { maskedText, redactedCount } = scrubSensitivePii(line);
      turns.push({
        speaker: buyerName,
        isBroker: false,
        timestampLabel: callDateIso ? "Call Note" : "00:00",
        rawText: line,
        maskedText,
        piiRedactedCount: redactedCount,
      });
    }
  }

  return turns;
}
