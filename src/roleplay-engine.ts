import { randomUUID } from "node:crypto";
import type { LlmConfig } from "./deal-brain-engine.ts";
import type {
  BuyerThread,
  PropertyInventoryItem,
  RolePlayEvaluation,
  RolePlaySession,
  ToughPersonaId,
} from "./types.ts";

interface PersonaSpec {
  id: ToughPersonaId;
  title: string;
  openingLine: (propTitle: string, priceLakhs: number, altPriceLakhs: number) => string;
  followUpLines: string[];
  objectionKeywords: RegExp;
  coachingExample: (priceLakhs: number) => string;
}

const PERSONAS: Record<ToughPersonaId, PersonaSpec> = {
  PRICE_SQUEEZER: {
    id: "PRICE_SQUEEZER",
    title: "Ziddi Price Squeezer",
    openingLine: (prop, price, alt) =>
      `Dekho bhai, ${prop} accha hai par ₹${price} lakh bahut zyada hai. Doosre broker ne mujhe isi society mein ₹${alt} lakh ka rate diya hai — aap ₹${alt} mein karwaoge toh aaj token de doon?`,
    followUpLines: [
      "Baat ghumao mat bhai — seedha batao ₹6-7 lakh kam ho raha hai kya? Doosra broker ready baitha hai.",
      "Registry aur club charges alag se maang rahe ho, itna budget nahi ban raha. Final bottom rate kya loge?",
      "Agar builder sirf ₹1-2 lakh hi kam karega toh main weekend pe doosra project final kar raha hoon.",
    ],
    objectionKeywords: /\b(price|rate|lakh|budget|compare|carpet|area|floor|facing|oc|registry|value|quality|broker|offer|negotiate)\b/i,
    coachingExample: (price) =>
      `"Sir ₹${price}L wali unit park-facing aur paid-up OC ke saath hai — jo ₹8L sasta quote mil raha hai uska floor, facing aur hidden club charges compare kar lijiye. Saturday 5 PM dono units side-by-side dikhata hoon."`,
  },
  SCHOOL_COMMUTE_SKEPTIC: {
    id: "SCHOOL_COMMUTE_SKEPTIC",
    title: "School & Commute Skeptic",
    openingLine: (prop, price) =>
      `Flat toh ₹${price} lakh mein theek lag raha hai, par bachon ka DPS school aur metro yahan se bahut door lag raha hai. Subah traffic mein 45 min fas gaye toh lene ka kya fayda?`,
    followUpLines: [
      "Paper pe sab 5 min likhte hain, par morning 8 AM school bus gate par aati hai kya? Wife bilkul convince nahi hai.",
      "Metro feeder auto bhi milta hai ya sirf apni gaadi pe depend rehna padega?",
      "Isi wajah se main Sector 75/76 wale options zyada seriously dekh raha hoon.",
    ],
    objectionKeywords: /\b(school|dps|bus|metro|traffic|commute|distance|min|gate|road|timing|family|wife)\b/i,
    coachingExample: () =>
      `"Bilkul valid concern hai sir — isi society ke Gate 2 se subah 7:20 AM par DPS ki bus pick-up hai aur metro feeder 600m par hai. Kal morning timing pe ek trial drive karke live dekh lijiye."`,
  },
  BUILDER_TRUST_SKEPTIC: {
    id: "BUILDER_TRUST_SKEPTIC",
    title: "RERA & Possession Skeptic",
    openingLine: (prop, price) =>
      `Noida mein builders pe bharosa karna mushkil hai bhai. ₹${price} lakh lagane se pehle batao RERA aur OC clear hai kya, ya possession 2 saal aur latkega?`,
    followUpLines: [
      "Sales log toh hamesha bolte hain 'ready ho raha hai' — mujhe RERA number aur OC certificate ka proof chahiye.",
      "Hidden charges (EDC/IDC, IFMS, GST) baad mein 8-10 lakh badha dete hain, written cost sheet doge?",
      "Agar paperwork 100% clean dikhaoge tabhi family ko site visit pe launga.",
    ],
    objectionKeywords: /\b(rera|oc|cc|possession|ready|document|paper|cost sheet|hidden|gst|ifms|edc|bank|loan|sbi|hdfc)\b/i,
    coachingExample: () =>
      `"Bilkul sir, bina paperwork dekhe token mat dijiye. Is project ka RERA aur OC received hai aur SBI/HDFC pre-approved hai. Main abhi WhatsApp par all-inclusive cost sheet aur RERA link bhejta hoon."`,
  },
};

