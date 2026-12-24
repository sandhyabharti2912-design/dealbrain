import type {
  BuyerSignalSummary,
  BuyerThread,
  HiddenObjection,
  InteractionChannel,
  WhatsAppMessage,
} from "./types.ts";

const KNOWN_LOCALITIES = [
  "Sector 150",
  "Sector 137",
  "Sector 135",
  "Sector 128",
  "Sector 75",
  "Sector 76",
  "Sector 62",
  "Sector 18",
  "Noida Extension",
  "Greater Noida West",
  "Noida Expressway",
  "Indirapuram",
  "Vaishali",
  "Golf Course Road",
  "Golf Course Extension",
  "Sohna Road",
  "Dwarka Expressway",
  "Whitefield",
  "Powai",
  "Thane West",
  "Noida",
  "Gurugram",
];

interface BlockerPattern {
  label: string;
  surfaceContrast: string;
  regex: RegExp;
}

const BLOCKER_PATTERNS: BlockerPattern[] = [
  {
    label: "school distance & kids commute",
    surfaceContrast: "Price / rate",
    regex: /\b(school|dps|amity|lotus valley|bus|kids|bacch|bacho|padhai)\b/i,
  },
  {
    label: "metro connectivity & office commute",
    surfaceContrast: "Price / rate",
    regex: /\b(metro|station|expressway|commute|office|traffic)\b/i,
  },
  {
    label: "possession timeline & builder trust",
    surfaceContrast: "Budget / EMI",
    regex: /\b(possession|ready to move|rera|delay|oc|completion|kab milega)\b/i,
  },
  {
    label: "vastu / sun-facing / floor preference",
    surfaceContrast: "Layout / size",
    regex: /\b(vastu|east facing|north facing|corner|park facing|roshni|sunlight|top floor)\b/i,
  },
  {
    label: "home loan / registry / down payment",
    surfaceContrast: "General hesitation",
    regex: /\b(loan|cibil|bank|sanction|down payment|registry|stamp duty)\b/i,
  },
];

const SURFACE_PRICE_RE = /\b(rate|price|mehenga|mehnga|costly|zyada lag|jyada lag|budget tight|discount|kam karo)\b/i;
const URGENCY_HIGH_RE =
  /\b(is mahine|this month|is hafte|this week|urgent|kal visit|saturday|sunday|weekend|token|final karna|loan approve|sanction ho gaya|shift hona)\b/i;
const PROMISE_RE =
  /\b(kal baat|parso baat|weekend pe|saturday ko|sunday ko|family ko dikha|call karna|bhej dena|share karna|confirm karunga|bt krte h|baat karte)\b/i;

export function extractBudgetLakhs(text: string): { min: number | null; max: number | null; exact: number | null } {
  const crRange = text.match(/(\d+(?:\.\d+)?)\s*(?:-|to|se)\s*(\d+(?:\.\d+)?)\s*cr\b/i);
  if (crRange) {
    return {
      min: Math.round(Number(crRange[1]) * 100),
      max: Math.round(Number(crRange[2]) * 100),
      exact: null,
    };
  }
  const crSingle = text.match(/(\d+(?:\.\d+)?)\s*cr\b/i);
  if (crSingle) {
    const val = Math.round(Number(crSingle[1]) * 100);
    return { min: Math.round(val * 0.9), max: Math.round(val * 1.1), exact: val };
  }

  const lakhRange = text.match(/(\d+(?:\.\d+)?)\s*(?:-|to|se)\s*(\d+(?:\.\d+)?)\s*(?:l|lac|lakh|lakhs)\b/i);
  if (lakhRange) {
    return {
      min: Math.round(Number(lakhRange[1])),
      max: Math.round(Number(lakhRange[2])),
      exact: null,
    };
  }
  const lakhSingle = text.match(/(\d+(?:\.\d+)?)\s*(?:l|lac|lakh|lakhs)\b/i);
  if (lakhSingle) {
    const val = Math.round(Number(lakhSingle[1]));
    return { min: Math.round(val * 0.9), max: Math.round(val * 1.1), exact: val };
  }
  return { min: null, max: null, exact: null };
}

export function extractBhk(text: string): number | null {
  const m = text.match(/(\d)\s*bhk/i);
  return m ? Number(m[1]) : null;
}

export function extractLocalities(text: string): string[] {
  const lower = text.toLowerCase();
  return KNOWN_LOCALITIES.filter((loc) => lower.includes(loc.toLowerCase()));
}

