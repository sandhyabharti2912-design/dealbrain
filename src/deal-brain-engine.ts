import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  buildBuyerThread,
  extractBhk,
  extractBudgetLakhs,
  parseHinglishQuery,
} from "./hinglish-extractor.ts";
import { parseCallTranscript, parseEmailContent } from "./omnichannel-parser.ts";
import { scrubSensitivePii } from "./pii-scrubber.ts";
import {
  createRolePlaySession,
  evaluateRolePlaySession,
  processRolePlayTurn,
} from "./roleplay-engine.ts";
import { SAMPLE_INVENTORY, buildSampleCallRecordings, buildSampleEmails, buildSampleWhatsAppExports } from "./sample-data.ts";
import type {
  BuyerThread,
  CitationQuote,
  DealBrainAnswer,
  DealBrainStoreData,
  InteractionChannel,
  PersonalizedPitchScript,
  PropertyInventoryItem,
  ReminderItem,
  RolePlaySession,
  StagingStyle,
  ToughPersonaId,
  VideoPropertyReport,
  VirtualStagingResult,
  VoiceVisitDraft,
  WhatsAppMessage,
} from "./types.ts";
import { analyzeWalkthroughVideo, type AnalyzeVideoRequest } from "./video-property-analyzer.ts";
import { generateVirtualStaging, type GenerateStagingInput } from "./virtual-staging.ts";
import { extractTxtFilesFromZip, parseWhatsAppTxt } from "./whatsapp-parser.ts";

export interface LlmConfig {
  geminiApiKey?: string;
  openaiApiKey?: string;
  groqApiKey?: string;
  geminiModel?: string;
}

export interface UploadChatInput {
  fileName: string;
  contentText?: string;
  zipBase64?: string;
  buyerNameOverride?: string;
}

export interface IngestCallInput {
  consentAccepted: boolean;
  buyerName: string;
  audioFileName?: string;
  audioBase64?: string;
  mimeType?: string;
  transcriptText?: string;
  callDateIso?: string;
}

export interface IngestEmailInput {
  consentAccepted: boolean;
  fileName?: string;
  rawEmlOrText: string;
  buyerNameOverride?: string;
}

export class DealBrainEngine {
  private readonly storePath: string;
  private data: DealBrainStoreData;
  private llmConfig: LlmConfig;
  private persistHook: ((data: DealBrainStoreData) => void) | null = null;