const PANIC_DISCOUNT_RE = /\b(sasta kar|kam kar dunga|discount de|80|81|82|83|84)\b/i;
const DISCOVERY_RE = /\b(\?|kya|kab|kaun|kitna|kyun|bataiye|chahiye|priority|prefer)\b/i;
const CLOSING_RE = /\b(visit|saturday|sunday|kal|parso|5 baje|11 am|schedule|confirm|cost sheet|whatsapp|bhejta)\b/i;

export function createRolePlaySession(opts: {
  repName: string;
  personaId: ToughPersonaId;
  property: PropertyInventoryItem | null;
  linkedThread?: BuyerThread | null;
}): RolePlaySession {
  const spec = PERSONAS[opts.personaId] ?? PERSONAS.PRICE_SQUEEZER;
  const propTitle = opts.property?.title ?? "3BHK Apartment Noida";
  const priceLakhs = opts.property?.priceLakhs ?? 90;
  const altPriceLakhs = Math.max(40, priceLakhs - 8);

  let opening = spec.openingLine(propTitle, priceLakhs, altPriceLakhs);
  if (opts.linkedThread) {
    const realBlocker = opts.linkedThread.signals.hiddenObjections[0]?.realBlocker;
    if (realBlocker) {
      opening = `(${opts.linkedThread.buyerName} mode) ${opening} Aur haan, mujhe ${realBlocker} ka bhi clear jawab chahiye.`;
    }
  }

  return {
    sessionId: `rp_${randomUUID().slice(0, 8)}`,
    repName: opts.repName.trim() || "Sales Rep",
    personaId: spec.id,
    personaTitle: spec.title,
    propertyTitle: propTitle,
    askingPriceLakhs: priceLakhs,
    linkedThreadId: opts.linkedThread?.threadId ?? null,
    status: "ACTIVE",
    turns: [{ role: "BUYER", text: opening, atIso: new Date().toISOString() }],
    evaluation: null,
    createdAtIso: new Date().toISOString(),
  };
}

export async function processRolePlayTurn(
  session: RolePlaySession,
  brokerMessage: string,
  llmConfig: LlmConfig,
): Promise<{ session: RolePlaySession; buyerReply: string; hint: string }> {
  if (session.status !== "ACTIVE") {
    throw new Error("Role-play session already completed. Start a new session.");
  }

  const cleanMsg = brokerMessage.trim();
  session.turns.push({ role: "BROKER", text: cleanMsg, atIso: new Date().toISOString() });

  const spec = PERSONAS[session.personaId];
  const addressedObjection = spec.objectionKeywords.test(cleanMsg);
  const panicDiscounted = PANIC_DISCOUNT_RE.test(cleanMsg);
  const brokerTurnCount = session.turns.filter((t) => t.role === "BROKER").length;

  let hint = addressedObjection
    ? "Good: aapne buyer ke asli concern par baat ki."
    : "Tip: Buyer ka main objection miss hua — pehle use address karein!";
  if (panicDiscounted) {
    hint = "Warning: Bina value samjhaye turant discount mat offer karein!";
  }

  let buyerReply = await tryLlmRolePlayReply(session, spec, llmConfig);
  if (!buyerReply) {
    if (!addressedObjection) {
      buyerReply = `Aap meri baat ghumaa rahe ho — ${spec.followUpLines[0]}`;
    } else if (panicDiscounted) {
      buyerReply =
        "Achha toh aap bhi rate kam karne ko ready ho gaye! Phir ₹2 lakh aur kam karwao tabhi baat banegi.";
    } else {
      const idx = Math.min(spec.followUpLines.length - 1, Math.max(0, brokerTurnCount - 1));
      buyerReply =
        CLOSING_RE.test(cleanMsg) && brokerTurnCount >= 2
          ? "Chalo aapne clearly samjhaya aur proof share karne ki baat ki. Main weekend site visit par family ke saath aane ka soch sakta hoon — par cost sheet pehle bhejo."
          : spec.followUpLines[idx];
    }
  }

  session.turns.push({ role: "BUYER", text: buyerReply, atIso: new Date().toISOString() });
  return { session, buyerReply, hint };
}