export function analyzeBuyerSignals(
  buyerName: string,
  messages: WhatsAppMessage[],
): BuyerSignalSummary {
  const buyerMsgs = messages.filter((m) => !m.isBroker);
  const priceMentions = buyerMsgs.filter((m) => SURFACE_PRICE_RE.test(m.maskedText));

  const hiddenObjections: HiddenObjection[] = [];
  for (const pat of BLOCKER_PATTERNS) {
    const hits = buyerMsgs.filter((m) => pat.regex.test(m.maskedText));
    if (hits.length >= 2) {
      const hasPriceExcuse = priceMentions.length > 0;
      const summaryLine = hasPriceExcuse
        ? `Buyer ne price ka objection diya (${priceMentions.length}x), lekin ${hits.length} baar "${pat.label}" ka zikr kiya. Asli blocker ${pat.label} lagta hai.`
        : `Buyer ne ${hits.length} baar "${pat.label}" ka zikr kiya — is par focus karein.`;
      hiddenObjections.push({
        surfaceExcuse: hasPriceExcuse ? pat.surfaceContrast : "Unclear hesitation",
        realBlocker: pat.label,
        mentionCount: hits.length,
        summaryLine,
        evidenceMessageIds: hits.slice(-4).map((h) => h.id),
      });
    }
  }

  const urgencyHits = buyerMsgs.filter((m) => URGENCY_HIGH_RE.test(m.maskedText));
  const urgencyLevel: BuyerSignalSummary["urgencyLevel"] =
    urgencyHits.length >= 2 ? "HIGH" : urgencyHits.length === 1 ? "MEDIUM" : "LOW";

  const promiseMsgs = messages.filter((m) => PROMISE_RE.test(m.maskedText));
  const lastPromise = promiseMsgs.at(-1) ?? null;

  const topBlocker = hiddenObjections[0];
  let recommendedNextMessage = `Namaste ${buyerName} ji, pichhli baat ke follow-up mein — kya is weekend site visit ke liye 20 min nikaal sakte hain?`;
  if (topBlocker?.realBlocker.includes("school")) {
    recommendedNextMessage = `Namaste ${buyerName} ji, ek option mila hai jahan se DPS/school bus gate se sirf 5 min door hai aur budget bhi fit baithta hai. Kya shaam ko details bhejun?`;
  } else if (topBlocker?.realBlocker.includes("metro")) {
    recommendedNextMessage = `Namaste ${buyerName} ji, walking-distance metro wala 2-3 option shortlist kiya hai aapke budget mein. Saturday morning dekhein?`;
  } else if (topBlocker?.realBlocker.includes("loan")) {
    recommendedNextMessage = `Namaste ${buyerName} ji, bank sanction aur registry breakup clear karwa liya hai builder se. Aaj 5 min call par discuss karein?`;
  } else if (urgencyLevel === "HIGH") {
    recommendedNextMessage = `Namaste ${buyerName} ji, is mahine ki inventory fast book ho rahi hai — aapki shortlisted unit par final pricing lock karne ke liye aaj call karun?`;
  }

  return {
    urgencyLevel,
    urgencyEvidence: urgencyHits.slice(-3).map((m) => m.maskedText),
    urgencyMessageIds: urgencyHits.slice(-3).map((m) => m.id),
    hiddenObjections,
    unfinishedPromise: lastPromise ? lastPromise.maskedText : null,
    unfinishedPromiseMessageId: lastPromise ? lastPromise.id : null,
    recommendedNextMessage,
  };
}

export function buildBuyerThread(
  threadId: string,
  buyerName: string,
  messages: WhatsAppMessage[],
  nowMs = Date.now(),
): BuyerThread {
  const sorted = [...messages].sort(
    (a, b) => new Date(a.sentAtIso).getTime() - new Date(b.sentAtIso).getTime(),
  );
  const fullText = sorted.map((m) => m.maskedText).join("\n");

  let bhk: number | null = null;
  let budgetMinLakhs: number | null = null;
  let budgetMaxLakhs: number | null = null;
  const localitySet = new Set<string>();

  for (const m of sorted) {
    const b = extractBhk(m.maskedText);
    if (b !== null) bhk = b;
    const bud = extractBudgetLakhs(m.maskedText);
    if (bud.min !== null) {
      budgetMinLakhs = bud.min;
      budgetMaxLakhs = bud.max;
    }
    for (const loc of extractLocalities(m.maskedText)) {
      localitySet.add(loc);
    }
  }

  const phoneMatch = fullText.match(/(?:\+91[\s-]?)?[6-9]\d{9}\b/);
  const emailMatch = fullText.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  const channels = [...new Set(sorted.map((m) => m.channel ?? "WHATSAPP"))] as InteractionChannel[];
  const signals = analyzeBuyerSignals(buyerName, sorted);
  const lastMsg = sorted.at(-1);
  const lastBuyer = [...sorted].reverse().find((m) => !m.isBroker);
  const lastBroker = [...sorted].reverse().find((m) => m.isBroker);

  const lastAtMs = lastMsg ? new Date(lastMsg.sentAtIso).getTime() : nowMs;
  const daysSilent = Math.max(0, Math.round((nowMs - lastAtMs) / 86_400_000));

  // Priority score (0-100) for "Aaj kis ko call karun?"
  let score = 35;
  if (signals.urgencyLevel === "HIGH") score += 28;
  else if (signals.urgencyLevel === "MEDIUM") score += 15;
  if (signals.unfinishedPromise) score += 18;
  if (signals.hiddenObjections.length > 0) score += 10;
  if (budgetMinLakhs !== null) score += 8;
  if (channels.length >= 2) score += 6;
  if (daysSilent >= 2 && daysSilent <= 21) score += 10;
  else if (daysSilent > 45) score -= 12;
  score = Math.max(10, Math.min(99, score));

  const stage: BuyerThread["stage"] =
    score >= 75 ? "HOT" : score >= 50 ? "WARM" : "COLD";

  const reasonParts: string[] = [];
  if (signals.urgencyLevel === "HIGH") reasonParts.push("High urgency signals");
  if (signals.unfinishedPromise) reasonParts.push("Unfinished follow-up promise");
  if (signals.hiddenObjections[0]) reasonParts.push(`Blocker: ${signals.hiddenObjections[0].realBlocker}`);
  if (channels.length >= 2) reasonParts.push(`${channels.join("+")}`);
  if (daysSilent > 0) reasonParts.push(`${daysSilent} din se pending`);

  return {
    threadId,
    buyerName,
    phone: phoneMatch ? phoneMatch[0] : null,
    email: emailMatch ? emailMatch[0] : null,
    channels,
    bhk,
    budgetMinLakhs,
    budgetMaxLakhs,
    localities: [...localitySet],
    stage,
    lastMessageAtIso: lastMsg?.sentAtIso ?? new Date(nowMs).toISOString(),
    lastBuyerMessage: lastBuyer?.maskedText ?? "",
    lastBrokerMessage: lastBroker?.maskedText ?? "",
    messageCount: sorted.length,
    callPriorityScore: score,
    callReason: reasonParts.join(" • ") || "Active buyer thread",
    signals,
    syncedToLeadPulseAt: null,
  };
}