  constructor(dataDir: string, llmConfig?: LlmConfig) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.storePath = path.join(dataDir, "dealbrain-store.json");
    this.llmConfig = llmConfig ?? {
      geminiApiKey: process.env.GEMINI_API_KEY?.trim(),
      openaiApiKey: process.env.OPENAI_API_KEY?.trim(),
      groqApiKey: process.env.GROQ_API_KEY?.trim(),
      geminiModel: process.env.GEMINI_MODEL?.trim() || "gemini-2.5-flash",
    };
    this.data = this.loadFromDisk();
  }

  public getStateSummary() {
    const channelCounts = { WHATSAPP: 0, CALL: 0, EMAIL: 0 };
    for (const m of this.data.messages) {
      const ch = m.channel ?? "WHATSAPP";
      channelCounts[ch] = (channelCounts[ch] ?? 0) + 1;
    }

    return {
      brokerName: this.data.brokerName,
      reportPhone: this.data.reportPhone ?? null,
      dailyReportsEnabled: this.data.dailyReportsEnabled ?? true,
      teamAgents: this.getTeamConfig().teamAgents,
      autoAssignRoundRobin: this.getTeamConfig().autoAssignRoundRobin,
      agentBreakdown: this.getAgentBreakdown(),
      consentAcceptedAtIso: this.data.consentAcceptedAtIso,
      leadPulseWebhookUrl: this.data.leadPulseWebhookUrl,
      ecosystem: this.getEcosystemConfig(),
      whatsappVerifyToken: this.getWhatsAppVerifyToken(),
      totalMessages: this.data.messages.length,
      channelCounts,
      totalThreads: this.data.threads.length,
      totalReminders: this.data.reminders.length,
      totalDeals: this.data.deals.length,
      totalPiiRedacted: this.data.messages.reduce((acc, m) => acc + m.piiRedactedCount, 0),
      aiEngine: this.getActiveAiMode(),
      threads: this.data.threads,
      reminders: this.data.reminders,
      inventory: this.data.inventory,
      rolePlaySessions: this.data.rolePlaySessions ?? [],
    };
  }

  public getActiveAiMode(): "GROQ" | "GEMINI" | "OPENAI" | "LOCAL_HYBRID" {
    if (this.llmConfig.groqApiKey) return "GROQ";
    if (this.llmConfig.geminiApiKey) return "GEMINI";
    if (this.llmConfig.openaiApiKey) return "OPENAI";
    return "LOCAL_HYBRID";
  }

  public getWhatsAppVerifyToken(): string {
    return this.data.whatsappVerifyToken || process.env.WHATSAPP_VERIFY_TOKEN || "dealbrain-verify-token";
  }

  public updateSettings(opts: {
    brokerName?: string;
    leadPulseWebhookUrl?: string;
    whatsappVerifyToken?: string;
    geminiApiKey?: string;
    openaiApiKey?: string;
    reportPhone?: string | null;
    dailyReportsEnabled?: boolean;
  }) {
    if (opts.brokerName?.trim()) this.data.brokerName = opts.brokerName.trim();
    if (opts.reportPhone !== undefined) {
      this.data.reportPhone = opts.reportPhone?.trim() || null;
    }
    if (typeof opts.dailyReportsEnabled === "boolean") {
      this.data.dailyReportsEnabled = opts.dailyReportsEnabled;
    }
    if (opts.leadPulseWebhookUrl !== undefined) {
      this.data.leadPulseWebhookUrl = opts.leadPulseWebhookUrl.trim();
    }
    if (opts.whatsappVerifyToken !== undefined && opts.whatsappVerifyToken.trim()) {
      this.data.whatsappVerifyToken = opts.whatsappVerifyToken.trim();
    }
    if (opts.geminiApiKey !== undefined) {
      this.llmConfig.geminiApiKey = opts.geminiApiKey.trim() || undefined;
    }
    if (opts.openaiApiKey !== undefined) {
      this.llmConfig.openaiApiKey = opts.openaiApiKey.trim() || undefined;
    }
    this.saveToDisk();
  }

  // ─── Deep Thread Intelligence (Full Chat AI Summary: Groq / Gemini / OpenAI / Local) ─

  public async analyzeThreadIntelligence(threadId: string) {
    const thread = this.data.threads.find((t) => t.threadId === threadId);
    if (!thread) throw new Error(`Thread ${threadId} not found.`);

    const msgs = this.getThreadMessages(threadId);
    const totalMessages = msgs.length;
    const fromBuyer = msgs.filter((m) => !m.isBroker).length;
    const fromYou = msgs.filter((m) => m.isBroker).length;
    const firstDate = msgs[0]?.displayTime ?? "";
    const lastDate = msgs[msgs.length - 1]?.displayTime ?? "";
    const uniqueDays = new Set(msgs.map((m) => m.sentAtIso.slice(0, 10))).size;

    // Smart top keywords (Hindi/Hinglish/English stopword filter)
    const stopWords = new Set([
      "hai","haan","nahi","nhi","kya","aur","the","and","for","with","you","that","this","from","have","will",
      "are","was","were","your","mera","meri","mere","aap","main","mein","hoon","kar","karo","karna","kaise",
      "kab","kaha","bhai","ji","sir","ok","okay","yes","no","please","pls","thanks","thank","bhi","par","per",
      "toh","se","ke","ka","ki","ko","mein","ne","ho","tha","thi","gaya","gayi","raha","rahi","abhi","baad",
      "time","call","message","media","omitted","http","https","com","www","send","bhej","do","de","lo","le",
      "ek","do","teen","woh","yeh","us","is","in","on","at","to","of","it","me","my","we","us","be","is","not",
      "can","will","all","but","did","got","let","now","one","out","see","too","any","day","get","has","him",
      "his","how","man","new","old","our","own","say","she","two","way","who","also","been","just","like",
      "more","some","than","then","they","very","what","when","would","about","after","could","other","there",
      "their","these","those","which","while","should","good","morning","evening","night","hello","hi","hey",
      "done","sure","great","right","fine","hmm","hm","achha","accha","thik","theek","hoga","hogi","honge",
    ]);
    const freq = new Map<string, number>();
    for (const m of msgs) {
      const words = (m.maskedText || m.rawText || "").toLowerCase().match(/[a-z\u0900-\u097f]{3,}/g) ?? [];
      for (const w of words) {
        if (stopWords.has(w) || /^\d+$/.test(w)) continue;
        freq.set(w, (freq.get(w) ?? 0) + 1);
      }
    }
    const topKeywords = [...freq.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([w]) => w);

    const openQuestions = msgs
      .filter((m) => !m.isBroker && (m.maskedText || "").includes("?"))
      .slice(-4)
      .map((m) => `${m.displayTime}: ${(m.maskedText || m.rawText).slice(0, 140)}`);

    const commitmentRe = /\b(token|cheque|check|visit|saturday|sunday|kal|parso|final|confirm|parking|loan|agreement|registry|bhej|send|share|call|meeting|schedule|book|payment|price|budget|ready)\b/i;
    const pendingCommitments = msgs
      .filter((m) => commitmentRe.test(m.maskedText || m.rawText))
      .slice(-5)
      .map((m) => `${m.sender} (${m.displayTime}): ${(m.maskedText || m.rawText).slice(0, 140)}`);

    const stats = {
      totalMessages,
      fromBuyer,
      fromYou,
      activeDays: uniqueDays,
      firstDate,
      lastDate,
      topKeywords,
    };

    // Sample up to ~70 representative messages (first 10 + commitment hits + latest 50)
    const sampledIds = new Set<string>();
    const sampled: WhatsAppMessage[] = [];
    const addSample = (m: WhatsAppMessage) => {
      if (sampledIds.has(m.id) || sampled.length >= 75) return;
      sampledIds.add(m.id);
      sampled.push(m);
    };
    msgs.slice(0, 10).forEach(addSample);
    msgs.filter((m) => commitmentRe.test(m.maskedText || "")).slice(-15).forEach(addSample);
    msgs.slice(-50).forEach(addSample);
    sampled.sort((a, b) => new Date(a.sentAtIso).getTime() - new Date(b.sentAtIso).getTime());

    const transcriptText = sampled
      .map((m) => `[${m.displayTime} | ${m.channel}] ${m.sender}: ${(m.maskedText || m.rawText).slice(0, 260)}`)
      .join("\n");

    const prompt = [
      `Analyze this COMPLETE conversation between the user and "${thread.buyerName}" (${totalMessages} total messages over ${uniqueDays} active days).`,
      "Write crisp, practical Hinglish (Roman Hindi + English). Strictly use ONLY facts present in the messages — NEVER invent numbers or promises.",
      "Return ONLY valid JSON with this exact structure:",
      `{
  "conversationType": "e.g. Real Estate Buyer | Project / Work Partner | Client | Personal | Vendor",
  "summary": "2-3 clear Hinglish sentences summarizing what the entire conversation is about and the latest status.",
  "keyPoints": ["3 to 5 crisp bullet facts from the chat"],
  "pendingCommitments": ["unanswered asks, promises, or next deadlines (empty array if none)"],
  "nextBestAction": "1 specific, actionable next step the user should take right now.",
  "suggestedReply": "1 short, natural Hinglish WhatsApp message ready to send."
}`,
      `Messages:\n${transcriptText}`,
    ].join("\n\n");

    type LlmBrief = {
      conversationType?: string;
      summary?: string;
      keyPoints?: string[];
      pendingCommitments?: string[];
      nextBestAction?: string;
      suggestedReply?: string;
    };

    let parsed: LlmBrief | null = null;
    let engineUsed: "GROQ" | "GEMINI" | "OPENAI" | "LOCAL_SMART" = "LOCAL_SMART";

    const tryParseJson = (raw?: string | null): LlmBrief | null => {
      if (!raw) return null;
      try {
        const cleaned = raw.replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
        return JSON.parse(cleaned) as LlmBrief;
      } catch {
        return null;
      }
    };

    // 1. Groq (Llama 3.3 70B — super fast & accurate on Hinglish!)
    if (!parsed && this.llmConfig.groqApiKey) {
      try {
        const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.llmConfig.groqApiKey}`,
          },
          body: JSON.stringify({
            model: "llama-3.3-70b-versatile",
            temperature: 0.2,
            response_format: { type: "json_object" },
            messages: [{ role: "user", content: prompt }],
          }),
        });
        if (res.ok) {
          const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
          const p = tryParseJson(json.choices?.[0]?.message?.content);
          if (p?.summary) {
            parsed = p;
            engineUsed = "GROQ";
          }
        }
      } catch {
        // Fall through
      }
    }

    // 2. Gemini
    if (!parsed && this.llmConfig.geminiApiKey) {
      try {
        const model = this.llmConfig.geminiModel || "gemini-2.5-flash";
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(this.llmConfig.geminiApiKey)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { temperature: 0.2, responseMimeType: "application/json" },
            }),
          },
        );
        if (res.ok) {
          const json = (await res.json()) as {
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          };
          const p = tryParseJson(json.candidates?.[0]?.content?.parts?.[0]?.text);
          if (p?.summary) {
            parsed = p;
            engineUsed = "GEMINI";
          }
        }
      } catch {
        // Fall through
      }
    }

    // 3. OpenAI
    if (!parsed && this.llmConfig.openaiApiKey) {
      try {
        const res = await fetch("https://api.openai.com/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.llmConfig.openaiApiKey}`,
          },
          body: JSON.stringify({
            model: "gpt-4o-mini",
            temperature: 0.2,
            response_format: { type: "json_object" },
            messages: [{ role: "user", content: prompt }],
          }),
        });
        if (res.ok) {
          const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
          const p = tryParseJson(json.choices?.[0]?.message?.content);
          if (p?.summary) {
            parsed = p;
            engineUsed = "OPENAI";
          }
        }
      } catch {
        // Fall through
      }
    }

    // 4. Smart Local Fallback
    if (!parsed) {
      const lastMsg = msgs[msgs.length - 1];
      return {
        threadId,
        buyerName: thread.buyerName,
        phone: thread.phone,
        engineUsed: "LOCAL_SMART" as const,
        conversationType: thread.bhk ? "Property Conversation" : "Active Chat",
        summary: `${thread.buyerName} ke saath ${uniqueDays} active dinon mein total ${totalMessages} messages hue hain (${fromBuyer} unke, ${fromYou} aapke). Main topics: ${topKeywords.slice(0, 4).join(", ") || "general discussion"}. Latest message (${lastMsg?.displayTime ?? "recent"}): "${(lastMsg?.maskedText || lastMsg?.rawText || "").slice(0, 140)}"`,
        keyPoints: [
          `Total ${totalMessages} messages (${fromBuyer} ${thread.buyerName} se, ${fromYou} aapki taraf se)`,
          `Active period: ${firstDate} → ${lastDate} (${uniqueDays} din)`,
          topKeywords.length ? `Sabse zyada discuss hue topics: ${topKeywords.join(", ")}` : "Normal conversation thread",
          thread.localities.length ? `Mentioned locations: ${thread.localities.join(", ")}` : "Location clear nahi hai",
        ],
        pendingCommitments: pendingCommitments.length ? pendingCommitments : openQuestions.slice(0, 3),
        openQuestions,
        nextBestAction:
          thread.signals.unfinishedPromise
            ? `Pending baat close karo: "${thread.signals.unfinishedPromise.slice(0, 120)}"`
            : `Latest message ka quick follow-up bhej kar next step confirm karo.`,
        suggestedReply: thread.signals.recommendedNextMessage,
        stats,
      };
    }

    return {
      threadId,
      buyerName: thread.buyerName,
      phone: thread.phone,
      engineUsed,
      conversationType: parsed.conversationType || "Active Chat",
      summary: parsed.summary || "",
      keyPoints: Array.isArray(parsed.keyPoints) ? parsed.keyPoints.slice(0, 6) : [],
      pendingCommitments: Array.isArray(parsed.pendingCommitments)
        ? parsed.pendingCommitments.slice(0, 6)
        : pendingCommitments.slice(0, 4),
      openQuestions,
      nextBestAction: parsed.nextBestAction || "Follow up with a crisp next step.",
      suggestedReply: parsed.suggestedReply || thread.signals.recommendedNextMessage,
      stats,
    };
  }

  public getThreadMessages(threadId: string): WhatsAppMessage[] {
    return this.data.messages
      .filter((m) => m.threadId === threadId)
      .sort((a, b) => new Date(a.sentAtIso).getTime() - new Date(b.sentAtIso).getTime());
  }

  public getTopCallList(limit = 5) {
    return [...this.data.threads]
      .sort((a, b) => b.callPriorityScore - a.callPriorityScore)
      .slice(0, limit)
      .map((thread) => {
        const msgs = this.getThreadMessages(thread.threadId);
        const evidenceIds = new Set<string>([
          ...thread.signals.urgencyMessageIds,
          ...(thread.signals.hiddenObjections[0]?.evidenceMessageIds ?? []),
        ]);
        if (thread.signals.unfinishedPromiseMessageId) {
          evidenceIds.add(thread.signals.unfinishedPromiseMessageId);
        }
        const quotes = msgs
          .filter((m) => evidenceIds.has(m.id))
          .slice(-3)
          .map((m) => this.toCitation(m, thread.buyerName));
        if (quotes.length === 0 && msgs.length > 0) {
          quotes.push(this.toCitation(msgs[msgs.length - 1], thread.buyerName));
        }
        return { thread, quotes };
      });
  }

  public async loadSampleChats(consentAccepted: boolean) {
    if (!consentAccepted) {
      throw new Error("Broker permission / DPDP consent is required before ingesting data.");
    }
    const samples = buildSampleWhatsAppExports();
    const waRes = this.ingestExports(
      samples.map((s) => ({
        fileName: s.fileName,
        contentText: s.txt,
        buyerNameOverride: s.buyerName,
      })),
      this.data.brokerName,
      consentAccepted,
      true,
    );

    let callMsgs = 0;
    for (const c of buildSampleCallRecordings()) {
      const callDateIso = new Date(Date.now() - c.daysAgo * 86_400_000).toISOString();
      const res = await this.ingestCallRecording({
        consentAccepted: true,
        buyerName: c.buyerName,
        audioFileName: c.audioFileName,
        transcriptText: c.transcript,
        callDateIso,
      });
      callMsgs += res.importedMessages;
    }

    let emailMsgs = 0;
    for (const e of buildSampleEmails()) {
      const res = this.ingestEmail({
        consentAccepted: true,
        rawEmlOrText: e.rawEml,
        buyerNameOverride: e.buyerName,
      });
      emailMsgs += res.importedMessages;
    }

    return {
      importedMessages: waRes.importedMessages + callMsgs + emailMsgs,
      whatsappMessages: waRes.importedMessages,
      callMessages: callMsgs,
      emailMessages: emailMsgs,
      totalRedacted: waRes.totalRedacted,
      totalThreads: this.data.threads.length,
      threads: this.data.threads,
    };
  }

  public ingestExports(
    inputs: UploadChatInput[],
    brokerName = this.data.brokerName,
    consentAccepted = true,
    replaceExisting = false,
  ) {
    if (!consentAccepted) {
      throw new Error("Broker permission / DPDP consent is required before ingesting chats.");
    }

    this.data.brokerName = brokerName.trim() || "You";
    this.data.consentAcceptedAtIso = new Date().toISOString();

    if (replaceExisting) {
      this.data.messages = [];
      this.data.threads = [];
    }

    const txtItems: Array<{ fileName: string; content: string; buyerNameOverride?: string }> = [];
    for (const item of inputs) {
      if (item.zipBase64) {
        const buf = Buffer.from(item.zipBase64, "base64");
        const extracted = extractTxtFilesFromZip(buf);
        for (const f of extracted) {
          txtItems.push({ fileName: f.name, content: f.content, buyerNameOverride: item.buyerNameOverride });
        }
      } else if (item.contentText) {
        txtItems.push({
          fileName: item.fileName,
          content: item.contentText,
          buyerNameOverride: item.buyerNameOverride,
        });
      }
    }

    let importedMessages = 0;
    let totalRedacted = 0;

    for (const txt of txtItems) {
      const parsed = parseWhatsAppTxt(txt.content, txt.fileName, this.data.brokerName);
      if (parsed.messages.length === 0) continue;

      const buyerName = txt.buyerNameOverride?.trim() || parsed.inferredBuyerName;
      const threadId = this.findOrCreateThreadId(buyerName);
      const brokerLower = this.data.brokerName.toLowerCase();
      const existingSignatures = this.getExistingMessageSignatures(threadId);

      for (const pm of parsed.messages) {
        const sig = `${pm.sentAtIso}|${pm.sender}|${pm.maskedText}`;
        if (existingSignatures.has(sig)) continue;

        const senderLower = pm.sender.toLowerCase();
        const isBroker =
          senderLower === brokerLower || senderLower === "you" || senderLower === "me" || senderLower === "broker";

        const msg: WhatsAppMessage = {
          id: `msg_${randomUUID().slice(0, 10)}`,
          threadId,
          channel: "WHATSAPP",
          sender: pm.sender,
          isBroker,
          sentAtIso: pm.sentAtIso,
          displayTime: pm.displayTime,
          rawText: pm.rawText,
          maskedText: pm.maskedText,
          isVoiceNotePlaceholder: pm.isVoiceNotePlaceholder,
          piiRedactedCount: pm.piiRedactedCount,
        };
        this.data.messages.push(msg);
        importedMessages++;
        totalRedacted += pm.piiRedactedCount;
      }

      this.rebuildAndSaveThread(threadId, buyerName);
    }

    return {
      importedMessages,
      totalRedacted,
      totalThreads: this.data.threads.length,
      threads: this.data.threads,
    };
  }

  public async ingestCallRecording(input: IngestCallInput) {
    if (!input.consentAccepted) {
      throw new Error("Broker permission / DPDP consent is required before ingesting call recordings.");
    }
    this.data.consentAcceptedAtIso = new Date().toISOString();

    const buyerName = input.buyerName.trim() || "Call Buyer";
    let transcript = input.transcriptText?.trim() || "";
    let transcriptionSource: "TRANSCRIPT" | "GEMINI_AUDIO" | "OPENAI_WHISPER" | "METADATA_ONLY" = "TRANSCRIPT";

    if (!transcript && input.audioBase64) {
      const transcribed = await this.tryTranscribeAudio(
        input.audioBase64,
        input.mimeType || "audio/mpeg",
        input.audioFileName || "call.mp3",
      );
      if (transcribed) {
        transcript = transcribed.text;
        transcriptionSource = transcribed.source;
      } else {
        transcript = `[Audio uploaded: ${input.audioFileName || "recording"} — Gemini/OpenAI API key configure karein auto-transcription ke liye, ya niche call notes paste karein.]`;
        transcriptionSource = "METADATA_ONLY";
      }
    }

    if (!transcript) {
      throw new Error("Call recording audio file ya transcript text mein se kam se kam ek dein.");
    }

    const threadId = this.findOrCreateThreadId(buyerName);
    const turns = parseCallTranscript(transcript, buyerName, this.data.brokerName, input.callDateIso);
    const baseDate = input.callDateIso ? new Date(input.callDateIso) : new Date();
    const existingSignatures = this.getExistingMessageSignatures(threadId);

    let importedMessages = 0;
    let totalRedacted = 0;

    turns.forEach((turn, idx) => {
      const sentAt = new Date(baseDate.getTime() + idx * 15_000).toISOString();
      const sig = `${sentAt}|${turn.speaker}|${turn.maskedText}`;
      if (existingSignatures.has(sig)) return;

      const msg: WhatsAppMessage = {
        id: `msg_${randomUUID().slice(0, 10)}`,
        threadId,
        channel: "CALL",
        sender: turn.speaker,
        isBroker: turn.isBroker,
        sentAtIso: sentAt,
        displayTime: `Call (${turn.timestampLabel})`,
        rawText: turn.rawText,
        maskedText: turn.maskedText,
        audioFileName: input.audioFileName,
        isVoiceNotePlaceholder: false,
        piiRedactedCount: turn.piiRedactedCount,
      };
      this.data.messages.push(msg);
      importedMessages++;
      totalRedacted += turn.piiRedactedCount;
    });

    const thread = this.rebuildAndSaveThread(threadId, buyerName);
    return {
      importedMessages,
      totalRedacted,
      transcriptionSource,
      thread,
      totalThreads: this.data.threads.length,
    };
  }

  public ingestEmail(input: IngestEmailInput) {
    if (!input.consentAccepted) {
      throw new Error("Broker permission / DPDP consent is required before ingesting emails.");
    }
    if (!input.rawEmlOrText?.trim()) {
      throw new Error("Email (.eml ya text) content required hai.");
    }
    this.data.consentAcceptedAtIso = new Date().toISOString();

    const parsed = parseEmailContent(
      input.rawEmlOrText,
      this.data.brokerName,
      input.buyerNameOverride,
    );
    const threadId = this.findOrCreateThreadId(parsed.buyerName, parsed.buyerEmail);
    const existingSignatures = this.getExistingMessageSignatures(threadId);
    const sig = `${parsed.sentAtIso}|${parsed.sender}|${parsed.maskedText}`;

    let importedMessages = 0;
    if (!existingSignatures.has(sig)) {
      const msg: WhatsAppMessage = {
        id: `msg_${randomUUID().slice(0, 10)}`,
        threadId,
        channel: "EMAIL",
        sender: parsed.sender,
        isBroker: parsed.isBroker,
        sentAtIso: parsed.sentAtIso,
        displayTime: parsed.displayTime,
        rawText: parsed.rawText,
        maskedText: parsed.maskedText,
        subject: parsed.subject,
        isVoiceNotePlaceholder: false,
        piiRedactedCount: parsed.piiRedactedCount,
      };
      this.data.messages.push(msg);
      importedMessages = 1;
    }

    const thread = this.rebuildAndSaveThread(threadId, parsed.buyerName);
    return {
      importedMessages,
      totalRedacted: parsed.piiRedactedCount,
      subject: parsed.subject,
      thread,
      totalThreads: this.data.threads.length,
    };
  }

  public async answerHinglishQuestion(question: string): Promise<DealBrainAnswer> {
    const startMs = Date.now();
    const trimmed = question.trim();
    const parsed = parseHinglishQuery(trimmed);

    // 1. CALL LIST QUERY: "Aaj kis ko call karun?"
    if (parsed.intent === "CALL_LIST") {
      const top = this.getTopCallList(5);
      const citations = top.flatMap((x) => x.quotes).slice(0, 8);
      const lines = top.map(
        (item, idx) =>
          `${idx + 1}. **${item.thread.buyerName}** (Score ${item.thread.callPriorityScore}/100 • ${item.thread.channels.join("+")}) — ${item.thread.callReason}.`,
      );
      const answerHinglish =
        top.length > 0
          ? `Aaj in ${top.length} logon ko call karein:\n${lines.join("\n")}`
          : "Abhi koi chats, calls ya emails uploaded nahi hain. Pehle data upload ya sample load karein.";

      return {
        question: trimmed,
        answerHinglish,
        engineUsed: "LOCAL_HYBRID",
        latencyMs: Math.max(1, Date.now() - startMs),
        citations,
        matchedBuyers: top.map((x) => this.toMatchedBuyer(x.thread)),
        disclaimer: "Signals WhatsApp, Call Recordings aur Emails par based hain — niche diye source proofs verify karein.",
      };
    }

    // 2. PERSON LOOKUP: "Sharma ji ne last time kya bola?" or "Call recording mein Sharma ji ne kya bola?"
    if (parsed.personQuery) {
      const qLower = parsed.personQuery.toLowerCase().replace(/\s+ji$/, "");
      const thread = this.data.threads.find((t) => t.buyerName.toLowerCase().includes(qLower));
      if (!thread) {
        return {
          question: trimmed,
          answerHinglish: `"${parsed.personQuery}" naam se koi WhatsApp, Call ya Email history nahi mili.`,
          engineUsed: "LOCAL_HYBRID",
          latencyMs: Math.max(1, Date.now() - startMs),
          citations: [],
          matchedBuyers: [],
          disclaimer: "No Guessing Policy: matching record nahi mila.",
        };
      }

      const allMsgs = this.getThreadMessages(thread.threadId);
      const channelMsgs = parsed.channelFilter
        ? allMsgs.filter((m) => m.channel === parsed.channelFilter)
        : allMsgs;
      const targetMsgs = channelMsgs.length > 0 ? channelMsgs : allMsgs;
      const recentMsgs = targetMsgs.slice(-4);
      const citations = recentMsgs.map((m) => this.toCitation(m, thread.buyerName));

      const llmText = await this.tryLlmSynthesize(trimmed, [thread], recentMsgs);
      const lastBuyer = [...targetMsgs].reverse().find((m) => !m.isBroker) ?? targetMsgs.at(-1);
      const channelLabel = parsed.channelFilter ? `${parsed.channelFilter} par ` : "";
      const fallbackText = lastBuyer
        ? `${thread.buyerName} ne ${channelLabel}last time (${lastBuyer.displayTime}) kaha tha: "${lastBuyer.maskedText}"${
            thread.signals.unfinishedPromise
              ? `\nFollow-up signal: ${thread.signals.unfinishedPromise}`
              : ""
          }`
        : `${thread.buyerName} ke liye koi buyer message nahi mila.`;

      return {
        question: trimmed,
        answerHinglish: llmText?.answer ?? fallbackText,
        engineUsed: llmText ? llmText.mode : "LOCAL_HYBRID",
        latencyMs: Math.max(1, Date.now() - startMs),
        citations,
        matchedBuyers: [this.toMatchedBuyer(thread)],
        disclaimer: "Har baat ke saath asli WhatsApp / Call / Email source quote niche diya gaya hai.",
      };
    }

    // 3. FILTERED & OMNICHANNEL SEARCH
    const nowMs = Date.now();
    const matchedThreads = this.data.threads.filter((t) => {
      if (parsed.channelFilter && !t.channels.includes(parsed.channelFilter)) return false;

      if (parsed.sinceDays !== null) {
        const ageDays = (nowMs - new Date(t.lastMessageAtIso).getTime()) / 86_400_000;
        if (ageDays > parsed.sinceDays) return false;
      }
      if (parsed.bhk !== null && t.bhk !== parsed.bhk) return false;

      if (parsed.budgetMinLakhs !== null && parsed.budgetMaxLakhs !== null) {
        if (t.budgetMinLakhs === null || t.budgetMaxLakhs === null) return false;
        const overlaps =
          t.budgetMaxLakhs >= parsed.budgetMinLakhs && t.budgetMinLakhs <= parsed.budgetMaxLakhs;
        if (!overlaps) return false;
      }

      if (parsed.intent === "GENERAL_QA" && parsed.keywords.length > 0) {
        const threadMsgs = this.getThreadMessages(t.threadId)
          .filter((m) => !parsed.channelFilter || m.channel === parsed.channelFilter)
          .map((m) => `${m.subject ?? ""} ${m.maskedText}`.toLowerCase())
          .join(" ");
        const nameMatch = parsed.keywords.some((k) => t.buyerName.toLowerCase().includes(k));
        const textMatch = parsed.keywords.some((k) => threadMsgs.includes(k));
        if (!nameMatch && !textMatch) return false;
      }
      return true;
    });

    const candidateMsgs: WhatsAppMessage[] = [];
    for (const t of matchedThreads.slice(0, 6)) {
      const msgs = this.getThreadMessages(t.threadId).filter(
        (m) => !parsed.channelFilter || m.channel === parsed.channelFilter,
      );
      const relevant = msgs.filter(
        (m) =>
          !m.isBroker &&
          (extractBhk(m.maskedText) !== null ||
            extractBudgetLakhs(m.maskedText).min !== null ||
            parsed.keywords.some((k) => `${m.subject ?? ""} ${m.maskedText}`.toLowerCase().includes(k))),
      );
      candidateMsgs.push(...(relevant.length > 0 ? relevant.slice(0, 2) : msgs.slice(-2)));
    }

    const citations = candidateMsgs.slice(0, 8).map((m) => {
      const t = matchedThreads.find((x) => x.threadId === m.threadId);
      return this.toCitation(m, t?.buyerName ?? m.sender);
    });

    const llmText =
      matchedThreads.length > 0
        ? await this.tryLlmSynthesize(trimmed, matchedThreads, candidateMsgs)
        : null;

    let fallbackAnswer: string;
    if (matchedThreads.length === 0) {
      fallbackAnswer = "Is filter se match karne wala koi buyer WhatsApp, Call ya Email history mein nahi mila.";
    } else {
      const list = matchedThreads
        .map(
          (t) =>
            `• **${t.buyerName}** [${t.channels.join("+")}] (${t.bhk ? `${t.bhk}BHK` : "Property"}, ${this.formatBudget(t)}${
              t.localities.length ? `, ${t.localities.join("/")}` : ""
            }) — Stage: ${t.stage}`,
        )
        .join("\n");
      fallbackAnswer = `Total ${matchedThreads.length} matching buyer(s) mile:\n${list}`;
    }

    return {
      question: trimmed,
      answerHinglish: llmText?.answer ?? fallbackAnswer,
      engineUsed: llmText ? llmText.mode : "LOCAL_HYBRID",
      latencyMs: Math.max(1, Date.now() - startMs),
      citations,
      matchedBuyers: matchedThreads.map((t) => this.toMatchedBuyer(t)),
      disclaimer: "Har jawab exact WhatsApp / Call / Email records par grounded hai — koi random guess nahi.",
    };
  }

  public parseVoiceVisitNote(transcriptRaw: string): VoiceVisitDraft {
    const { maskedText } = scrubSensitivePii(transcriptRaw.trim());
    const text = maskedText;

    const nameMatch = text.match(/^([A-Za-z]+(?:\s+ji|\s+sir|\s+madam|\s+[A-Za-z]+)?)\s+(?:ko|se|ke|ne)\b/i);
    let buyerName = nameMatch ? nameMatch[1].trim() : "Buyer";
    const matchedThread = this.data.threads.find((t) =>
      t.buyerName.toLowerCase().includes(buyerName.toLowerCase().replace(/\s+ji$/, "")),
    );
    if (matchedThread) buyerName = matchedThread.buyerName;

    const bhk = extractBhk(text) ?? matchedThread?.bhk ?? 3;
    const budget = extractBudgetLakhs(text);
    const quotedPriceLakhs = budget.exact ?? budget.max ?? budget.min ?? null;

    let reminderDueLabel = "Kal (Tomorrow)";
    if (/\bparso\b/i.test(text)) reminderDueLabel = "Parso (Day After Tomorrow)";
    else if (/\bweekend|saturday|sunday\b/i.test(text)) reminderDueLabel = "Is Weekend";
    else if (/\baaj|sham|evening\b/i.test(text)) reminderDueLabel = "Aaj Shaam";

    const likedParts: string[] = [];
    if (/kitchen/i.test(text)) likedParts.push("kitchen pasand aaya");
    if (/location|park|view|balcony/i.test(text)) likedParts.push("layout/view pasand aaya");
    const priceTooHigh = /\b(zyada|jyada|mehenga|mehnga|high|kam)\b/i.test(text);

    const feedbackSummary = [
      `${bhk}BHK visit kiya`,
      likedParts.length > 0 ? likedParts.join(", ") : null,
      quotedPriceLakhs && priceTooHigh ? `${quotedPriceLakhs}L zyada laga` : quotedPriceLakhs ? `Budget ~${quotedPriceLakhs}L` : null,
    ]
      .filter(Boolean)
      .join(" | ");

    const targetMax = quotedPriceLakhs
      ? priceTooHigh
        ? quotedPriceLakhs - 2
        : quotedPriceLakhs + 5
      : (matchedThread?.budgetMaxLakhs ?? 95);

    const suggestedProperties = this.data.inventory
      .filter((p) => p.bhk === bhk && p.priceLakhs <= targetMax)
      .sort((a, b) => b.priceLakhs - a.priceLakhs)
      .slice(0, 2);

    const propSnippet =
      suggestedProperties.length > 0
        ? ` Mere paas ${suggestedProperties.map((p) => `${p.title} (${p.priceLakhs}L)`).join(" aur ")} bhi hain jo aapke budget mein fit baith sakte hain.`
        : "";

    const followUpWhatsAppDraft = `Namaste ${buyerName}, aaj site visit ke liye shukriya! Aapka feedback note kar liya hai.${propSnippet} ${reminderDueLabel} call par baat karte hain.`;

    const oneLineConfirmation = `Confirm karein: "${buyerName}" (${bhk}BHK) — ${feedbackSummary} — Reminder: ${reminderDueLabel}.`;

    return {
      transcript: text,
      oneLineConfirmation,
      buyerName,
      bhk,
      quotedPriceLakhs,
      feedbackSummary,
      reminderDueLabel,
      followUpWhatsAppDraft,
      suggestedProperties,
    };
  }

  public confirmVoiceVisit(draft: VoiceVisitDraft) {
    const threadId = this.findOrCreateThreadId(draft.buyerName);
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const displayTime = `Voice Note • ${pad(now.getDate())}/${pad(now.getMonth() + 1)}/${String(now.getFullYear()).slice(-2)}`;

    const voiceNoteMsg: WhatsAppMessage = {
      id: `msg_${randomUUID().slice(0, 10)}`,
      threadId,
      channel: "CALL",
      sender: `${this.data.brokerName} (Voice Note)`,
      isBroker: true,
      sentAtIso: now.toISOString(),
      displayTime,
      rawText: draft.transcript,
      maskedText: `[Post-Visit Voice Note] ${draft.transcript}`,
      isVoiceNotePlaceholder: false,
      piiRedactedCount: 0,
    };
    this.data.messages.push(voiceNoteMsg);

    const rebuilt = this.rebuildAndSaveThread(threadId, draft.buyerName, (t) => {
      if (draft.bhk) t.bhk = draft.bhk;
      if (draft.quotedPriceLakhs && /\b(zyada|jyada|mehenga)\b/i.test(draft.transcript)) {
        t.budgetMaxLakhs = Math.max(20, draft.quotedPriceLakhs - 5);
        t.budgetMinLakhs = Math.max(15, draft.quotedPriceLakhs - 15);
      }
    });

    const reminder: ReminderItem = {
      id: `rem_${randomUUID().slice(0, 8)}`,
      buyerName: draft.buyerName,
      threadId,
      dueDateLabel: draft.reminderDueLabel,
      note: draft.feedbackSummary,
      followUpDraft: draft.followUpWhatsAppDraft,
      createdAtIso: now.toISOString(),
      status: "PENDING",
    };
    this.data.reminders.unshift(reminder);
    this.saveToDisk();

    return { thread: rebuilt, reminder, message: voiceNoteMsg };
  }

  public async syncThreadToLeadPulse(threadId: string) {
    const thread = this.data.threads.find((t) => t.threadId === threadId);
    if (!thread) throw new Error(`Thread ${threadId} not found.`);

    const eco = this.getEcosystemConfig();
    const targetUrl = eco.leadPulseWebhookUrl;
    const ecoSecret = process.env.ECOSYSTEM_SECRET?.trim();

    const payload = {
      leadName: thread.buyerName,
      leadPhone: thread.phone ?? "+91 98000 00000",
      leadEmail: thread.email,
      source: `DEAL_BRAIN_${thread.channels.join("_")}`,
      language: "hinglish",
      rawInquiry: `${thread.bhk ?? ""}BHK ${this.formatBudget(thread)} ${thread.localities.join(", ")} | ${thread.lastBuyerMessage}`.trim(),
      dealBrainSignals: {
        threadId: thread.threadId,
        channels: thread.channels,
        stage: thread.stage,
        priorityScore: thread.callPriorityScore,
        hiddenObjections: thread.signals.hiddenObjections.map((o) => o.summaryLine),
        recommendedNextMessage: thread.signals.recommendedNextMessage,
        bhk: thread.bhk,
        budgetMinLakhs: thread.budgetMinLakhs,
        budgetMaxLakhs: thread.budgetMaxLakhs,
        localities: thread.localities,
        brokerName: this.data.brokerName,
      },
    };

    let remoteDelivered = false;
    let deliveryMessage = "LeadPulse Webhook URL set nahi hai — Ecosystem Settings mein daalein.";

    if (targetUrl && /^https?:\/\//i.test(targetUrl)) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const res = await fetch(targetUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(ecoSecret ? { "x-ecosystem-secret": ecoSecret } : {}),
          },
          signal: controller.signal,
          body: JSON.stringify(payload),
        });
        remoteDelivered = res.ok;
        deliveryMessage = res.ok
          ? `Synced live to LeadPulse (${res.status}) ✅`
          : `LeadPulse returned HTTP ${res.status}.`;
      } catch (err) {
        deliveryMessage = `LeadPulse unreachable: ${err instanceof Error ? err.message : String(err)}`;
      } finally {
        clearTimeout(timer);
      }
    }

    if (remoteDelivered) {
      thread.syncedToLeadPulseAt = new Date().toISOString();
      this.saveToDisk();
    }

    return { synced: true, remoteDelivered, deliveryMessage, payload, thread };
  }

  /**
   * Push a qualified DealBrain buyer straight into the central Zentrix CRM Master Register
   * via POST /api/enquiries (zero auth required, scoped by tenant_slug).
   */
  public async syncThreadToCrm(threadId: string) {
    const thread = this.data.threads.find((t) => t.threadId === threadId);
    if (!thread) throw new Error(`Thread ${threadId} not found.`);
    if (!thread.phone?.trim()) {
      throw new Error("CRM sync ke liye buyer ka phone number zaroori hai.");
    }

    const eco = this.getEcosystemConfig();
    const crmApiUrl = eco.crmApiUrl.replace(/\/+$/, "");
    const tenantSlug = eco.crmTenantSlug;

    const payload = {
      name: thread.buyerName,
      phone: thread.phone,
      email: thread.email || null,
      city: thread.localities[0] || null,
      property_type: thread.bhk ? `${thread.bhk}BHK` : null,
      budget: this.formatBudget(thread) !== "Budget TBD" ? this.formatBudget(thread) : null,
      source: `DealBrain (${thread.channels.join("+")})`,
      message: [
        `Stage: ${thread.stage} (Score ${thread.callPriorityScore})`,
        thread.assignedAgent ? `Agent: ${thread.assignedAgent}` : null,
        thread.callReason ? `Reason: ${thread.callReason}` : null,
        thread.lastBuyerMessage ? `Last Msg: ${thread.lastBuyerMessage}` : null,
      ]
        .filter(Boolean)
        .join(" | "),
      tenant_slug: tenantSlug,
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9000);
    try {
      const res = await fetch(`${crmApiUrl}/api/enquiries`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({}))) as {
        id?: string;
        ref_no?: string;
        error?: string;
      };
      if (!res.ok) {
        return {
          synced: false,
          crmRefNo: null,
          statusCode: res.status,
          message: data.error || `CRM returned HTTP ${res.status}`,
        };
      }
      thread.syncedToCrmAt = new Date().toISOString();
      thread.crmEnquiryRef = data.ref_no || data.id || "SYNCED";
      this.saveToDisk();
      return {
        synced: true,
        crmRefNo: thread.crmEnquiryRef,
        statusCode: res.status,
        message: `Synced to CRM Master Register (${thread.crmEnquiryRef}) ✅`,
        thread,
      };
    } catch (err) {
      return {
        synced: false,
        crmRefNo: null,
        statusCode: null,
        message: err instanceof Error ? err.message : "CRM unreachable",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Official Meta WhatsApp Business Cloud API Webhook handler:
   * Real-time auto-syncs incoming buyer messages into Deal Brain without manual exports.
   */
  public ingestMetaWhatsAppWebhook(payload: unknown) {
    const body = payload as {
      entry?: Array<{
        changes?: Array<{
          value?: {
            contacts?: Array<{ wa_id?: string; profile?: { name?: string } }>;
            messages?: Array<{
              id?: string;
              from?: string;
              timestamp?: string;
              type?: string;
              text?: { body?: string };
              audio?: { id?: string };
            }>;
          };
        }>;
      }>;
    };

    let importedMessages = 0;
    let totalRedacted = 0;
    const touchedThreads: BuyerThread[] = [];

    for (const entry of body.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const val = change.value;
        if (!val?.messages?.length) continue;

        const contactMap = new Map<string, string>();
        for (const c of val.contacts ?? []) {
          if (c.wa_id && c.profile?.name) contactMap.set(c.wa_id, c.profile.name);
        }

        for (const m of val.messages) {
          const fromPhone = m.from || "";
          const buyerName = contactMap.get(fromPhone) || `WhatsApp ${fromPhone.slice(-4) || "Buyer"}`;
          const rawText =
            m.text?.body?.trim() ||
            (m.type === "audio" ? "[WhatsApp Voice Note received via Cloud API]" : `[${m.type || "media"} message]`);

          const { maskedText, redactedCount } = scrubSensitivePii(rawText);
          const sentAt = m.timestamp
            ? new Date(Number(m.timestamp) * 1000).toISOString()
            : new Date().toISOString();

          const d = new Date(sentAt);
          const pad = (n: number) => String(n).padStart(2, "0");
          const displayTime = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${String(d.getFullYear()).slice(-2)}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;

          const threadId = this.findOrCreateThreadId(buyerName, null, fromPhone);
          const isNewThread = !this.data.threads.some((t) => t.threadId === threadId);
          const existingSigs = this.getExistingMessageSignatures(threadId);
          const textWithPhone = fromPhone && !maskedText.includes(fromPhone) ? `${maskedText}` : maskedText;
          const sig = `${sentAt}|${buyerName}|${textWithPhone}`;

          if (!existingSigs.has(sig)) {
            this.data.messages.push({
              id: `msg_${randomUUID().slice(0, 10)}`,
              threadId,
              channel: "WHATSAPP",
              sender: buyerName,
              isBroker: false,
              sentAtIso: sentAt,
              displayTime,
              rawText: fromPhone ? `${rawText} (${fromPhone})` : rawText,
              maskedText: textWithPhone,
              isVoiceNotePlaceholder: m.type === "audio",
              piiRedactedCount: redactedCount,
            });
            importedMessages++;
            totalRedacted += redactedCount;
          }

          const updated = this.rebuildAndSaveThread(threadId, buyerName, (t) => {
            if (fromPhone && !t.phone) t.phone = fromPhone.startsWith("+") ? fromPhone : `+${fromPhone}`;
            if (isNewThread && !t.assignedAgent) {
              const autoAgent = this.pickNextRoundRobinAgent();
              if (autoAgent) t.assignedAgent = autoAgent;
            }
          });
          if (fromPhone) this.markRevivalReplyByPhone(fromPhone);
          touchedThreads.push(updated);
        }
      }
    }

    return { importedMessages, totalRedacted, threads: touchedThreads };
  }

  public async analyzeVideoWalkthrough(req: AnalyzeVideoRequest): Promise<VideoPropertyReport> {
    return analyzeWalkthroughVideo(req, this.data.threads, this.llmConfig);
  }

  // ─── Commission Tracker ─────────────────────────────────────────────────────

  public logDeal(input: {
    buyerName: string;
    threadId?: string;
    propertyTitle: string;
    locality: string;
    bhk?: number;
    salePriceLakhs: number;
    agreedCommissionPct: number;
    builderOfferedCommissionPct: number;
    status: import("./types.ts").DealStatus;
    notes?: string;
  }): import("./types.ts").DealRecord {
    const expectedCommissionInr = Math.round(
      (input.salePriceLakhs * input.agreedCommissionPct * 1_00_000) / 100,
    );
    const builderCommissionInr = Math.round(
      (input.salePriceLakhs * input.builderOfferedCommissionPct * 1_00_000) / 100,
    );
    const discrepancyInr = expectedCommissionInr - builderCommissionInr;
    const discrepancyFlag =
      builderCommissionInr > 0 &&
      Math.abs(discrepancyInr) / builderCommissionInr > 0.1;

    const deal: import("./types.ts").DealRecord = {
      id: `deal_${randomUUID().slice(0, 8)}`,
      buyerName: input.buyerName.trim(),
      threadId: input.threadId ?? null,
      propertyTitle: input.propertyTitle.trim(),
      locality: input.locality.trim(),
      bhk: input.bhk ?? null,
      salePriceLakhs: input.salePriceLakhs,
      agreedCommissionPct: input.agreedCommissionPct,
      builderOfferedCommissionPct: input.builderOfferedCommissionPct,
      expectedCommissionInr,
      builderCommissionInr,
      discrepancyInr,
      discrepancyFlag,
      status: input.status,
      closedAtIso:
        input.status === "REGISTERED" ? new Date().toISOString() : null,
      createdAtIso: new Date().toISOString(),
      notes: input.notes?.trim() ?? "",
    };

    this.data.deals.unshift(deal);
    this.saveToDisk();
    return deal;
  }

  public updateDealStatus(
    dealId: string,
    status: import("./types.ts").DealStatus,
  ): import("./types.ts").DealRecord {
    const deal = this.data.deals.find((d) => d.id === dealId);
    if (!deal) throw new Error(`Deal ${dealId} not found.`);
    deal.status = status;
    if (status === "REGISTERED") deal.closedAtIso = new Date().toISOString();
    this.saveToDisk();
    return deal;
  }

  public deleteDeal(dealId: string): boolean {
    const before = this.data.deals.length;
    this.data.deals = this.data.deals.filter((d) => d.id !== dealId);
    if (this.data.deals.length !== before) { this.saveToDisk(); return true; }
    return false;
  }

  public getCommissionSummary(): import("./types.ts").CommissionSummary {
    const deals = this.data.deals;
    const closed = deals.filter((d) => d.status === "REGISTERED");
    return {
      totalDeals: deals.length,
      closedDeals: closed.length,
      totalExpectedInr: deals.reduce((s, d) => s + d.expectedCommissionInr, 0),
      totalBuilderInr: deals.reduce((s, d) => s + d.builderCommissionInr, 0),
      totalDiscrepancyInr: deals.reduce((s, d) => s + d.discrepancyInr, 0),
      flaggedDeals: deals.filter((d) => d.discrepancyFlag).length,
      deals,
    };
  }

  // ─── BrokerOS: Update Thread Phone ─────────────────────────────────────────

  public updateThreadPhone(threadId: string, phone: string): import("./types.ts").BuyerThread {
    const thread = this.data.threads.find((t) => t.threadId === threadId);
    if (!thread) throw new Error(`Thread ${threadId} not found.`);
    thread.phone = phone.trim() || null;
    this.saveToDisk();
    return thread;
  }

  // ─── BrokerOS: Silence Alerts ───────────────────────────────────────────────

  public getSilenceAlerts(thresholdDays = 7): Array<{
    thread: import("./types.ts").BuyerThread;
    silenceDays: number;
    followUpDraft: string;
    autoReminderExists: boolean;
  }> {
    const nowMs = Date.now();

    return this.data.threads
      .filter((t) => t.stage === "HOT" || t.stage === "WARM")
      .map((t) => {
        const silenceDays = Math.floor(
          (nowMs - new Date(t.lastMessageAtIso).getTime()) / 86_400_000,
        );
        return { t, silenceDays };
      })
      .filter(({ silenceDays }) => silenceDays >= thresholdDays)
      .sort((a, b) => b.t.callPriorityScore - a.t.callPriorityScore)
      .map(({ t, silenceDays }) => {
        const propSuggestion = this.data.inventory.find(
          (p) =>
            (t.bhk === null || p.bhk === t.bhk) &&
            (t.budgetMaxLakhs === null || p.priceLakhs <= t.budgetMaxLakhs + 5),
        );
        const propSnippet = propSuggestion
          ? ` Ek fresh option hai — ${propSuggestion.title} (${propSuggestion.locality}, ₹${propSuggestion.priceLakhs}L).`
          : "";

        const followUpDraft =
          `Namaste ${t.buyerName} ji! Kaafi time ho gaya, aapse baat nahi hui.${propSnippet} Thoda time ho toh call karein?`;

        const autoReminderExists = this.data.reminders.some(
          (r) => r.threadId === t.threadId && r.status === "PENDING",
        );

        return { thread: t, silenceDays, followUpDraft, autoReminderExists };
      });
  }

  // ─── Agentic Mode: Proactive 1-Tap Actions (Human-in-the-Loop) ──────────────

  private todayDateKey(): string {
    return new Date().toISOString().slice(0, 10);
  }

  public getAgentActions(): {
    generatedAtIso: string;
    pendingCount: number;
    approvedTodayCount: number;
    actions: import("./types.ts").AgentActionItem[];
  } {
    const todayKey = this.todayDateKey();
    const log = this.data.agentActionLog ?? [];
    const handledToday = new Set(
      log.filter((e) => e.dateKey === todayKey).map((e) => e.id),
    );
    const approvedTodayCount = log.filter(
      (e) => e.dateKey === todayKey && e.action === "APPROVED",
    ).length;

    const actions: import("./types.ts").AgentActionItem[] = [];
    const usedThreads = new Set<string>();
    const nowMs = Date.now();

    // 1. Closing Push: highest-priority HOT buyers with token/urgency/unfinished promise
    const hotClosing = [...this.data.threads]
      .filter(
        (t) =>
          t.stage === "HOT" &&
          (t.signals.urgencyLevel === "HIGH" || Boolean(t.signals.unfinishedPromise)),
      )
      .sort((a, b) => b.callPriorityScore - a.callPriorityScore);

    for (const t of hotClosing.slice(0, 2)) {
      const id = `closing:${t.threadId}`;
      if (handledToday.has(id)) continue;
      const silenceDays = Math.max(
        0,
        Math.floor((nowMs - new Date(t.lastMessageAtIso).getTime()) / 86_400_000),
      );
      actions.push({
        id,
        type: "CLOSING_PUSH",
        threadId: t.threadId,
        buyerName: t.buyerName,
        phone: t.phone,
        priority: 100 + t.callPriorityScore,
        headline: `${t.buyerName} — Deal close karne ka mauka`,
        reason: t.signals.unfinishedPromise
          ? `${t.signals.unfinishedPromise} (${silenceDays > 0 ? `${silenceDays} din se pending` : "aaj follow-up karo"})`
          : t.callReason,
        draftMessage: t.signals.recommendedNextMessage,
        silenceDays,
      });
      usedThreads.add(t.threadId);
    }

    // 2. Silence Rescue: HOT/WARM buyers quiet for 5+ days
    const silent = this.getSilenceAlerts(5);
    for (const s of silent) {
      if (usedThreads.has(s.thread.threadId)) continue;
      const id = `silence:${s.thread.threadId}`;
      if (handledToday.has(id)) continue;
      actions.push({
        id,
        type: "SILENCE_RESCUE",
        threadId: s.thread.threadId,
        buyerName: s.thread.buyerName,
        phone: s.thread.phone,
        priority: 80 + Math.min(20, s.silenceDays),
        headline: `${s.thread.buyerName} — ${s.silenceDays} din se chup hain`,
        reason: `${s.thread.stage} buyer hai, turant check-in nahi kiya toh deal slip ho sakti hai.`,
        draftMessage: s.followUpDraft,
        silenceDays: s.silenceDays,
      });
      usedThreads.add(s.thread.threadId);
      if (actions.length >= 4) break;
    }

    // 3. Objection + Inventory Match: pair hidden objection buyers with matching flat
    for (const t of this.data.threads) {
      if (usedThreads.has(t.threadId)) continue;
      if (!t.signals.hiddenObjections?.length) continue;
      const id = `match:${t.threadId}`;
      if (handledToday.has(id)) continue;

      const match = this.data.inventory.find(
        (p) =>
          (t.bhk === null || p.bhk === t.bhk) &&
          (t.budgetMaxLakhs === null || t.budgetMaxLakhs < 15 || p.priceLakhs <= t.budgetMaxLakhs + 8),
      );
      if (!match) continue;

      const obj = t.signals.hiddenObjections[0];
      actions.push({
        id,
        type: "OBJECTION_MATCH",
        threadId: t.threadId,
        buyerName: t.buyerName,
        phone: t.phone,
        priority: 72,
        headline: `${t.buyerName} ke liye matching flat mila`,
        reason: `${obj.summaryLine} — ${match.title} (₹${match.priceLakhs}L) fit baith sakta hai.`,
        draftMessage: `Namaste ${t.buyerName}, aapki requirement ko dhyan mein rakh kar ek accha option mila hai: ${match.title} (${match.locality}, ₹${match.priceLakhs}L) — ${match.highlights}. Kya main iski details share karun?`,
        matchedPropertyTitle: match.title,
      });
      usedThreads.add(t.threadId);
      if (actions.length >= 5) break;
    }

    // 4. Auto Reminder proposal for HOT/WARM buyers without pending reminder
    for (const t of this.data.threads) {
      if (t.stage === "COLD" || usedThreads.has(t.threadId)) continue;
      const hasRem = this.data.reminders.some(
        (r) => r.threadId === t.threadId && r.status === "PENDING",
      );
      if (hasRem) continue;
      const id = `remind:${t.threadId}`;
      if (handledToday.has(id)) continue;

      actions.push({
        id,
        type: "AUTO_REMINDER",
        threadId: t.threadId,
        buyerName: t.buyerName,
        phone: t.phone,
        priority: 60,
        headline: `${t.buyerName} ka follow-up reminder lagao`,
        reason: `Is ${t.stage} buyer ka abhi koi reminder set nahi hai.`,
        draftMessage: `Follow up with ${t.buyerName}: ${t.callReason}`,
      });
      if (actions.length >= 5) break;
    }

    actions.sort((a, b) => b.priority - a.priority);
    const top = actions.slice(0, 5);

    return {
      generatedAtIso: new Date().toISOString(),
      pendingCount: top.length,
      approvedTodayCount,
      actions: top,
    };
  }

  public approveAgentAction(input: {
    actionId: string;
    threadId: string;
    type: import("./types.ts").AgentActionType;
    draftMessage?: string;
  }) {
    if (!this.data.agentActionLog) this.data.agentActionLog = [];
    this.data.agentActionLog.push({
      id: input.actionId,
      action: "APPROVED",
      atIso: new Date().toISOString(),
      dateKey: this.todayDateKey(),
    });

    const thread = this.data.threads.find((t) => t.threadId === input.threadId);
    let reminder: ReminderItem | null = null;

    if (thread) {
      const note =
        input.type === "AUTO_REMINDER"
          ? input.draftMessage || `Follow up with ${thread.buyerName}`
          : `[Agent Approved] WhatsApp draft ready: ${(input.draftMessage || thread.signals.recommendedNextMessage).slice(0, 120)}`;
      reminder = this.createAutoReminder({
        threadId: thread.threadId,
        triggerType: "CALL",
        dueDateLabel: input.type === "CLOSING_PUSH" ? "Aaj shaam" : "Kal subah 10 baje",
        customNote: note,
      });
    } else {
      this.saveToDisk();
    }

    const digits = String(thread?.phone || "").replace(/\D/g, "");
    const text = input.draftMessage || thread?.signals.recommendedNextMessage || "";
    const waUrl =
      input.type === "AUTO_REMINDER"
        ? null
        : `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;

    return {
      ok: true,
      waUrl,
      reminder,
      message:
        input.type === "AUTO_REMINDER"
          ? `Reminder save ho gaya for ${thread?.buyerName ?? "buyer"}!`
          : `Approved! ${thread?.buyerName ?? "Buyer"} ka WhatsApp open ho raha hai.`,
    };
  }

  public dismissAgentAction(actionId: string) {
    if (!this.data.agentActionLog) this.data.agentActionLog = [];
    this.data.agentActionLog.push({
      id: actionId,
      action: "DISMISSED",
      atIso: new Date().toISOString(),
      dateKey: this.todayDateKey(),
    });
    this.saveToDisk();
    return { ok: true };
  }

  // ─── BrokerOS: Auto Reminder ────────────────────────────────────────────────

  public createAutoReminder(input: {
    threadId: string;
    triggerType: "CALL" | "VISIT" | "MANUAL";
    dueDateLabel?: string;
    customNote?: string;
  }): import("./types.ts").ReminderItem {
    const thread = this.data.threads.find((t) => t.threadId === input.threadId);
    if (!thread) throw new Error(`Thread ${input.threadId} not found.`);

    // Smart due-date: CALL → kal, VISIT → 2 din baad, MANUAL → caller decides
    const dueDateLabel =
      input.dueDateLabel?.trim() ||
      (input.triggerType === "VISIT" ? "Parso (2 din baad)" : "Kal");

    // Auto-draft based on trigger type
    const propSuggestion = this.data.inventory.find(
      (p) =>
        (thread.bhk === null || p.bhk === thread.bhk) &&
        (thread.budgetMaxLakhs === null || p.priceLakhs <= thread.budgetMaxLakhs + 5),
    );
    const propSnippet = propSuggestion
      ? ` Ek aur option hai — ${propSuggestion.title} (${propSuggestion.locality}, ₹${propSuggestion.priceLakhs}L).`
      : "";

    const draftMap: Record<string, string> = {
      CALL: `Namaste ${thread.buyerName} ji, aaj baat achi rahi! ${propSnippet} ${dueDateLabel} detail bhejta hoon.`,
      VISIT: `Namaste ${thread.buyerName} ji, site visit ke liye shukriya!${propSnippet} ${dueDateLabel} feedback pe baat karte hain.`,
      MANUAL: `Namaste ${thread.buyerName} ji, follow-up ke liye — ${input.customNote || thread.signals.recommendedNextMessage}`,
    };

    const note =
      input.customNote?.trim() ||
      (input.triggerType === "CALL"
        ? `Call ke baad follow-up — ${thread.callReason}`
        : input.triggerType === "VISIT"
          ? `Site visit ke baad follow-up`
          : thread.callReason);

    const reminder: import("./types.ts").ReminderItem = {
      id: `rem_${randomUUID().slice(0, 8)}`,
      buyerName: thread.buyerName,
      threadId: input.threadId,
      dueDateLabel,
      note,
      followUpDraft: draftMap[input.triggerType],
      createdAtIso: new Date().toISOString(),
      status: "PENDING",
    };

    this.data.reminders.unshift(reminder);
    this.saveToDisk();
    return reminder;
  }

  // ─── BrokerOS: Daily Briefing ───────────────────────────────────────────────

  public getDailyBriefing(): import("./types.ts").DailyBriefing {
    const now = new Date();
    const nowMs = now.getTime();
    const brokerName = this.data.brokerName || "Broker";

    // Build enriched item for each thread
    const items: import("./types.ts").BriefingBuyerItem[] = this.data.threads
      .map((t) => {
        const silenceDays = Math.floor(
          (nowMs - new Date(t.lastMessageAtIso).getTime()) / 86_400_000,
        );

        // Budget label
        const budgetLabel =
          t.budgetMinLakhs !== null && t.budgetMaxLakhs !== null
            ? `₹${t.budgetMinLakhs}–${t.budgetMaxLakhs}L`
            : t.budgetMaxLakhs !== null
              ? `₹${t.budgetMaxLakhs}L`
              : "Budget unknown";

        // Pre-written WhatsApp follow-up draft
        const propSuggestion =
          this.data.inventory.find(
            (p) =>
              (t.bhk === null || p.bhk === t.bhk) &&
              (t.budgetMaxLakhs === null || p.priceLakhs <= t.budgetMaxLakhs + 5),
          );
        const propSnippet = propSuggestion
          ? ` Ek option dekha hai aapke liye — ${propSuggestion.title} (${propSuggestion.locality}, ₹${propSuggestion.priceLakhs}L).`
          : "";
        const followUpDraft =
          `Namaste ${t.buyerName} ji! Aapke liye kuch naya aaya hai.${propSnippet} Thoda time ho toh baat karte hain?`;

        return {
          threadId: t.threadId,
          buyerName: t.buyerName,
          phone: t.phone,
          channels: t.channels,
          stage: t.stage,
          callPriorityScore: t.callPriorityScore,
          callReason: t.callReason,
          silenceDays,
          budgetLabel,
          bhk: t.bhk,
          localities: t.localities,
          lastBuyerMessage: t.lastBuyerMessage,
          followUpDraft,
          silenceAlert: (t.stage === "HOT" || t.stage === "WARM") && silenceDays >= 7,
        };
      })
      .sort((a, b) => b.callPriorityScore - a.callPriorityScore);

    const hotBuyers = items.filter((i) => i.stage === "HOT");
    const warmBuyers = items.filter((i) => i.stage === "WARM").slice(0, 5);
    const silenceAlerts = items.filter((i) => i.silenceAlert);
    const topPickToday = items[0] ?? null;
    const totalPendingFollowUps = hotBuyers.length + warmBuyers.length;

    // Greeting based on time of day
    const hour = now.getHours();
    const timeGreet =
      hour < 12 ? "Subah Mubarak" : hour < 17 ? "Namaskar" : "Shaam Mubarak";
    const followUpLine =
      totalPendingFollowUps > 0
        ? `Aaj ${totalPendingFollowUps} follow-up pending hain.`
        : "Aaj koi pending follow-up nahi — naya data upload karein!";
    const alertLine =
      silenceAlerts.length > 0
        ? ` ${silenceAlerts.length} buyer(s) 7+ din se chup hain — unhe zaroor contact karein.`
        : "";

    return {
      brokerName,
      generatedAtIso: now.toISOString(),
      greetingHinglish: `${timeGreet} ${brokerName} bhai! ${followUpLine}${alertLine}`,
      totalPendingFollowUps,
      hotBuyers,
      warmBuyers,
      silenceAlerts,
      topPickToday,
    };
  }

  public addPropertyToInventory(input: {
    title: string;
    locality: string;
    bhk: number;
    priceLakhs: number;
    highlights: string;
  }): PropertyInventoryItem {
    const item: PropertyInventoryItem = {
      id: `prop_${randomUUID().slice(0, 8)}`,
      title: input.title.trim(),
      locality: input.locality.trim(),
      bhk: input.bhk,
      priceLakhs: input.priceLakhs,
      highlights: input.highlights.trim(),
    };
    this.data.inventory.unshift(item);
    this.saveToDisk();
    return item;
  }

  public deleteInventoryItem(id: string): boolean {
    const before = this.data.inventory.length;
    this.data.inventory = this.data.inventory.filter((p) => p.id !== id);
    if (this.data.inventory.length !== before) {
      this.saveToDisk();
      return true;
    }
    return false;
  }

  public deleteThread(threadId: string): { deleted: boolean; removedMessages: number; removedReminders: number } {
    const beforeThreads = this.data.threads.length;
    const beforeMsgs = this.data.messages.length;
    const beforeRems = this.data.reminders.length;
    this.data.threads = this.data.threads.filter((t) => t.threadId !== threadId);
    if (this.data.threads.length === beforeThreads) {
      return { deleted: false, removedMessages: 0, removedReminders: 0 };
    }
    this.data.messages = this.data.messages.filter((m) => m.threadId !== threadId);
    this.data.reminders = this.data.reminders.filter((r) => r.threadId !== threadId);
    this.saveToDisk();
    return {
      deleted: true,
      removedMessages: beforeMsgs - this.data.messages.length,
      removedReminders: beforeRems - this.data.reminders.length,
    };
  }

  public toggleReminderStatus(reminderId: string): ReminderItem {
    const rem = this.data.reminders.find((r) => r.id === reminderId);
    if (!rem) throw new Error(`Reminder ${reminderId} not found.`);
    rem.status = rem.status === "PENDING" ? "DONE" : "PENDING";
    this.saveToDisk();
    return rem;
  }

  public clearAllCustomerData() {
    this.data.messages = [];
    this.data.threads = [];
    this.data.reminders = [];
    this.saveToDisk();
  }

  /**
   * Idea 3: Generates a 30-second personalized Hinglish voice-note teleprompter script
   * from a buyer's actual WhatsApp/Call/Email history + a matched property.
   * Zero voice cloning: broker reads/records in their own voice or sends text fallback.
   */
  public async generatePersonalizedBuyerScript(
    threadId: string,
    propertyId?: string,
    visitSlot = "kal shaam 5 baje",
  ): Promise<PersonalizedPitchScript> {
    const thread = this.data.threads.find((t) => t.threadId === threadId);
    if (!thread) throw new Error(`Thread ${threadId} not found.`);

    const msgs = this.getThreadMessages(threadId);
    const buyerMsgs = msgs.filter((m) => !m.isBroker);

    // Pick explicitly requested property or best match from inventory
    let prop: PropertyInventoryItem | null = propertyId
      ? this.data.inventory.find((p) => p.id === propertyId) ?? null
      : null;

    if (!prop && this.data.inventory.length > 0) {
      const scored = this.data.inventory.map((p) => {
        let s = 0;
        if (thread.bhk !== null && p.bhk === thread.bhk) s += 30;
        if (thread.budgetMaxLakhs !== null) {
          if (p.priceLakhs <= thread.budgetMaxLakhs + 5 && p.priceLakhs >= (thread.budgetMinLakhs ?? 0) - 8) {
            s += 25;
          }
        }
        if (
          thread.localities.some(
            (l) =>
              p.locality.toLowerCase().includes(l.toLowerCase()) ||
              l.toLowerCase().includes(p.locality.toLowerCase()),
          )
        ) {
          s += 20;
        }
        return { p, s };
      });
      scored.sort((a, b) => b.s - a.s);
      prop = scored[0]?.p ?? null;
    }

    // Extract personal buyer memory hooks + verifiable evidence quotes
    const hookDefs: Array<{ label: string; regex: RegExp }> = [
      { label: "school distance / DPS", regex: /\b(school|dps|bus|kids|bacch|bacho)\b/i },
      { label: "metro connectivity", regex: /\b(metro|station|commute)\b/i },
      { label: "modular kitchen / layout", regex: /\b(kitchen|layout|spacious|balcony|corner)\b/i },
      { label: "east-facing / vastu", regex: /\b(east|north|vastu|sunlight|roshni)\b/i },
      { label: "home loan / registry", regex: /\b(loan|sanction|registry|bank|oc)\b/i },
      { label: "quick possession / timeline", regex: /\b(is mahine|this month|is hafte|ready|saturday|weekend)\b/i },
    ];

    const matchedHooks: string[] = [];
    const evidenceMsgMap = new Map<string, WhatsAppMessage>();

    for (const h of hookDefs) {
      const hit = [...buyerMsgs].reverse().find((m) => h.regex.test(m.maskedText));
      if (hit) {
        matchedHooks.push(h.label);
        evidenceMsgMap.set(hit.id, hit);
      }
    }
    if (evidenceMsgMap.size === 0 && buyerMsgs.length > 0) {
      const last = buyerMsgs[buyerMsgs.length - 1];
      evidenceMsgMap.set(last.id, last);
    }

    const evidenceQuotes = [...evidenceMsgMap.values()]
      .slice(0, 3)
      .map((m) => this.toCitation(m, thread.buyerName));

    const propLabel = prop ? `${prop.title} (${prop.locality}, ₹${prop.priceLakhs} Lakh)` : "aapke budget ke matching option";
    const hookText =
      matchedHooks.length >= 2
        ? `${matchedHooks[0]} aur ${matchedHooks[1]}`
        : matchedHooks[0] ?? (thread.bhk ? `${thread.bhk}BHK aur budget` : "aapki requirement");

    let script =
      `Namaste ${thread.buyerName} ji! Aapne pichhli baat mein ${hookText} ki baat ki thi — usi ke hisaab se ek strong option shortlist kiya hai: ${propLabel}. ` +
      `${prop ? `${prop.highlights}. ` : ""}Kya hum ${visitSlot} 15 minute ki short visit rakh lein? Aap batayein toh exact details aur floor plan abhi bhej deta hoon.`;

    let engineUsed: PersonalizedPitchScript["engineUsed"] = "LOCAL_HYBRID";

    // Optional LLM polish grounded strictly in extracted quotes
    if (this.llmConfig.groqApiKey || this.llmConfig.geminiApiKey || this.llmConfig.openaiApiKey) {
      const llm = await this.tryLlmSynthesize(
        `Write a warm, natural 30-second (55-70 words) spoken Hinglish voice-note script for ${thread.buyerName} referencing ONLY their actual quotes (${hookText}) and this property: ${propLabel}. End by asking for a visit at ${visitSlot}.`,
        [thread],
        [...evidenceMsgMap.values()],
      );
      if (llm) {
        script = llm.answer;
        engineUsed = llm.mode;
      }
    }

    const wordCount = script.split(/\s+/).filter(Boolean).length;
    const estimatedReadSec = Math.max(15, Math.min(45, Math.round((wordCount / 130) * 60)));

    return {
      threadId: thread.threadId,
      buyerName: thread.buyerName,
      propertyId: prop?.id ?? null,
      propertyTitle: prop?.title ?? "Custom Matching Property",
      propertyPriceLakhs: prop?.priceLakhs ?? null,
      matchedMemoryHooks: matchedHooks,
      evidenceQuotes,
      script30SecHinglish: script,
      whatsappTextFallback: script,
      estimatedReadSec,
      engineUsed,
      consentReminder: "No AI voice cloning — apni khud ki awaaz mein 30s record karein ya WhatsApp text bhejein.",
    };
  }

  public startRolePlay(opts: {
    repName?: string;
    personaId?: ToughPersonaId;
    propertyId?: string;
    threadId?: string;
  }): RolePlaySession {
    const property =
      (opts.propertyId ? this.data.inventory.find((p) => p.id === opts.propertyId) : null) ??
      this.data.inventory[0] ??
      null;
    const linkedThread = opts.threadId
      ? this.data.threads.find((t) => t.threadId === opts.threadId) ?? null
      : null;

    const session = createRolePlaySession({
      repName: opts.repName || this.data.brokerName || "Sales Rep",
      personaId: opts.personaId || "PRICE_SQUEEZER",
      property,
      linkedThread,
    });
    this.data.rolePlaySessions ??= [];
    this.data.rolePlaySessions.unshift(session);
    if (this.data.rolePlaySessions.length > 20) {
      this.data.rolePlaySessions = this.data.rolePlaySessions.slice(0, 20);
    }
    this.saveToDisk();
    return session;
  }

  public async submitRolePlayTurn(sessionId: string, brokerMessage: string) {
    const session = (this.data.rolePlaySessions ?? []).find((s) => s.sessionId === sessionId);
    if (!session) throw new Error(`Role-play session ${sessionId} not found.`);
    const res = await processRolePlayTurn(session, brokerMessage, this.llmConfig);
    this.saveToDisk();
    return res;
  }

  public finishRolePlay(sessionId: string) {
    const session = (this.data.rolePlaySessions ?? []).find((s) => s.sessionId === sessionId);
    if (!session) throw new Error(`Role-play session ${sessionId} not found.`);
    const evaluation = evaluateRolePlaySession(session);
    this.saveToDisk();
    return { session, evaluation };
  }

  public async stageEmptyRoom(input: GenerateStagingInput): Promise<VirtualStagingResult> {
    return generateVirtualStaging(input, this.llmConfig);
  }

  private findOrCreateThreadId(buyerName: string, buyerEmail?: string | null, phone?: string | null): string {
    const lowerName = buyerName.trim().toLowerCase();
    const normPhone = phone ? phone.replace(/\D/g, "").slice(-10) : "";
    const existing = this.data.threads.find(
      (t) =>
        t.buyerName.toLowerCase() === lowerName ||
        (buyerEmail && t.email && t.email.toLowerCase() === buyerEmail.toLowerCase()) ||
        (normPhone && t.phone && t.phone.replace(/\D/g, "").slice(-10) === normPhone),
    );
    return existing?.threadId ?? `thr_${randomUUID().slice(0, 8)}`;
  }

  private getExistingMessageSignatures(threadId: string): Set<string> {
    return new Set(
      this.data.messages
        .filter((m) => m.threadId === threadId)
        .map((m) => `${m.sentAtIso}|${m.sender}|${m.maskedText}`),
    );
  }

  private rebuildAndSaveThread(
    threadId: string,
    buyerName: string,
    mutator?: (t: BuyerThread) => void,
  ): BuyerThread {
    const existing = this.data.threads.find((t) => t.threadId === threadId);
    const msgs = this.getThreadMessages(threadId);
    const rebuilt = buildBuyerThread(threadId, existing?.buyerName ?? buyerName, msgs);
    if (existing) {
      rebuilt.syncedToLeadPulseAt = existing.syncedToLeadPulseAt;
      rebuilt.syncedToCrmAt = existing.syncedToCrmAt ?? null;
      rebuilt.crmEnquiryRef = existing.crmEnquiryRef ?? null;
      rebuilt.pushedToBuilderPulseAt = existing.pushedToBuilderPulseAt ?? null;
      rebuilt.builderPulseLeadId = existing.builderPulseLeadId ?? null;
      rebuilt.ecosystemSource = existing.ecosystemSource ?? null;
      rebuilt.assignedAgent = existing.assignedAgent ?? null;
    }
    if (mutator) mutator(rebuilt);

    const idx = this.data.threads.findIndex((t) => t.threadId === threadId);
    if (idx >= 0) this.data.threads[idx] = rebuilt;
    else this.data.threads.push(rebuilt);

    this.data.threads.sort((a, b) => b.callPriorityScore - a.callPriorityScore);
    this.saveToDisk();
    return rebuilt;
  }

  private async tryTranscribeAudio(
    audioBase64: string,
    mimeType: string,
    fileName: string,
  ): Promise<{ source: "GEMINI_AUDIO" | "OPENAI_WHISPER"; text: string } | null> {
    if (this.llmConfig.geminiApiKey) {
      try {
        const model = this.llmConfig.geminiModel || "gemini-2.5-flash";
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(this.llmConfig.geminiApiKey)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [
                {
                  parts: [
                    {
                      text: "Transcribe this Indian real estate broker phone call in Hinglish/English with speaker labels and timestamps, e.g. '[00:10] Broker: ...' and '[00:22] Buyer: ...'. Output transcript lines only.",
                    },
                    { inlineData: { mimeType, data: audioBase64 } },
                  ],
                },
              ],
            }),
          },
        );
        if (res.ok) {
          const json = (await res.json()) as {
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          };
          const text = json.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
          if (text) return { source: "GEMINI_AUDIO", text };
        }
      } catch {
        // Fall through
      }
    }

    if (this.llmConfig.openaiApiKey) {
      try {
        const buf = Buffer.from(audioBase64, "base64");
        const form = new FormData();
        form.append("model", "whisper-1");
        form.append("file", new Blob([buf], { type: mimeType }), fileName);

        const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
          method: "POST",
          headers: { Authorization: `Bearer ${this.llmConfig.openaiApiKey}` },
          body: form,
        });
        if (res.ok) {
          const json = (await res.json()) as { text?: string };
          if (json.text?.trim()) return { source: "OPENAI_WHISPER", text: json.text.trim() };
        }
      } catch {
        // Fall through
      }
    }

    return null;
  }

  private async tryLlmSynthesize(
    question: string,
    threads: BuyerThread[],
    messages: WhatsAppMessage[],
  ): Promise<{ mode: "GROQ" | "GEMINI" | "OPENAI"; answer: string } | null> {
    const validIds = new Set(messages.map((m) => m.id));
    if (validIds.size === 0) return null;

    const contextBlock = messages
      .slice(0, 18)
      .map((m) => {
        const t = threads.find((x) => x.threadId === m.threadId);
        return `[id=${m.id} | ${m.channel ?? "WHATSAPP"}] (${t?.buyerName ?? m.sender} | ${m.displayTime}) ${m.sender}: ${m.maskedText}`;
      })
      .join("\n");

    const prompt = [
      "You are Deal Brain, an honest Hinglish assistant for an Indian real estate broker.",
      "STRICT RULES:",
      "1. Answer ONLY from the WhatsApp, Call Recording, and Email messages below in crisp Hinglish.",
      "2. Never invent prices, promises, or future predictions (e.g. never say 'he will pay 85L').",
      "3. Return JSON: {\"answer\":\"...\",\"citedIds\":[\"msg_...\"]}",
      `Question: ${question}`,
      `Messages:\n${contextBlock}`,
    ].join("\n\n");

    if (this.llmConfig.groqApiKey) {
      try {
        const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.llmConfig.groqApiKey}`,
          },
          body: JSON.stringify({
            model: "llama-3.3-70b-versatile",
            temperature: 0.2,
            response_format: { type: "json_object" },
            messages: [{ role: "user", content: prompt }],
          }),
        });
        if (res.ok) {
          const json = (await res.json()) as {
            choices?: Array<{ message?: { content?: string } }>;
          };
          const raw = json.choices?.[0]?.message?.content;
          if (raw) {
            const parsed = JSON.parse(raw) as { answer?: string; citedIds?: string[] };
            const hasVerifiedCitation =
              Array.isArray(parsed.citedIds) && parsed.citedIds.some((id) => validIds.has(id));
            if (parsed.answer && hasVerifiedCitation) {
              return { mode: "GROQ", answer: parsed.answer };
            }
          }
        }
      } catch {
        // Fall through cleanly
      }
    }

    if (this.llmConfig.geminiApiKey) {
      try {
        const model = this.llmConfig.geminiModel || "gemini-2.5-flash";
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(this.llmConfig.geminiApiKey)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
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
            const parsed = JSON.parse(raw) as { answer?: string; citedIds?: string[] };
            const hasVerifiedCitation =
              Array.isArray(parsed.citedIds) && parsed.citedIds.some((id) => validIds.has(id));
            if (parsed.answer && hasVerifiedCitation) {
              return { mode: "GEMINI", answer: parsed.answer };
            }
          }
        }
      } catch {
        // Fall through cleanly
      }
    }

    if (this.llmConfig.openaiApiKey) {
      try {
        const res = await fetch("https://api.openai.com/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.llmConfig.openaiApiKey}`,
          },
          body: JSON.stringify({
            model: "gpt-4o-mini",
            temperature: 0.2,
            response_format: { type: "json_object" },
            messages: [{ role: "user", content: prompt }],
          }),
        });
        if (res.ok) {
          const json = (await res.json()) as {
            choices?: Array<{ message?: { content?: string } }>;
          };
          const raw = json.choices?.[0]?.message?.content;
          if (raw) {
            const parsed = JSON.parse(raw) as { answer?: string; citedIds?: string[] };
            const hasVerifiedCitation =
              Array.isArray(parsed.citedIds) && parsed.citedIds.some((id) => validIds.has(id));
            if (parsed.answer && hasVerifiedCitation) {
              return { mode: "OPENAI", answer: parsed.answer };
            }
          }
        }
      } catch {
        // Fall through cleanly
      }
    }

    return null;
  }

  private toCitation(m: WhatsAppMessage, buyerName: string): CitationQuote {
    return {
      messageId: m.id,
      threadId: m.threadId,
      channel: m.channel ?? "WHATSAPP",
      buyerName,
      sender: m.sender,
      displayTime: m.displayTime,
      subject: m.subject,
      quote: m.maskedText,
    };
  }

  private toMatchedBuyer(t: BuyerThread) {
    return {
      threadId: t.threadId,
      buyerName: t.buyerName,
      channels: t.channels ?? ["WHATSAPP"],
      bhk: t.bhk,
      budgetLabel: this.formatBudget(t),
      localities: t.localities,
      lastMessageAtIso: t.lastMessageAtIso,
    };
  }

  private formatBudget(t: BuyerThread): string {
    if (t.budgetMinLakhs === null || t.budgetMaxLakhs === null) return "Budget N/A";
    if (t.budgetMinLakhs === t.budgetMaxLakhs) return `${t.budgetMinLakhs}L`;
    return `${t.budgetMinLakhs}-${t.budgetMaxLakhs}L`;
  }

  // ─── Ecosystem Bridge: Config, Inbound Leads & BuilderPulse ────────────────

  public getEcosystemConfig() {
    return {
      leadPulseWebhookUrl: (
        this.data.leadPulseWebhookUrl ||
        process.env.LEADPULSE_WEBHOOK_URL?.trim() ||
        ""
      ).trim(),
      builderPulseUrl: (
        this.data.builderPulseUrl ||
        process.env.BUILDER_PULSE_URL?.trim() ||
        ""
      )
        .trim()
        .replace(/\/+$/, ""),
      crmApiUrl: (
        this.data.crmApiUrl ||
        process.env.CRM_API_URL?.trim() ||
        "https://zentrixcrm-server-production.up.railway.app"
      )
        .trim()
        .replace(/\/+$/, ""),
      crmTenantSlug: (
        this.data.crmTenantSlug ||
        process.env.CRM_TENANT_SLUG?.trim() ||
        "zentrix"
      ).trim(),
      secretConfigured: Boolean(process.env.ECOSYSTEM_SECRET?.trim()),
    };
  }

  public updateEcosystemConfig(opts: {
    leadPulseWebhookUrl?: string;
    builderPulseUrl?: string;
    crmApiUrl?: string;
    crmTenantSlug?: string;
  }) {
    if (opts.leadPulseWebhookUrl !== undefined) {
      this.data.leadPulseWebhookUrl = opts.leadPulseWebhookUrl.trim();
    }
    if (opts.builderPulseUrl !== undefined) {
      this.data.builderPulseUrl = opts.builderPulseUrl.trim().replace(/\/+$/, "");
    }
    if (opts.crmApiUrl !== undefined && opts.crmApiUrl.trim()) {
      this.data.crmApiUrl = opts.crmApiUrl.trim().replace(/\/+$/, "");
    }
    if (opts.crmTenantSlug !== undefined && opts.crmTenantSlug.trim()) {
      this.data.crmTenantSlug = opts.crmTenantSlug.trim();
    }
    this.saveToDisk();
    return this.getEcosystemStatus();
  }

  public getEcosystemStatus() {
    const cfg = this.getEcosystemConfig();
    const threads = this.data.threads;
    return {
      config: cfg,
      counts: {
        totalBuyers: threads.length,
        syncedToCrm: threads.filter((t) => Boolean(t.syncedToCrmAt || t.crmEnquiryRef)).length,
        syncedToLeadPulse: threads.filter((t) => Boolean(t.syncedToLeadPulseAt)).length,
        pushedToBuilderPulse: threads.filter((t) => Boolean(t.pushedToBuilderPulseAt || t.builderPulseLeadId)).length,
        inboundFromEcosystem: threads.filter((t) => Boolean(t.ecosystemSource)).length,
        dealsLogged: this.data.deals.length,
      },
    };
  }

  public ingestEcosystemLead(input: {
    source?: string;
    leadName: string;
    phone?: string | null;
    email?: string | null;
    channel?: InteractionChannel;
    message: string;
    assignedAgent?: string | null;
    sentAtIso?: string;
  }) {
    const sourceTag = (input.source || "ECOSYSTEM").trim().toUpperCase();
    const buyerName = input.leadName.trim() || "Ecosystem Lead";
    const rawPhone = input.phone?.trim() || null;
    const rawEmail = input.email?.trim() || null;
    const channel: InteractionChannel =
      input.channel === "CALL" || input.channel === "EMAIL" ? input.channel : "WHATSAPP";

    const { maskedText, redactedCount } = scrubSensitivePii(input.message.trim());
    const sentAt = input.sentAtIso ? new Date(input.sentAtIso).toISOString() : new Date().toISOString();
    const d = new Date(sentAt);
    const pad = (n: number) => String(n).padStart(2, "0");
    const displayTime = `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${String(d.getFullYear()).slice(-2)}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;

    const threadId = this.findOrCreateThreadId(buyerName, rawEmail, rawPhone);
    const isNewThread = !this.data.threads.some((t) => t.threadId === threadId);
    const existingSigs = this.getExistingMessageSignatures(threadId);
    const taggedText = `[${sourceTag}] ${maskedText}`;
    const sig = `${sentAt}|${buyerName}|${taggedText}`;

    let importedMessages = 0;
    if (!existingSigs.has(sig)) {
      this.data.messages.push({
        id: `msg_${randomUUID().slice(0, 10)}`,
        threadId,
        channel,
        sender: buyerName,
        isBroker: false,
        sentAtIso: sentAt,
        displayTime,
        rawText: rawPhone ? `${input.message.trim()} (${rawPhone})` : input.message.trim(),
        maskedText: taggedText,
        isVoiceNotePlaceholder: false,
        piiRedactedCount: redactedCount,
      });
      importedMessages = 1;
    }

    const thread = this.rebuildAndSaveThread(threadId, buyerName, (t) => {
      if (rawPhone && !t.phone) t.phone = rawPhone;
      if (rawEmail && !t.email) t.email = rawEmail;
      if (!t.ecosystemSource) t.ecosystemSource = sourceTag;
      if (input.assignedAgent?.trim()) {
        t.assignedAgent = input.assignedAgent.trim();
      } else if (isNewThread && !t.assignedAgent) {
        const autoAgent = this.pickNextRoundRobinAgent();
        if (autoAgent) t.assignedAgent = autoAgent;
      }
    });

    if (rawPhone) this.markRevivalReplyByPhone(rawPhone);

    return { ok: true, isNewThread, importedMessages, totalRedacted: redactedCount, thread };
  }

  public async pushToBuilderPulse(
    threadId: string,
    opts: { builderPulseUrl?: string; propertyTitle?: string; execName?: string },
  ): Promise<{ ok: boolean; leadId?: string; message: string; thread?: BuyerThread }> {
    const thread = this.data.threads.find((t) => t.threadId === threadId);
    if (!thread) throw new Error(`Thread ${threadId} not found.`);

    const eco = this.getEcosystemConfig();
    const targetUrl = (opts.builderPulseUrl?.trim() || eco.builderPulseUrl).replace(/\/+$/, "");
    if (!targetUrl || !/^https?:\/\//i.test(targetUrl)) {
      return {
        ok: false,
        message: "BuilderPulse URL set nahi hai — Ecosystem Settings mein daalein (e.g. https://builderpulse.example).",
      };
    }

    const budgetLabel =
      thread.budgetMaxLakhs ? `${thread.budgetMinLakhs ?? thread.budgetMaxLakhs}-${thread.budgetMaxLakhs}L` : "";
    const ecoSecret = process.env.ECOSYSTEM_SECRET?.trim();

    const payload = {
      leadName: thread.buyerName,
      phone: thread.phone ?? "+91 98000 00000",
      source: `DealBrain_Broker`,
      assignedExec: opts.execName ?? thread.assignedAgent ?? this.data.brokerName ?? "Broker",
      message: [
        thread.lastBuyerMessage,
        thread.bhk ? `${thread.bhk}BHK chahiye.` : "",
        budgetLabel ? `Budget: ${budgetLabel}.` : "",
        thread.localities.length ? `Preferred: ${thread.localities.join(", ")}.` : "",
      ].filter(Boolean).join(" "),
      budgetLakhs: thread.budgetMaxLakhs ?? undefined,
      dealBrainMeta: {
        threadId: thread.threadId,
        stage: thread.stage,
        callPriorityScore: thread.callPriorityScore,
        channels: thread.channels,
        brokerName: this.data.brokerName,
        propertyTitle: opts.propertyTitle ?? "",
      },
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(`${targetUrl}/api/ecosystem/broker-lead`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(ecoSecret ? { "x-ecosystem-secret": ecoSecret } : {}),
        },
        signal: controller.signal,
        body: JSON.stringify(payload),
      });
      const json = (await res.json().catch(() => ({}))) as { leadId?: string; message?: string; error?: string };
      if (res.ok) {
        thread.pushedToBuilderPulseAt = new Date().toISOString();
        thread.builderPulseLeadId = json.leadId || "SENT";
        this.saveToDisk();
        return {
          ok: true,
          leadId: thread.builderPulseLeadId,
          message: `✅ ${thread.buyerName} BuilderPulse mein lead ban gaya!`,
          thread,
        };
      }
      return { ok: false, message: `BuilderPulse returned ${res.status}: ${json.message ?? json.error ?? "unknown error"}` };
    } catch (err) {
      return { ok: false, message: `BuilderPulse unreachable: ${err instanceof Error ? err.message : String(err)}` };
    } finally {
      clearTimeout(timer);
    }
  }

  private loadFromDisk(): DealBrainStoreData {
    if (fs.existsSync(this.storePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.storePath, "utf8")) as DealBrainStoreData;
        if (!parsed.inventory || parsed.inventory.length === 0) {
          parsed.inventory = [...SAMPLE_INVENTORY];
        }
        if (!parsed.deals) parsed.deals = [];
        return parsed;
      } catch {
        // Fall back
      }
    }
    return {
      brokerName: "You",
      consentAcceptedAtIso: null,
      leadPulseWebhookUrl: "http://localhost:3001/api/webhook/leads",
      messages: [],
      threads: [],
      reminders: [],
      inventory: [...SAMPLE_INVENTORY],
      deals: [],
    };
  }

  public exportStoreData(): DealBrainStoreData {
    return this.data;
  }

  public replaceStoreData(incoming: DealBrainStoreData) {
    if (!incoming || typeof incoming !== "object") return;
    this.data = {
      brokerName: incoming.brokerName || "You",
      consentAcceptedAtIso: incoming.consentAcceptedAtIso ?? null,
      leadPulseWebhookUrl: incoming.leadPulseWebhookUrl || "http://localhost:3001/api/webhook/leads",
      whatsappVerifyToken: incoming.whatsappVerifyToken,
      messages: Array.isArray(incoming.messages) ? incoming.messages : [],
      threads: Array.isArray(incoming.threads) ? incoming.threads : [],
      reminders: Array.isArray(incoming.reminders) ? incoming.reminders : [],
      inventory: Array.isArray(incoming.inventory) && incoming.inventory.length > 0
        ? incoming.inventory
        : [...SAMPLE_INVENTORY],
      deals: Array.isArray(incoming.deals) ? incoming.deals : [],
      rolePlaySessions: Array.isArray(incoming.rolePlaySessions) ? incoming.rolePlaySessions : [],
      agentActionLog: Array.isArray(incoming.agentActionLog) ? incoming.agentActionLog : [],
      appPinHash: incoming.appPinHash ?? null,
      reportPhone: incoming.reportPhone ?? null,
      dailyReportsEnabled: incoming.dailyReportsEnabled ?? true,
      pinResetOtp: incoming.pinResetOtp ?? null,
      revivalLeads: Array.isArray(incoming.revivalLeads) ? incoming.revivalLeads : [],
    };
  }

  // ─── Sales Agent Layer (Team Assignment, Round-Robin & Scoreboard) ──────────

  public getTeamConfig(): { teamAgents: string[]; autoAssignRoundRobin: boolean; roundRobinCursor: number } {
    return {
      teamAgents: Array.isArray(this.data.teamAgents)
        ? this.data.teamAgents.map((a) => String(a).trim()).filter(Boolean)
        : [],
      autoAssignRoundRobin: Boolean(this.data.autoAssignRoundRobin),
      roundRobinCursor: Number(this.data.roundRobinCursor || 0),
    };
  }

  public updateTeamConfig(opts: { teamAgents?: string[]; autoAssignRoundRobin?: boolean }) {
    if (Array.isArray(opts.teamAgents)) {
      const seen = new Set<string>();
      const cleaned: string[] = [];
      for (const raw of opts.teamAgents) {
        const name = String(raw || "").trim().slice(0, 40);
        if (!name) continue;
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        cleaned.push(name);
      }
      this.data.teamAgents = cleaned.slice(0, 25);
    }
    if (typeof opts.autoAssignRoundRobin === "boolean") {
      this.data.autoAssignRoundRobin = opts.autoAssignRoundRobin;
    }
    this.saveToDisk();
    return {
      ...this.getTeamConfig(),
      agentBreakdown: this.getAgentBreakdown(),
    };
  }

  public assignThreadAgent(threadId: string, agentName?: string | null): BuyerThread {
    const thread = this.data.threads.find((t) => t.threadId === threadId);
    if (!thread) throw new Error(`Thread ${threadId} not found.`);
    const clean = (agentName ?? "").trim().slice(0, 40);
    thread.assignedAgent = clean || null;
    if (clean) {
      const cfg = this.getTeamConfig();
      if (!cfg.teamAgents.some((a) => a.toLowerCase() === clean.toLowerCase())) {
        this.data.teamAgents = [...cfg.teamAgents, clean].slice(0, 25);
      }
    }
    this.saveToDisk();
    return thread;
  }

  private pickNextRoundRobinAgent(): string | null {
    const cfg = this.getTeamConfig();
    if (!cfg.autoAssignRoundRobin || cfg.teamAgents.length === 0) return null;
    const idx = cfg.roundRobinCursor % cfg.teamAgents.length;
    const chosen = cfg.teamAgents[idx];
    this.data.roundRobinCursor = (idx + 1) % cfg.teamAgents.length;
    return chosen;
  }

  public getAgentBreakdown(): Array<{
    name: string;
    isUnassigned: boolean;
    total: number;
    hot: number;
    warm: number;
    cold: number;
    silent: number;
    pendingReminders: number;
  }> {
    const cfg = this.getTeamConfig();
    const map = new Map<
      string,
      {
        name: string;
        isUnassigned: boolean;
        total: number;
        hot: number;
        warm: number;
        cold: number;
        silent: number;
        pendingReminders: number;
      }
    >();

    for (const agent of cfg.teamAgents) {
      map.set(agent.toLowerCase(), {
        name: agent,
        isUnassigned: false,
        total: 0,
        hot: 0,
        warm: 0,
        cold: 0,
        silent: 0,
        pendingReminders: 0,
      });
    }

    const nowMs = Date.now();
    const threadToAgentKey = new Map<string, string>();
    for (const t of this.data.threads) {
      const rawAgent = t.assignedAgent?.trim();
      const key = rawAgent ? rawAgent.toLowerCase() : "__unassigned__";
      if (!map.has(key)) {
        map.set(key, {
          name: rawAgent || "Unassigned",
          isUnassigned: !rawAgent,
          total: 0,
          hot: 0,
          warm: 0,
          cold: 0,
          silent: 0,
          pendingReminders: 0,
        });
      }
      const bucket = map.get(key)!;
      bucket.total += 1;
      if (t.stage === "HOT") bucket.hot += 1;
      else if (t.stage === "WARM") bucket.warm += 1;
      else bucket.cold += 1;
      const daysSilent = (nowMs - new Date(t.lastMessageAtIso).getTime()) / 86_400_000;
      if (t.stage !== "COLD" && daysSilent >= 7) bucket.silent += 1;
      threadToAgentKey.set(t.threadId, key);
    }

    for (const r of this.data.reminders) {
      if (r.status === "DONE") continue;
      const key = (r.threadId && threadToAgentKey.get(r.threadId)) || "__unassigned__";
      const bucket = map.get(key);
      if (bucket) bucket.pendingReminders += 1;
    }

    return Array.from(map.values()).sort((a, b) => {
      if (a.isUnassigned !== b.isUnassigned) return a.isUnassigned ? 1 : -1;
      return b.hot - a.hot || b.total - a.total || a.name.localeCompare(b.name);
    });
  }

  private getTeamScoreboardText(compact = false): string[] {
    const cfg = this.getTeamConfig();
    const hasAssigned = this.data.threads.some((t) => Boolean(t.assignedAgent?.trim()));
    if (cfg.teamAgents.length === 0 && !hasAssigned) return [];
    const rows = this.getAgentBreakdown().filter((r) => r.total > 0 || !r.isUnassigned);
    if (rows.length === 0) return [];
    if (compact) {
      return [
        rows
          .slice(0, 4)
          .map((r) => `${r.name}: ${r.hot}H/${r.total}`)
          .join(", "),
      ];
    }
    return [
      "",
      "👥 *Team Scoreboard:*",
      ...rows.map((r) => {
        const parts = [`${r.hot} HOT`];
        if (r.silent > 0) parts.push(`${r.silent} Silent`);
        if (r.pendingReminders > 0) parts.push(`${r.pendingReminders} Rem`);
        if (r.total === 0) return `• ${r.name}: 0 buyers`;
        return `• ${r.name}: ${parts.join(" • ")} (${r.total} total)`;
      }),
    ];
  }

  public getReportConfig(): { reportPhone: string | null; dailyReportsEnabled: boolean } {
    return {
      reportPhone: this.data.reportPhone ?? process.env.BROKER_REPORT_PHONE?.trim() ?? null,
      dailyReportsEnabled: this.data.dailyReportsEnabled ?? true,
    };
  }

  public buildMorningWhatsAppReport(appUrl = "https://dealbrain-six.vercel.app"): string {
    const briefing = this.getDailyBriefing();
    const actions = this.getAgentActions();
    const pendingRems = this.data.reminders.filter((r) => r.status === "PENDING").length;
    const topHot = briefing.hotBuyers.slice(0, 3);
    const dateLabel = new Date().toLocaleDateString("en-IN", {
      weekday: "short",
      day: "2-digit",
      month: "short",
      timeZone: "Asia/Kolkata",
    });

    const lines: string[] = [
      `☀️ *DealBrain Morning Plan (${dateLabel})*`,
      "",
    ];

    if (topHot.length > 0) {
      lines.push(`🔥 *Aaj ke Top ${topHot.length} HOT Buyers:*`);
      topHot.forEach((b, i) => {
        lines.push(`${i + 1}. *${b.buyerName}* — ${b.callReason}`);
      });
    } else {
      lines.push(`✅ Aaj koi urgent HOT buyer pending nahi hai.`);
    }

    lines.push("");
    lines.push(`• Silence Alerts: *${briefing.silenceAlerts.length}*`);
    lines.push(`• Pending Reminders: *${pendingRems}*`);
    lines.push(`• Agent Tasks Ready: *${actions.pendingCount}*`);
    lines.push(...this.getTeamScoreboardText(false));
    lines.push("");
    lines.push(`Open: ${appUrl}`);
    return lines.join("\n");
  }

  public buildNightWhatsAppReport(appUrl = "https://dealbrain-six.vercel.app"): string {
    const nowIstDate = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    const todayMsgs = this.data.messages.filter((m) => {
      const d = new Date(m.sentAtIso).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
      return d === nowIstDate;
    });
    const briefing = this.getDailyBriefing();
    const pendingRems = this.data.reminders.filter((r) => r.status === "PENDING").length;
    const topTomorrow = briefing.hotBuyers[0] ?? briefing.warmBuyers[0] ?? null;
    const dateLabel = new Date().toLocaleDateString("en-IN", {
      weekday: "short",
      day: "2-digit",
      month: "short",
      timeZone: "Asia/Kolkata",
    });

    const lines: string[] = [
      `🌙 *DealBrain Night Summary (${dateLabel})*`,
      "",
      `• Aaj ke messages: *${todayMsgs.length}*`,
      `• Total active buyers: *${this.data.threads.length}*`,
      `• HOT buyers waiting: *${briefing.hotBuyers.length}*`,
      `• Pending reminders: *${pendingRems}*`,
    ];

    if (topTomorrow) {
      lines.push("");
      lines.push(`🎯 *Kal subah #1 call:* *${topTomorrow.buyerName}*`);
    }

    lines.push(...this.getTeamScoreboardText(false));
    lines.push("");
    lines.push(`Good night! — ${appUrl}`);
    return lines.join("\n");
  }

  public getMorningTemplateParams(appUrl = "https://dealbrain-six.vercel.app"): string[] {
    const briefing = this.getDailyBriefing();
    const actions = this.getAgentActions();
    const pendingRems = this.data.reminders.filter((r) => r.status === "PENDING").length;
    const topHot = briefing.hotBuyers.slice(0, 3);
    const dateLabel = new Date().toLocaleDateString("en-IN", {
      weekday: "short",
      day: "2-digit",
      month: "short",
      timeZone: "Asia/Kolkata",
    });
    const topSummary =
      topHot.length > 0
        ? topHot.map((b, i) => `${i + 1}. ${b.buyerName} (${b.callReason})`).join(" | ")
        : "No urgent HOT buyers pending";
    const teamCompact = this.getTeamScoreboardText(true)[0];
    const countsSummary = `Silence: ${briefing.silenceAlerts.length} | Reminders: ${pendingRems} | Tasks: ${actions.pendingCount}${teamCompact ? ` | Team: ${teamCompact}` : ""}`;
    return [dateLabel, topSummary, countsSummary, appUrl];
  }

  public getNightTemplateParams(appUrl = "https://dealbrain-six.vercel.app"): string[] {
    const nowIstDate = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    const todayMsgs = this.data.messages.filter((m) => {
      const d = new Date(m.sentAtIso).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
      return d === nowIstDate;
    });
    const briefing = this.getDailyBriefing();
    const pendingRems = this.data.reminders.filter((r) => r.status === "PENDING").length;
    const topTomorrow = briefing.hotBuyers[0] ?? briefing.warmBuyers[0] ?? null;
    const dateLabel = new Date().toLocaleDateString("en-IN", {
      weekday: "short",
      day: "2-digit",
      month: "short",
      timeZone: "Asia/Kolkata",
    });
    const teamCompact = this.getTeamScoreboardText(true)[0];
    const statsSummary = `Messages: ${todayMsgs.length} | Active: ${this.data.threads.length} | HOT: ${briefing.hotBuyers.length} | Reminders: ${pendingRems}${teamCompact ? ` | Team: ${teamCompact}` : ""}`;
    const nextCall = topTomorrow ? topTomorrow.buyerName : "None scheduled";
    return [dateLabel, statsSummary, nextCall, appUrl];
  }

  public getAppPinHash(): string | null {
    return this.data.appPinHash ?? null;
  }

  public setAppPinHash(hash: string | null) {
    this.data.appPinHash = hash;
    this.data.pinResetOtp = null;
    this.saveToDisk();
  }

  // ─── Dead-Lead Revival Campaign Helpers ────────────────────────────────────

  public getRevivalLeads() {
    return this.data.revivalLeads ?? [];
  }

  public setRevivalLeads(leads: import("./revival-engine.ts").RevivalLeadItem[]) {
    this.data.revivalLeads = leads;
    this.saveToDisk();
  }

  public markRevivalReplyByPhone(rawPhone: string) {
    const digits = String(rawPhone || "").replace(/\D/g, "").slice(-10);
    if (digits.length < 10 || !this.data.revivalLeads?.length) return;
    let changed = false;
    for (const l of this.data.revivalLeads) {
      if (l.phone.slice(-10) === digits && l.status !== "REPLIED") {
        l.status = "REPLIED";
        l.statusDetail = "Buyer ne WhatsApp reply diya!";
        l.repliedAtIso = new Date().toISOString();
        changed = true;
      }
    }
    if (changed) this.saveToDisk();
  }

  public getRevivalStats() {
    const list = this.data.revivalLeads ?? [];
    return {
      total: list.length,
      ready: list.filter((l) => l.status === "READY").length,
      sent: list.filter((l) => l.status === "SENT" || l.status === "REPLIED").length,
      replied: list.filter((l) => l.status === "REPLIED").length,
      failed: list.filter((l) => l.status === "FAILED").length,
    };
  }

  public getPinResetOtp() {
    return this.data.pinResetOtp ?? null;
  }

  public setPinResetOtp(otp: { otpHash: string; expiresAtIso: string; attempts: number } | null) {
    this.data.pinResetOtp = otp;
    this.saveToDisk();
  }

  public setPersistHook(fn: ((data: DealBrainStoreData) => void) | null) {
    this.persistHook = fn;
  }

  private saveToDisk() {
    try {
      const tmp = `${this.storePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), "utf8");
      fs.renameSync(tmp, this.storePath);
    } catch {
      // Serverless read-only fallback — cloud persistHook handles durability
    }
    if (this.persistHook) {
      this.persistHook(this.data);
    }
  }
}
