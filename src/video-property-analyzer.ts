import { randomUUID } from "node:crypto";
import type { LlmConfig } from "./deal-brain-engine.ts";
import type {
  BuyerThread,
  PropertyDefectObservation,
  RoomAssessment,
  VideoFrameInput,
  VideoPropertyReport,
} from "./types.ts";

export interface AnalyzeVideoRequest {
  propertyTitle?: string;
  locality?: string;
  bhk?: number;
  askingPriceLakhs?: number;
  brokerNotes?: string;
  frames: VideoFrameInput[];
}

interface VisionPayload {
  propertyTitle?: string;
  whatsappListing?: string;
  portal99AcresListing?: string;
  rooms?: RoomAssessment[];
  defects?: PropertyDefectObservation[];
  bestFrameIndices?: number[];
}

const STRICT_VISUAL_DISCLAIMER =
  "AI sirf wahi bata sakta hai jo video frames mein dikhta hai. Har defect ko 'dikhta hai, check karwayein' samjhein, aur repair kharcha sirf rough andaza hai — pakka contractor quote nahi.";

export function matchBuyersForProperty(
  bhk: number,
  askingPriceLakhs: number,
  locality: string,
  threads: BuyerThread[],
): VideoPropertyReport["matchedBuyers"] {
  const locLower = locality.toLowerCase();
  const matches: Array<{
    threadId: string;
    buyerName: string;
    budgetLabel: string;
    matchReason: string;
    score: number;
  }> = [];

  for (const t of threads) {
    if (t.bhk !== null && t.bhk !== bhk) continue;

    const minB = t.budgetMinLakhs ?? 0;
    const maxB = t.budgetMaxLakhs ?? 9999;
    const withinBudget = askingPriceLakhs >= minB - 8 && askingPriceLakhs <= maxB + 8;
    if (!withinBudget && t.budgetMaxLakhs !== null) continue;

    const locMatch = t.localities.some(
      (l) => locLower.includes(l.toLowerCase()) || l.toLowerCase().includes(locLower),
    );
    const reasons: string[] = [`${bhk}BHK match`];
    if (t.budgetMaxLakhs !== null) reasons.push(`Budget ${minB}-${maxB}L fit`);
    if (locMatch) reasons.push(`Locality ${locality} match`);

    matches.push({
      threadId: t.threadId,
      buyerName: t.buyerName,
      budgetLabel: t.budgetMaxLakhs ? `${minB}-${maxB}L` : "Budget N/A",
      matchReason: reasons.join(" • "),
      score: t.callPriorityScore + (locMatch ? 15 : 0),
    });
  }

  return matches
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map(({ threadId, buyerName, budgetLabel, matchReason }) => ({
      threadId,
      buyerName,
      budgetLabel,
      matchReason,
    }));
}