export interface ParsedHinglishQuery {
  intent: "CALL_LIST" | "PERSON_LAST" | "FILTER_SEARCH" | "GENERAL_QA";
  channelFilter: InteractionChannel | null;
  personQuery: string | null;
  sinceDays: number | null;
  bhk: number | null;
  budgetMinLakhs: number | null;
  budgetMaxLakhs: number | null;
  keywords: string[];
}

export function parseHinglishQuery(question: string): ParsedHinglishQuery {
  const lower = question.toLowerCase();

  let channelFilter: InteractionChannel | null = null;
  if (/\b(call recording|phone call|call pe|call par|call mein|recording)\b/i.test(lower)) {
    channelFilter = "CALL";
  } else if (/\b(email|mail|gmail|outlook|eml)\b/i.test(lower)) {
    channelFilter = "EMAIL";
  } else if (/\b(whatsapp|wa chat)\b/i.test(lower)) {
    channelFilter = "WHATSAPP";
  }

  if (/\b(aaj kis|kisko call|kis ko call|call list|kaun close|priority)\b/i.test(lower)) {
    return {
      intent: "CALL_LIST",
      channelFilter,
      personQuery: null,
      sinceDays: null,
      bhk: extractBhk(question),
      budgetMinLakhs: null,
      budgetMaxLakhs: null,
      keywords: [],
    };
  }

  let sinceDays: number | null = null;
  const monthMatch = lower.match(/(?:pichhle|last|pichle)\s+(\d+)\s*(?:mahine|month|months)/i);
  if (monthMatch) sinceDays = Number(monthMatch[1]) * 31;
  const dayMatch = lower.match(/(?:pichhle|last|pichle)\s+(\d+)\s*(?:din|day|days)/i);
  if (dayMatch) sinceDays = Number(dayMatch[1]);

  const bhk = extractBhk(question);
  const budget = extractBudgetLakhs(question);

  // Person lookup: "Sharma ji ne last time kya bola" or "Call recording mein Sharma ji ne kya bola"
  const cleanedForPerson = question
    .replace(/^(?:call\s+recording|email|mail|whatsapp)\s+(?:mein|pe|par)\s+/i, "")
    .trim();
  const personMatch = cleanedForPerson.match(/^([A-Za-z]+(?:\s+(?:ji|sir|madam|mam|[A-Za-z]+))?)\s+(?:ne|ke|ka|ki|ko)\b/i);
  const stopWords = new Set(["pichhle", "pichle", "last", "aaj", "kis", "kisne", "kaun", "koi", "in", "ye", "is", "call", "email"]);
  let personQuery: string | null = null;
  if (personMatch) {
    const candidate = personMatch[1].trim();
    const firstWord = candidate.split(/\s+/)[0].toLowerCase();
    if (!stopWords.has(firstWord)) {
      personQuery = candidate;
    }
  }

  const intent: ParsedHinglishQuery["intent"] =
    personQuery && /\b(last|kya bola|bola tha|update|kaha|status|likha)\b/i.test(lower)
      ? "PERSON_LAST"
      : bhk !== null || budget.min !== null || sinceDays !== null
        ? "FILTER_SEARCH"
        : "GENERAL_QA";

  const keywords = lower
    .replace(/[^\w\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !["ne", "kya", "tha", "bola", "last", "time", "mein", "kis", "maanga", "lakh", "bhk", "pichhle", "mahine", "call", "karun", "aaj", "hai", "kaun", "recording", "email", "mail", "whatsapp", "par", "likha", "baare"].includes(w));

  return {
    intent,
    channelFilter,
    personQuery,
    sinceDays,
    bhk,
    budgetMinLakhs: budget.min,
    budgetMaxLakhs: budget.max,
    keywords,
  };
}