export function evaluateRolePlaySession(session: RolePlaySession): RolePlayEvaluation {
  const spec = PERSONAS[session.personaId];
  const brokerTurns = session.turns.filter((t) => t.role === "BROKER");

  if (brokerTurns.length === 0) {
    const emptyEval: RolePlayEvaluation = {
      overallScore: 20,
      objectionHandlingScore: 15,
      valueReframingScore: 20,
      discoveryScore: 20,
      closingScore: 20,
      ignoredObjectionCount: 1,
      panicDiscountCount: 0,
      strengths: [],
      mistakes: ["Aapne koi pitch reply nahi diya."],
      suggestedBetterResponse: spec.coachingExample(session.askingPriceLakhs),
      verdictBadge: "NEEDS_COACHING",
    };
    session.status = "COMPLETED";
    session.evaluation = emptyEval;
    return emptyEval;
  }

  let ignoredObjectionCount = 0;
  let panicDiscountCount = 0;
  let discoveryHits = 0;
  let closingHits = 0;

  for (const t of brokerTurns) {
    if (!spec.objectionKeywords.test(t.text)) ignoredObjectionCount++;
    if (PANIC_DISCOUNT_RE.test(t.text)) panicDiscountCount++;
    if (DISCOVERY_RE.test(t.text)) discoveryHits++;
    if (CLOSING_RE.test(t.text)) closingHits++;
  }

  const objectionHandlingScore = Math.max(
    20,
    Math.min(100, 92 - ignoredObjectionCount * 24),
  );
  const valueReframingScore = Math.max(
    20,
    Math.min(100, 90 - panicDiscountCount * 28 - (ignoredObjectionCount > 0 ? 10 : 0)),
  );
  const discoveryScore = Math.min(100, 45 + discoveryHits * 22);
  const closingScore = Math.min(100, 40 + closingHits * 25);

  const overallScore = Math.round(
    objectionHandlingScore * 0.35 +
      valueReframingScore * 0.3 +
      discoveryScore * 0.15 +
      closingScore * 0.2,
  );

  const strengths: string[] = [];
  const mistakes: string[] = [];

  if (ignoredObjectionCount === 0) {
    strengths.push("Har turn mein buyer ke main objection ko directly address kiya.");
  } else {
    mistakes.push(
      `Aapne buyer ke core objection ko ${ignoredObjectionCount} baar ignore kiya — pehle unke concern ko acknowledge karein.`,
    );
  }

  if (panicDiscountCount === 0) {
    strengths.push("Bina reason panic discount nahi diya — value protect ki.");
  } else {
    mistakes.push(
      `Aapne ${panicDiscountCount} baar bina value justify kiye rate kam karne ki baat ki (margin leakage).`,
    );
  }

  if (discoveryHits > 0) strengths.push("Buyer ki priority samajhne ke liye sawal poochhe.");
  else mistakes.push("Buyer se 1-2 discovery questions poochhein (e.g. floor/school/loan timeline).");

  if (closingHits > 0) strengths.push("Concrete next step (site visit / cost sheet) propose kiya.");
  else mistakes.push("End mein clear next step (Saturday visit ya WhatsApp proof) lock karein.");

  const verdictBadge: RolePlayEvaluation["verdictBadge"] =
    panicDiscountCount > 0 && overallScore < 75
      ? "PRICE_LEAKER"
      : overallScore >= 75
        ? "DEAL_CLOSER"
        : "NEEDS_COACHING";

  const evaluation: RolePlayEvaluation = {
    overallScore,
    objectionHandlingScore,
    valueReframingScore,
    discoveryScore,
    closingScore,
    ignoredObjectionCount,
    panicDiscountCount,
    strengths,
    mistakes,
    suggestedBetterResponse: spec.coachingExample(session.askingPriceLakhs),
    verdictBadge,
  };

  session.status = "COMPLETED";
  session.evaluation = evaluation;
  return evaluation;
}

async function tryLlmRolePlayReply(
  session: RolePlaySession,
  spec: PersonaSpec,
  llmConfig: LlmConfig,
): Promise<string | null> {
  const history = session.turns
    .map((t) => `${t.role === "BUYER" ? "Tough Buyer" : "Broker"}: ${t.text}`)
    .join("\n");

  const prompt = [
    `You are playing a realistic, skeptical Indian real estate buyer in Hinglish (${spec.title}).`,
    `Property: ${session.propertyTitle} at ₹${session.askingPriceLakhs} Lakh.`,
    "Keep reply to 1-2 natural Hinglish sentences. Push back firmly if the broker ignored your objection or offered an easy discount without proof.",
    `Conversation:\n${history}`,
    "Reply as Tough Buyer only:",
  ].join("\n\n");

  if (llmConfig.geminiApiKey) {
    try {
      const model = llmConfig.geminiModel || "gemini-2.5-flash";
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(llmConfig.geminiApiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.5, maxOutputTokens: 120 },
          }),
        },
      );
      if (res.ok) {
        const json = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const text = json.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (text) return text;
      }
    } catch {
      // Fall through
    }
  }

  if (llmConfig.openaiApiKey) {
    try {
      const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${llmConfig.openaiApiKey}`,
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          temperature: 0.5,
          max_tokens: 120,
          messages: [{ role: "user", content: prompt }],
        }),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const text = json.choices?.[0]?.message?.content?.trim();
        if (text) return text;
      }
    } catch {
      // Fall through
    }
  }

  return null;
}