export async function analyzeWalkthroughVideo(
  req: AnalyzeVideoRequest,
  threads: BuyerThread[],
  llmConfig: LlmConfig,
): Promise<VideoPropertyReport> {
  const bhk = req.bhk && req.bhk > 0 ? req.bhk : 3;
  const askingPriceLakhs = req.askingPriceLakhs && req.askingPriceLakhs > 0 ? req.askingPriceLakhs : 85;
  const locality = req.locality?.trim() || "Sector 75, Noida";
  const propertyTitle = req.propertyTitle?.trim() || `${bhk}BHK Ready-to-Move Apartment`;
  const frames = (req.frames ?? []).slice(0, 8);

  const matchedBuyers = matchBuyersForProperty(bhk, askingPriceLakhs, locality, threads);
  const visionResult =
    frames.length > 0
      ? await tryVisionAnalysis(propertyTitle, locality, bhk, askingPriceLakhs, req.brokerNotes, frames, llmConfig)
      : null;

  if (visionResult) {
    return {
      reportId: `rep_${randomUUID().slice(0, 8)}`,
      propertyTitle: visionResult.payload.propertyTitle || propertyTitle,
      locality,
      bhk,
      askingPriceLakhs,
      whatsappListing:
        visionResult.payload.whatsappListing ||
        buildFallbackWhatsAppListing(propertyTitle, locality, bhk, askingPriceLakhs),
      portal99AcresListing:
        visionResult.payload.portal99AcresListing ||
        buildFallbackPortalListing(propertyTitle, locality, bhk, askingPriceLakhs),
      rooms: visionResult.payload.rooms?.length ? visionResult.payload.rooms : buildFallbackRooms(bhk),
      defects: visionResult.payload.defects?.length ? visionResult.payload.defects : buildFallbackDefects(),
      bestFrameIndices:
        visionResult.payload.bestFrameIndices?.length
          ? visionResult.payload.bestFrameIndices
          : frames.slice(0, 5).map((f) => f.index),
      engineUsed: visionResult.engine,
      visualDisclaimer: STRICT_VISUAL_DISCLAIMER,
      matchedBuyers,
    };
  }

  // Deterministic demo inspection fallback (when no Vision API key is set)
  const bestIndices = frames.length > 0 ? frames.slice(0, 5).map((f) => f.index) : [0, 1, 2, 3, 4];
  return {
    reportId: `rep_${randomUUID().slice(0, 8)}`,
    propertyTitle,
    locality,
    bhk,
    askingPriceLakhs,
    whatsappListing: buildFallbackWhatsAppListing(propertyTitle, locality, bhk, askingPriceLakhs),
    portal99AcresListing: buildFallbackPortalListing(propertyTitle, locality, bhk, askingPriceLakhs),
    rooms: buildFallbackRooms(bhk),
    defects: buildFallbackDefects(),
    bestFrameIndices: bestIndices,
    engineUsed: "DEMO_SIMULATED",
    visualDisclaimer: STRICT_VISUAL_DISCLAIMER,
    matchedBuyers,
  };
}

