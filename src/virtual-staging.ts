import { randomUUID } from "node:crypto";
import type { LlmConfig } from "./deal-brain-engine.ts";
import type { StagingStyle, VirtualStagingResult } from "./types.ts";

export interface GenerateStagingInput {
  roomType?: string;
  style?: StagingStyle;
  propertyTitle?: string;
  imageBase64?: string;
  mimeType?: string;
}

interface StyleSpec {
  title: string;
  budgetRange: string;
  items: string[];
  vibe: string;
}

const STYLE_SPECS: Record<StagingStyle, StyleSpec> = {
  INDIAN_MODERN: {
    title: "Indian Modern (Warm Teak & Minimal)",
    budgetRange: "₹2.5L – ₹4.5L (rough furniture andaza)",
    items: [
      "L-shaped beige fabric sofa with walnut base",
      "Teak & marble-top center table + warm brass accents",
      "Sheer white + olive floor-length curtains",
      "Indoor areca palm & warm pendant light",
    ],
    vibe: "Bright contemporary Indian apartment feel with warm wood tones",
  },
  INDIAN_TRADITIONAL: {
    title: "Indian Traditional (Sheesham & Ethnic)",
    budgetRange: "₹3.0L – ₹5.5L (rough furniture andaza)",
    items: [
      "Carved Sheesham wood 3+1+1 sofa set with marigold cushions",
      "Handwoven Jaipur cotton dhurrie rug",
      "Carved wooden mandir / brass diya console corner",
      "Warm ethnic drapes & framed Madhubani/brass wall art",
    ],
    vibe: "Rich timeless Indian family home aesthetic",
  },
  BUDGET_SMART: {
    title: "Budget-Friendly Smart Setup",
    budgetRange: "₹95,000 – ₹1.8L (rough furniture andaza)",
    items: [
      "Compact 3-seater sofa-cum-bed (space saver)",
      "Engineered-wood coffee table & floating TV shelf",
      "Clean pastel curtains + warm floor lamp",
      "Washable geometric rug & wall mirror for spaciousness",
    ],
    vibe: "Clean, high-utility setup ideal for young families or rental investors",
  },
};

export const MANDATORY_WATERMARK = "AI-GENERATED VISUALIZATION • FOR CONCEPT ONLY";

export async function generateVirtualStaging(
  input: GenerateStagingInput,
  llmConfig: LlmConfig,
): Promise<VirtualStagingResult> {
  const style: StagingStyle =
    input.style && input.style in STYLE_SPECS ? input.style : "INDIAN_MODERN";
  const spec = STYLE_SPECS[style];
  const roomType = input.roomType?.trim() || "Living Room";
  const propTitle = input.propertyTitle?.trim() || "Flat";

  let roomAnalysis = `${roomType} mein natural floor & wall layout ke hisaab se ${spec.title} placement optimize kiya gaya hai.`;
  let furnitureItems = [...spec.items];
  let generatedImageDataUrl: string | null = null;
  let engineUsed: VirtualStagingResult["engineUsed"] = "LOCAL_CANVAS_STAGER";

  // 1. Optional OpenAI image generation if API key + photo present
  if (llmConfig.openaiApiKey && input.imageBase64) {
    const edited = await tryOpenAiImageEdit(
      input.imageBase64,
      input.mimeType || "image/jpeg",
      roomType,
      spec,
      llmConfig.openaiApiKey,
    );
    if (edited) {
      generatedImageDataUrl = edited;
      engineUsed = "OPENAI_IMAGE";
    }
  }

  // 2. Optional Gemini Vision geometry & Indian decor planning if key + photo present
  if (!generatedImageDataUrl && llmConfig.geminiApiKey && input.imageBase64) {
    const gem = await tryGeminiRoomAnalysis(
      input.imageBase64,
      input.mimeType || "image/jpeg",
      roomType,
      spec,
      llmConfig.geminiApiKey,
      llmConfig.geminiModel || "gemini-2.5-flash",
    );
    if (gem) {
      roomAnalysis = gem.roomAnalysis;
      if (gem.furnitureItems.length > 0) furnitureItems = gem.furnitureItems;
      engineUsed = "GEMINI_VISION_PLAN";
    }
  }

  const whatsappCaptionHinglish = [
    `✨ *${propTitle} (${roomType}) — ${spec.title} Preview*`,
    `🛋️ *Idea:* ${furnitureItems.slice(0, 3).join(" • ")}`,
    `💰 *Rough Setup Andaza:* ${spec.budgetRange}`,
    `⚠️ _Note: Yeh photo sirf AI-Generated Visualization hai taaki size aur look samajh aaye — asli flat khaali/unfurnished hai._`,
  ].join("\n");

  return {
    stagingId: `stg_${randomUUID().slice(0, 8)}`,
    roomType,
    style,
    styleTitle: spec.title,
    estimatedDecorRangeInr: spec.budgetRange,
    roomAnalysis,
    furnitureItems,
    whatsappCaptionHinglish,
    mandatoryWatermarkText: MANDATORY_WATERMARK,
    generatedImageDataUrl,
    engineUsed,
  };
}

async function tryGeminiRoomAnalysis(
  imageBase64: string,
  mimeType: string,
  roomType: string,
  spec: StyleSpec,
  apiKey: string,
  model: string,
): Promise<{ roomAnalysis: string; furnitureItems: string[] } | null> {
  try {
    const cleanB64 = imageBase64.replace(/^data:image\/\w+;base64,/, "");
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [
            {
              parts: [
                {
                  text: `Inspect this empty ${roomType} photo and recommend ${spec.title} Indian staging (${spec.vibe}). Return JSON: {"roomAnalysis":"1 Hinglish sentence about wall/window/floor","furnitureItems":["item 1","item 2","item 3","item 4"]}.`,
                },
                { inlineData: { mimeType, data: cleanB64 } },
              ],
            },
          ],
          generationConfig: { temperature: 0.3, responseMimeType: "application/json" },
        }),
      },
    );
    if (!res.ok) return null;
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const raw = json.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { roomAnalysis?: string; furnitureItems?: string[] };
    if (!parsed.roomAnalysis) return null;
    return {
      roomAnalysis: parsed.roomAnalysis,
      furnitureItems: Array.isArray(parsed.furnitureItems) ? parsed.furnitureItems : [],
    };
  } catch {
    return null;
  }
}

async function tryOpenAiImageEdit(
  imageBase64: string,
  mimeType: string,
  roomType: string,
  spec: StyleSpec,
  apiKey: string,
): Promise<string | null> {
  try {
    const cleanB64 = imageBase64.replace(/^data:image\/\w+;base64,/, "");
    const buf = Buffer.from(cleanB64, "base64");
    const form = new FormData();
    form.append("model", "gpt-image-1");
    form.append("image", new Blob([buf], { type: mimeType }), "empty-room.jpg");
    form.append(
      "prompt",
      `Virtually stage this empty Indian ${roomType} in ${spec.title} style (${spec.vibe}) with ${spec.items.join(", ")}. Keep walls, floor, ceiling, and windows identical.`,
    );

    const res = await fetch("https://api.openai.com/v1/images/edits", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
    });
    if (!res.ok) return null;
    const json = (await res.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
    const b64 = json.data?.[0]?.b64_json;
    if (b64) return `data:image/png;base64,${b64}`;
    return json.data?.[0]?.url ?? null;
  } catch {
    return null;
  }
}