async function tryVisionAnalysis(
  propertyTitle: string,
  locality: string,
  bhk: number,
  askingPriceLakhs: number,
  brokerNotes: string | undefined,
  frames: VideoFrameInput[],
  llmConfig: LlmConfig,
): Promise<{ engine: "GEMINI_VISION" | "OPENAI_VISION"; payload: VisionPayload } | null> {
  const instruction = [
    "You are a property walkthrough inspector for an Indian real estate broker.",
    `Property context: ${propertyTitle}, ${bhk}BHK in ${locality}, asking ₹${askingPriceLakhs} Lakh.`,
    brokerNotes ? `Broker notes: ${brokerNotes}` : "",
    "Analyze ONLY what is clearly visible in these video frames.",
    "STRICT RULES:",
    "1. Never claim hidden structural/plumbing certainty — write defects as 'dikhta hai, check karwayein'.",
    "2. Repair cost must be a rough INR range ('andaza'), NEVER a fixed quote.",
    "3. Return JSON with keys: propertyTitle, whatsappListing (Hinglish), portal99AcresListing, rooms ([{roomName, lighting, estimatedSize, condition}]), defects ([{area, observation, roughRepairRangeInr, advisoryNote}]), bestFrameIndices (array of up to 5 frame index integers).",
  ]
    .filter(Boolean)
    .join("\n");

  if (llmConfig.geminiApiKey) {
    try {
      const model = llmConfig.geminiModel || "gemini-2.5-flash";
      const parts: Array<Record<string, unknown>> = [
        { text: `${instruction}\nFrames indexed: ${frames.map((f) => `${f.index} (${f.timestampLabel})`).join(", ")}` },
        ...frames.map((f) => ({
          inlineData: {
            mimeType: "image/jpeg",
            data: f.jpegBase64.replace(/^data:image\/\w+;base64,/, ""),
          },
        })),
      ];
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(llmConfig.geminiApiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts }],
            generationConfig: { temperature: 0.2, responseMimeType: "application/json" },
          }),
        },
      );
      if (res.ok) {
        const json = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const raw = json.candidates?.[0]?.content?.parts?.[0]?.text;
        if (raw) {
          return { engine: "GEMINI_VISION", payload: JSON.parse(raw) as VisionPayload };
        }
      }
    } catch {
      // Fall through
    }
  }

  if (llmConfig.openaiApiKey) {
    try {
      const content: Array<Record<string, unknown>> = [
        { type: "text", text: `${instruction}\nFrames indexed: ${frames.map((f) => `${f.index} (${f.timestampLabel})`).join(", ")}` },
        ...frames.map((f) => ({
          type: "image_url",
          image_url: {
            url: f.jpegBase64.startsWith("data:")
              ? f.jpegBase64
              : `data:image/jpeg;base64,${f.jpegBase64}`,
          },
        })),
      ];
      const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${llmConfig.openaiApiKey}`,
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          temperature: 0.2,
          response_format: { type: "json_object" },
          messages: [{ role: "user", content }],
        }),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const raw = json.choices?.[0]?.message?.content;
        if (raw) {
          return { engine: "OPENAI_VISION", payload: JSON.parse(raw) as VisionPayload };
        }
      }
    } catch {
      // Fall through
    }
  }

  return null;
}

function buildFallbackWhatsAppListing(title: string, locality: string, bhk: number, priceLakhs: number): string {
  return [
    `🏠 *${title} — ${locality}*`,
    `✅ ${bhk}BHK | Price: ₹${priceLakhs} Lakh (Negotiable)`,
    `☀️ Bright living room, airy balcony aur functional modular kitchen`,
    `📍 Prime connectivity — metro aur daily needs paas mein`,
    `📞 Site visit ke liye aaj reply ya call karein!`,
  ].join("\n");
}

function buildFallbackPortalListing(title: string, locality: string, bhk: number, priceLakhs: number): string {
  return `${bhk} BHK Apartment for Sale in ${locality} (${title}) at ₹${priceLakhs} Lakh. Well-ventilated living & dining area with natural daylight, modular kitchen setup, spacious bedrooms, and gated society security. Ideal for end-use families seeking immediate possession and strong connectivity.`;
}

function buildFallbackRooms(bhk: number): RoomAssessment[] {
  const rooms: RoomAssessment[] = [
    {
      roomName: "Living & Dining Area",
      lighting: "Natural daylight visible from balcony side",
      estimatedSize: "Approx. 18 x 12 ft (visual estimate)",
      condition: "Paint decent, vitrified flooring clean",
    },
    {
      roomName: "Kitchen",
      lighting: "Utility window ventilation",
      estimatedSize: "Approx. 10 x 8 ft (visual estimate)",
      condition: "Modular cabinets intact, chimney point available",
    },
    {
      roomName: "Master Bedroom",
      lighting: "Good cross-ventilation",
      estimatedSize: "Approx. 13 x 11 ft (visual estimate)",
      condition: "Wardrobe niche ready, ceiling fan point ok",
    },
  ];
  if (bhk >= 3) {
    rooms.push({
      roomName: "Bedroom 2 & Balcony",
      lighting: "Bright afternoon light",
      estimatedSize: "Approx. 11 x 10 ft (visual estimate)",
      condition: "Balcony railing sturdy, minor touch-up recommended",
    });
  }
  return rooms;
}

function buildFallbackDefects(): PropertyDefectObservation[] {
  return [
    {
      area: "Kitchen / Bathroom Adjacent Wall",
      observation: "Halki seelan (dampness) ka nishan dikhta hai — physical moisture check karwayein.",
      roughRepairRangeInr: "₹8,000 – ₹18,000 (rough andaza)",
      advisoryNote: "Waterproofing aur pipe joint check karwayein; yeh pakka quote nahi hai.",
    },
    {
      area: "Balcony Window Corner & Flooring",
      observation: "Surface plaster hairline crack aur 1–2 chipped tile edge dikhte hain — check karwayein.",
      roughRepairRangeInr: "₹5,000 – ₹12,000 (rough andaza)",
      advisoryNote: "Painter/mason se physical inspection par exact estimate lein.",
    },
  ];
}
