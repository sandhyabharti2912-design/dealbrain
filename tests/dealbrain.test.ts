import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { DealBrainEngine } from "../src/deal-brain-engine.ts";
import { parseMultipartFormData } from "../src/multipart.ts";
import { parseCallTranscript, parseEmailContent } from "../src/omnichannel-parser.ts";
import { scrubSensitivePii } from "../src/pii-scrubber.ts";
import { extractTxtFilesFromZip, parseWhatsAppTxt } from "../src/whatsapp-parser.ts";
import {
  sanitizeTemplateParam,
  sendWhatsAppSmartOtp,
  sendWhatsAppSmartReport,
} from "../src/whatsapp-sender.ts";

function buildSingleEntryZip(fileName: string, content: string): Buffer {
  const nameBuf = Buffer.from(fileName, "utf8");
  const rawBuf = Buffer.from(content, "utf8");
  const compressed = deflateRawSync(rawBuf);

  // Local file header (30 bytes + name)
  const localHeader = Buffer.alloc(30 + nameBuf.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(8, 8); // Deflate
  localHeader.writeUInt32LE(compressed.length, 18);
  localHeader.writeUInt32LE(rawBuf.length, 22);
  localHeader.writeUInt16LE(nameBuf.length, 26);
  nameBuf.copy(localHeader, 30);

  const cdOffset = localHeader.length + compressed.length;
  const cdHeader = Buffer.alloc(46 + nameBuf.length);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(8, 10);
  cdHeader.writeUInt32LE(compressed.length, 20);
  cdHeader.writeUInt32LE(rawBuf.length, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);
  cdHeader.writeUInt32LE(0, 42); // localHeaderOffset
  nameBuf.copy(cdHeader, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHeader.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([localHeader, compressed, cdHeader, eocd]);
}

test("1. PII scrubber masks Aadhaar, PAN, and Bank Account while keeping budget & phone intact", () => {
  const raw = "Mera Aadhaar 1234-5678-9012 aur PAN ABCDE1234F hai, budget 65 lakh, call 9811122334, ac 12345678901234.";
  const res = scrubSensitivePii(raw);
  assert.equal(res.redactedCount, 3);
  assert.ok(res.maskedText.includes("[AADHAAR_REDACTED]"));
  assert.ok(res.maskedText.includes("[PAN_REDACTED]"));
  assert.ok(res.maskedText.includes("[ACCOUNT_REDACTED]"));
  assert.ok(res.maskedText.includes("65 lakh"));
  assert.ok(res.maskedText.includes("9811122334"));
});

test("2. Parses Android, iOS, multi-line WhatsApp exports and ZIP archives", () => {
  const txt = [
    "14/11/25, 4:12 pm - Messages and calls are end-to-end encrypted.",
    "14/11/25, 4:15 pm - Sharma Ji: Namaste bhai",
    "65 lakh ka 2BHK chahiye Noida mein",
    "[15/11/25, 9:05:10 AM] You: Ji bilkul options bhejta hoon.",
  ].join("\n");

  const parsed = parseWhatsAppTxt(txt, "WhatsApp Chat with Sharma Ji.txt", "You");
  assert.equal(parsed.inferredBuyerName, "Sharma Ji");
  assert.equal(parsed.messages.length, 2);
  assert.ok(parsed.messages[0].maskedText.includes("65 lakh ka 2BHK"));

  const zipBuf = buildSingleEntryZip("WhatsApp Chat with Test.txt", txt);
  const extracted = extractTxtFilesFromZip(zipBuf);
  assert.equal(extracted.length, 1);
  assert.ok(extracted[0].content.includes("Sharma Ji"));
});

test("3. DealBrain answers all 3 Hinglish Magic Moment queries with verified quotes & Hidden Objections", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealbrain-test-"));
  try {
    const engine = new DealBrainEngine(tmpDir, {});
    const ing = await engine.loadSampleChats(true);
    assert.ok(ing.totalThreads >= 6);
    assert.ok(ing.callMessages > 0 && ing.emailMessages > 0);

    // Magic Moment A: Sharma ji last time
    const q1 = await engine.answerHinglishQuestion("Sharma ji ne last time kya bola tha?");
    assert.ok(q1.answerHinglish.includes("Sharma Ji"));
    assert.ok(q1.citations.length > 0);

    // Magic Moment B: 3 months, 60-70 lakh 2BHK (excludes 125-day old Anil Bansal!)
    const q2 = await engine.answerHinglishQuestion("Pichhle 3 mahine mein kis ne 60-70 lakh ka 2BHK maanga tha?");
    const buyerNames = q2.matchedBuyers.map((b) => b.buyerName);
    assert.ok(buyerNames.includes("Neha Kapoor"));
    assert.ok(buyerNames.includes("Vikram Malhotra"));
    assert.ok(!buyerNames.includes("Anil Bansal"), "4-month old lead must be excluded from last 3 months query");

    // Magic Moment C: Hidden Objection (Rahul Verma price excuse vs 4x school mentions across WA + Email)
    const state = engine.getStateSummary();
    const rahul = state.threads.find((t) => t.buyerName === "Rahul Verma");
    assert.ok(rahul);
    assert.ok(rahul.channels.includes("WHATSAPP") && rahul.channels.includes("EMAIL"));
    assert.ok(rahul.signals.hiddenObjections.some((o) => o.realBlocker.includes("school") && o.mentionCount >= 3));

    // Magic Moment D: Aaj kis ko call karun?
    const q3 = await engine.answerHinglishQuestion("Aaj kis ko call karun jo deal close kar sakta hai?");
    assert.equal(q3.matchedBuyers.length, 5);
    assert.ok(q3.citations.length > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("4. Post-Visit Voice Copilot generates 1-line confirmation, 2 budget properties & saves reminder", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealbrain-voice-"));
  try {
    const engine = new DealBrainEngine(tmpDir, {});
    await engine.loadSampleChats(true);

    const draft = engine.parseVoiceVisitNote(
      "Gupta ji ko 3BHK dikhaya, unko kitchen pasand aaya par 90 lakh zyada laga, parso phir baat karni hai.",
    );
    assert.equal(draft.buyerName, "Gupta Ji");
    assert.equal(draft.bhk, 3);
    assert.equal(draft.quotedPriceLakhs, 90);
    assert.ok(draft.oneLineConfirmation.includes("Gupta Ji"));
    assert.equal(draft.suggestedProperties.length, 2);
    assert.ok(draft.suggestedProperties.every((p) => p.bhk === 3 && p.priceLakhs < 90));

    const saved = engine.confirmVoiceVisit(draft);
    assert.equal(saved.reminder.buyerName, "Gupta Ji");
    assert.ok(saved.reminder.dueDateLabel.includes("Parso"));

    const syncRes = await engine.syncThreadToLeadPulse(saved.thread.threadId);
    assert.equal(syncRes.synced, true);
    assert.equal(syncRes.payload.source.startsWith("DEAL_BRAIN_"), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("5. Parses Call Recordings & EML Emails and merges omnichannel queries", async () => {
  const email = parseEmailContent(
    [
      "From: Priya Singh <priya.singh@example.com>",
      "Subject: Sector 150 3BHK Brochure",
      "Content-Type: text/html; charset=utf-8",
      "",
      "<p>Hi, <b>1.1 Cr</b> tak 3BHK dekhna hai, PAN ABCDE1234F ready hai.</p>",
    ].join("\n"),
  );
  assert.equal(email.buyerName, "Priya Singh");
  assert.equal(email.buyerEmail, "priya.singh@example.com");
  assert.ok(email.maskedText.includes("[PAN_REDACTED]"));
  assert.ok(!email.maskedText.includes("<p>"));

  const turns = parseCallTranscript(
    "[00:10] Broker: Namaste\n[00:22] Priya Singh: Saturday visit confirm hai.",
    "Priya Singh",
    "You",
  );
  assert.equal(turns.length, 2);
  assert.equal(turns[0].isBroker, true);
  assert.equal(turns[1].isBroker, false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealbrain-omni-"));
  try {
    const engine = new DealBrainEngine(tmpDir, {});
    await engine.loadSampleChats(true);

    // Query specifically across Call Recordings
    const callAns = await engine.answerHinglishQuestion("Call recording mein Sharma ji ne kya bola?");
    assert.ok(callAns.citations.some((c) => c.channel === "CALL" && c.quote.includes("5 lakh")));

    // Query specifically across Emails
    const emailAns = await engine.answerHinglishQuestion("Email par kis ne school ke baare mein likha?");
    assert.ok(emailAns.matchedBuyers.some((b) => b.buyerName === "Rahul Verma"));
    assert.ok(emailAns.citations.some((c) => c.channel === "EMAIL"));

    // Cross-channel 60-70L 2BHK includes Meera Iyer (Call + Email only!)
    const budgetAns = await engine.answerHinglishQuestion("Pichhle 3 mahine mein kis ne 60-70 lakh ka 2BHK maanga tha?");
    assert.ok(budgetAns.matchedBuyers.some((b) => b.buyerName === "Meera Iyer"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("6. Video Walkthrough Report generates Hinglish listing, rough defect advisory, and matches existing buyers", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealbrain-video-"));
  try {
    const engine = new DealBrainEngine(tmpDir, {});
    await engine.loadSampleChats(true);

    const report = await engine.analyzeVideoWalkthrough({
      propertyTitle: "Apex Golf Avenue 3BHK",
      locality: "Sector 75, Noida",
      bhk: 3,
      askingPriceLakhs: 84,
      frames: [
        { index: 0, timestampLabel: "00:10", jpegBase64: "ZmFrZQ==" },
        { index: 1, timestampLabel: "00:25", jpegBase64: "ZmFrZTI=" },
      ],
    });

    assert.equal(report.bhk, 3);
    assert.ok(report.whatsappListing.includes("Apex Golf Avenue 3BHK"));
    assert.ok(report.defects.some((d) => d.roughRepairRangeInr.includes("andaza")));
    assert.ok(report.visualDisclaimer.includes("sirf rough andaza"));
    assert.ok(report.matchedBuyers.some((b) => b.buyerName === "Gupta Ji"));

    const added = engine.addPropertyToInventory({
      title: report.propertyTitle,
      locality: report.locality,
      bhk: report.bhk,
      priceLakhs: report.askingPriceLakhs,
      highlights: "Bright 3BHK",
    });
    assert.ok(added.id.startsWith("prop_"));
    assert.ok(engine.getStateSummary().inventory.some((p) => p.id === added.id));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("7. Parses PWA multipart share uploads & Meta WhatsApp Cloud API live webhook", () => {
  const boundary = "----DealBrainBoundary123";
  const bodyStr = [
    `--${boundary}`,
    `Content-Disposition: form-data; name="chats"; filename="WhatsApp Chat with Kunal.txt"`,
    `Content-Type: text/plain`,
    ``,
    `14/11/25, 4:15 pm - Kunal: 2BHK chahiye 66 lakh mein Sector 76 Noida.`,
    `--${boundary}--`,
    ``,
  ].join("\r\n");

  const mp = parseMultipartFormData(Buffer.from(bodyStr, "utf8"), `multipart/form-data; boundary=${boundary}`);
  assert.equal(mp.files.length, 1);
  assert.equal(mp.files[0].fileName, "WhatsApp Chat with Kunal.txt");
  assert.ok(mp.files[0].data.toString("utf8").includes("66 lakh"));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealbrain-wa-hook-"));
  try {
    const engine = new DealBrainEngine(tmpDir, {});
    const hookRes = engine.ingestMetaWhatsAppWebhook({
      entry: [
        {
          changes: [
            {
              value: {
                contacts: [{ wa_id: "919811199887", profile: { name: "Sandeep Arora" } }],
                messages: [
                  {
                    id: "wamid.1",
                    from: "919811199887",
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    type: "text",
                    text: { body: "Sector 76 mein 2BHK 67 lakh tak dekhna hai, PAN ABCDE1234F." },
                  },
                ],
              },
            },
          ],
        },
      ],
    });

    assert.equal(hookRes.importedMessages, 1);
    assert.equal(hookRes.totalRedacted, 1);
    assert.equal(hookRes.threads[0].buyerName, "Sandeep Arora");
    assert.equal(hookRes.threads[0].bhk, 2);
    assert.equal(hookRes.threads[0].phone, "+919811199887");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("8. Supports reminder done toggle, inventory deletion, and pilot data reset", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealbrain-pilot-"));
  try {
    const engine = new DealBrainEngine(tmpDir, {});
    const draft = engine.parseVoiceVisitNote("Gupta ji ko 3BHK dikhaya, parso baat karni hai.");
    const saved = engine.confirmVoiceVisit(draft);
    assert.equal(saved.reminder.status, "PENDING");

    const toggled = engine.toggleReminderStatus(saved.reminder.id);
    assert.equal(toggled.status, "DONE");

    const prop = engine.addPropertyToInventory({
      title: "Test Flat",
      locality: "Sector 75, Noida",
      bhk: 3,
      priceLakhs: 80,
      highlights: "Corner",
    });
    assert.equal(engine.deleteInventoryItem(prop.id), true);

    engine.clearAllCustomerData();
    const afterClear = engine.getStateSummary();
    assert.equal(afterClear.totalMessages, 0);
    assert.equal(afterClear.totalThreads, 0);
    assert.equal(afterClear.totalReminders, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("9. Generates 30-second personalized Hinglish buyer script grounded in chat memory & matched property", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealbrain-pitch-"));
  try {
    const engine = new DealBrainEngine(tmpDir, {});
    await engine.loadSampleChats(true);
    const state = engine.getStateSummary();

    const rahul = state.threads.find((t) => t.buyerName === "Rahul Verma");
    assert.ok(rahul);

    const pitch = await engine.generatePersonalizedBuyerScript(rahul.threadId, undefined, "kal shaam 5 baje");
    assert.equal(pitch.buyerName, "Rahul Verma");
    assert.ok(pitch.matchedMemoryHooks.some((h) => h.includes("school")));
    assert.ok(pitch.evidenceQuotes.length > 0);
    assert.ok(pitch.script30SecHinglish.includes("Rahul Verma"));
    assert.ok(pitch.script30SecHinglish.includes("kal shaam 5 baje"));
    assert.ok(pitch.consentReminder.includes("No AI voice cloning"));

    const neha = state.threads.find((t) => t.buyerName === "Neha Kapoor");
    assert.ok(neha);
    const nehaPitch = await engine.generatePersonalizedBuyerScript(neha.threadId);
    assert.ok(nehaPitch.matchedMemoryHooks.some((h) => h.includes("metro")));
    assert.equal(nehaPitch.propertyPriceLakhs, 66);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("10. Tough Buyer Practice Partner scores ignored objections vs strong value-reframing pitch", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealbrain-rp-"));
  try {
    const engine = new DealBrainEngine(tmpDir, {});
    await engine.loadSampleChats(true);
    const state = engine.getStateSummary();
    const rahul = state.threads.find((t) => t.buyerName === "Rahul Verma");

    // Weak rep: ignores objection + panic discounts
    const weakSess = engine.startRolePlay({ repName: "New Rep", personaId: "PRICE_SQUEEZER" });
    await engine.submitRolePlayTurn(weakSess.sessionId, "Chalo bhai 80 mein sasta kar deta hoon aaj hi le lo.");
    const weakRes = engine.finishRolePlay(weakSess.sessionId);
    assert.equal(weakRes.evaluation.verdictBadge, "PRICE_LEAKER");
    assert.ok(weakRes.evaluation.panicDiscountCount >= 1);

    // Strong rep: addresses facing/OC value, asks discovery question, closes for visit
    const strongSess = engine.startRolePlay({
      repName: "Top Closer",
      personaId: "PRICE_SQUEEZER",
      threadId: rahul?.threadId,
    });
    assert.ok(strongSess.turns[0].text.includes("school"));
    await engine.submitRolePlayTurn(
      strongSess.sessionId,
      "Sir aapka point samajhta hoon, par hamari unit park-facing aur paid-up OC ke saath hai. Aapko kaunsa floor prefer hai?",
    );
    await engine.submitRolePlayTurn(
      strongSess.sessionId,
      "Saturday 5 PM site visit par dono units ka carpet area aur quality compare karte hain.",
    );
    const strongRes = engine.finishRolePlay(strongSess.sessionId);
    assert.equal(strongRes.evaluation.verdictBadge, "DEAL_CLOSER");
    assert.equal(strongRes.evaluation.ignoredObjectionCount, 0);
    assert.ok(strongRes.evaluation.overallScore >= 80);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("11. Virtual Staging generates Indian Modern/Traditional/Budget plans with mandatory AI watermark", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealbrain-stg-"));
  try {
    const engine = new DealBrainEngine(tmpDir, {});
    const resTrad = await engine.stageEmptyRoom({
      roomType: "Living Room",
      style: "INDIAN_TRADITIONAL",
      propertyTitle: "Sector 75 3BHK",
    });
    assert.equal(resTrad.style, "INDIAN_TRADITIONAL");
    assert.ok(resTrad.mandatoryWatermarkText.includes("AI-GENERATED VISUALIZATION"));
    assert.ok(resTrad.furnitureItems.some((i) => i.includes("Sheesham")));
    assert.ok(resTrad.whatsappCaptionHinglish.includes("AI-Generated Visualization"));

    const resBudget = await engine.stageEmptyRoom({
      roomType: "Bedroom",
      style: "BUDGET_SMART",
      propertyTitle: "Sector 76 2BHK",
    });
    assert.ok(resBudget.estimatedDecorRangeInr.includes("95,000"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("12. WhatsApp approved template helper sends OTP & reports with sanitization and fallback", async () => {
  assert.equal(sanitizeTemplateParam("Hello\n\tWorld   Test"), "Hello World Test");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealbrain-tpl-"));
  const engine = new DealBrainEngine(tmpDir, {});
  const morningParams = engine.getMorningTemplateParams("https://example.app");
  const nightParams = engine.getNightTemplateParams("https://example.app");
  assert.equal(morningParams.length, 4);
  assert.equal(nightParams.length, 4);
  assert.ok(morningParams.every((p) => !/[\r\n\t]/.test(p)));
  assert.ok(nightParams.every((p) => !/[\r\n\t]/.test(p)));

  const envKeys = [
    "WHATSAPP_ACCESS_TOKEN",
    "WHATSAPP_PHONE_NUMBER_ID",
    "WHATSAPP_API_URL",
    "WHATSAPP_TEMPLATE_LANG",
    "WHATSAPP_OTP_TEMPLATE_NAME",
    "WHATSAPP_OTP_TEMPLATE_HAS_BUTTON",
    "WHATSAPP_MORNING_TEMPLATE_NAME",
    "WHATSAPP_NIGHT_TEMPLATE_NAME",
  ] as const;
  const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const origFetch = globalThis.fetch;
  const calls: Array<{ payload: Record<string, unknown> }> = [];

  try {
    process.env.WHATSAPP_ACCESS_TOKEN = "test-token";
    process.env.WHATSAPP_PHONE_NUMBER_ID = "123456";
    process.env.WHATSAPP_API_URL = "https://mock.whatapi.test/api/meta";
    process.env.WHATSAPP_TEMPLATE_LANG = "en";
    process.env.WHATSAPP_OTP_TEMPLATE_NAME = "dealbrain_otp";
    process.env.WHATSAPP_OTP_TEMPLATE_HAS_BUTTON = "true";
    process.env.WHATSAPP_MORNING_TEMPLATE_NAME = "dealbrain_morning_plan";
    process.env.WHATSAPP_NIGHT_TEMPLATE_NAME = "dealbrain_night_summary";

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      calls.push({ payload });
      return new Response(JSON.stringify({ messages: [{ id: "wamid.tpl1" }] }), { status: 200 });
    }) as typeof fetch;

    const otpRes = await sendWhatsAppSmartOtp({
      to: "9876543210",
      otp: "654321",
      fallbackText: "Fallback OTP 654321",
    });
    assert.equal(otpRes.sent, true);
    assert.equal(otpRes.deliveryMode, "TEMPLATE");
    assert.equal(otpRes.templateUsed, "dealbrain_otp");
    assert.equal(calls[0].payload.type, "template");
    const otpTpl = calls[0].payload.template as {
      name: string;
      components: Array<{ type: string }>;
    };
    assert.equal(otpTpl.name, "dealbrain_otp");
    assert.equal(otpTpl.components.length, 2);
    assert.equal(otpTpl.components[1].type, "button");

    // Simulate template failure (e.g. pending approval) -> automatic fallback to free-form text
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      calls.push({ payload });
      if (payload.type === "template") {
        return new Response(JSON.stringify({ error: { message: "Template not approved" } }), { status: 400 });
      }
      return new Response(JSON.stringify({ messages: [{ id: "wamid.txt1" }] }), { status: 200 });
    }) as typeof fetch;

    const repRes = await sendWhatsAppSmartReport({
      to: "9876543210",
      kind: "morning",
      bodyParams: morningParams,
      fallbackText: "Morning fallback text",
    });
    assert.equal(repRes.sent, true);
    assert.equal(repRes.deliveryMode, "TEXT_FALLBACK");
    assert.equal(repRes.templateUsed, null);
    assert.equal(calls[1].payload.type, "template");
    assert.equal(calls[2].payload.type, "text");
  } finally {
    globalThis.fetch = origFetch;
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("13. Sales Agent Layer assigns live WhatsApp leads via Round-Robin, keeps sticky owners, and builds team scoreboard", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealbrain-team-"));
  try {
    const engine = new DealBrainEngine(tmpDir, {});
    const cfg = engine.updateTeamConfig({
      teamAgents: ["Rahul", "Priya", "Amit", "rahul"],
      autoAssignRoundRobin: true,
    });
    assert.deepEqual(cfg.teamAgents, ["Rahul", "Priya", "Amit"]);

    const sendLead = (waId: string, name: string, body: string, id: string) =>
      engine.ingestMetaWhatsAppWebhook({
        entry: [
          {
            changes: [
              {
                value: {
                  contacts: [{ wa_id: waId, profile: { name } }],
                  messages: [
                    {
                      id,
                      from: waId,
                      timestamp: String(Math.floor(Date.now() / 1000)),
                      type: "text",
                      text: { body },
                    },
                  ],
                },
              },
            ],
          },
        ],
      });

    sendLead("919800000001", "Buyer One", "3BHK chahiye 1 Cr", "m1");
    sendLead("919800000002", "Buyer Two", "2BHK chahiye 70 lakh", "m2");
    sendLead("919800000003", "Buyer Three", "Villa chahiye 2 Cr", "m3");
    sendLead("919800000004", "Buyer Four", "Plot chahiye 50 lakh", "m4");

    const byName = (n: string) => engine.getStateSummary().threads.find((t) => t.buyerName === n)!;
    assert.equal(byName("Buyer One").assignedAgent, "Rahul");
    assert.equal(byName("Buyer Two").assignedAgent, "Priya");
    assert.equal(byName("Buyer Three").assignedAgent, "Amit");
    assert.equal(byName("Buyer Four").assignedAgent, "Rahul");

    // Repeat message from Buyer One must keep sticky owner Rahul
    sendLead("919800000001", "Buyer One", "Visit kal shaam 5 baje final", "m5");
    assert.equal(byName("Buyer One").assignedAgent, "Rahul");

    // Manual reassignment
    engine.assignThreadAgent(byName("Buyer Two").threadId, "Amit");
    assert.equal(byName("Buyer Two").assignedAgent, "Amit");

    const breakdown = engine.getAgentBreakdown();
    const rowOf = (n: string) => breakdown.find((r) => r.name === n)!;
    assert.equal(rowOf("Rahul").total, 2);
    assert.equal(rowOf("Amit").total, 2);
    assert.equal(rowOf("Priya").total, 0);

    const morning = engine.buildMorningWhatsAppReport();
    const night = engine.buildNightWhatsAppReport();
    assert.ok(morning.includes("Team Scoreboard:"));
    assert.ok(morning.includes("Rahul:"));
    assert.ok(night.includes("Team Scoreboard:"));
    assert.ok(night.includes("Amit:"));

    const mParams = engine.getMorningTemplateParams();
    const nParams = engine.getNightTemplateParams();
    assert.equal(mParams.length, 4);
    assert.equal(nParams.length, 4);
    assert.ok(mParams[2].includes("Team:"));
    assert.ok(nParams[1].includes("Team:"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("14. DealBrain syncs qualified buyers to central Zentrix CRM Master Register via /api/enquiries", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealbrain-crm-"));
  const origFetch = globalThis.fetch;
  const captured: Array<{ url: string; body: Record<string, unknown> }> = [];
  const prevUrl = process.env.CRM_API_URL;
  const prevSlug = process.env.CRM_TENANT_SLUG;
  try {
    process.env.CRM_API_URL = "https://mock-crm.test";
    process.env.CRM_TENANT_SLUG = "zentrix";
    const engine = new DealBrainEngine(tmpDir, {});
    engine.ingestMetaWhatsAppWebhook({
      entry: [
        {
          changes: [
            {
              value: {
                contacts: [{ wa_id: "919877766655", profile: { name: "Karan Mehta" } }],
                messages: [
                  {
                    id: "wamid.crm1",
                    from: "919877766655",
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    type: "text",
                    text: { body: "Sector 75 Noida 3BHK budget 1.2 Cr" },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const thread = engine.getStateSummary().threads[0];
    engine.assignThreadAgent(thread.threadId, "Rahul");

    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      captured.push({
        url: String(url),
        body: JSON.parse(String(init?.body || "{}")) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({ id: "enq_1", ref_no: "ENQ-9991234" }), { status: 201 });
    }) as typeof fetch;

    const res = await engine.syncThreadToCrm(thread.threadId);
    assert.equal(res.synced, true);
    assert.equal(res.crmRefNo, "ENQ-9991234");
    assert.equal(captured[0].url, "https://mock-crm.test/api/enquiries");
    assert.equal(captured[0].body.name, "Karan Mehta");
    assert.equal(captured[0].body.tenant_slug, "zentrix");
    assert.ok(String(captured[0].body.message).includes("Agent: Rahul"));
    assert.equal(engine.getStateSummary().threads[0].crmEnquiryRef, "ENQ-9991234");
  } finally {
    globalThis.fetch = origFetch;
    if (prevUrl === undefined) delete process.env.CRM_API_URL;
    else process.env.CRM_API_URL = prevUrl;
    if (prevSlug === undefined) delete process.env.CRM_TENANT_SLUG;
    else process.env.CRM_TENANT_SLUG = prevSlug;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("15. GROQ_API_KEY activates GROQ mode in getActiveAiMode and synthesizes grounded ask answers", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealbrain-groq-"));
  const origFetch = globalThis.fetch;
  try {
    const engine = new DealBrainEngine(tmpDir, { groqApiKey: "gsk_mock_test_key" });
    assert.equal(engine.getActiveAiMode(), "GROQ");

    engine.ingestMetaWhatsAppWebhook({
      entry: [
        {
          changes: [
            {
              value: {
                contacts: [{ wa_id: "919811100022", profile: { name: "Neha Kapoor" } }],
                messages: [
                  {
                    id: "wamid.g1",
                    from: "919811100022",
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    type: "text",
                    text: { body: "Noida Sector 150 mein 3BHK chahiye, budget 1.4 Cr" },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const thread = engine.getStateSummary().threads[0];
    const msgId = engine.getThreadMessages(thread.threadId)[0].id;

    globalThis.fetch = (async (url: unknown) => {
      assert.ok(String(url).includes("api.groq.com/openai/v1/chat/completions"));
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  answer: "Neha Kapoor ne Noida Sector 150 mein 1.4 Cr tak ka 3BHK maanga hai.",
                  citedIds: [msgId],
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const ans = await engine.answerHinglishQuestion("Neha Kapoor ne kya maanga tha?");
    assert.equal(ans.engineUsed, "GROQ");
    assert.ok(ans.answerHinglish.includes("1.4 Cr"));
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("16. Unified Ecosystem Bridge connects LeadPulse -> DealBrain -> BuilderPulse -> booking confirmation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealbrain-eco-"));
  const origFetch = globalThis.fetch;
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  try {
    const engine = new DealBrainEngine(tmpDir, {});
    engine.updateTeamConfig({ teamAgents: ["Rahul", "Priya"], autoAssignRoundRobin: true });
    engine.updateEcosystemConfig({
      leadPulseWebhookUrl: "https://mock-lp.test/api/ecosystem/bridge",
      builderPulseUrl: "https://mock-bp.test",
      crmApiUrl: "https://mock-crm.test",
      crmTenantSlug: "zentrix",
    });

    // Inbound LeadPulse -> DealBrain (with PII scrubbing & Round-Robin assignment)
    const inbound = engine.ingestEcosystemLead({
      source: "LEADPULSE",
      leadName: "Vikram Malhotra",
      phone: "+919822211100",
      channel: "CALL",
      message: "3BHK Noida Sector 150 budget 1.3 Cr, PAN ABCDE1234F",
    });
    assert.equal(inbound.ok, true);
    assert.equal(inbound.isNewThread, true);
    assert.equal(inbound.thread.assignedAgent, "Rahul");
    assert.equal(inbound.thread.ecosystemSource, "LEADPULSE");
    assert.ok(inbound.totalRedacted >= 1);

    // Outbound DealBrain -> LeadPulse & BuilderPulse
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      const body = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      calls.push({ url: u, body });
      if (u.includes("mock-bp.test")) {
        return new Response(JSON.stringify({ leadId: "bp_lead_42" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const lpRes = await engine.syncThreadToLeadPulse(inbound.thread.threadId);
    assert.equal(lpRes.remoteDelivered, true);
    assert.equal(calls[0].url, "https://mock-lp.test/api/ecosystem/bridge");

    const bpRes = await engine.pushToBuilderPulse(inbound.thread.threadId, { propertyTitle: "Apex Golf 3BHK" });
    assert.equal(bpRes.ok, true);
    assert.equal(bpRes.leadId, "bp_lead_42");
    assert.equal(calls[1].url, "https://mock-bp.test/api/ecosystem/broker-lead");

    // Auto-log booking confirmation
    engine.logDeal({
      buyerName: "Vikram Malhotra",
      threadId: inbound.thread.threadId,
      propertyTitle: "Apex Golf 3BHK",
      locality: "Sector 150",
      salePriceLakhs: 130,
      agreedCommissionPct: 2,
      builderOfferedCommissionPct: 2,
      status: "REGISTERED",
    });

    const status = engine.getEcosystemStatus();
    assert.equal(status.counts.inboundFromEcosystem, 1);
    assert.equal(status.counts.syncedToLeadPulse, 1);
    assert.equal(status.counts.pushedToBuilderPulse, 1);
    assert.equal(status.counts.dealsLogged, 1);
  } finally {
    globalThis.fetch = origFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("17. deleteThread removes spam buyers along with their messages & reminders without touching valid buyers", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dealbrain-del-"));
  try {
    const engine = new DealBrainEngine(tmpDir, {});
    const spam = engine.ingestEcosystemLead({
      source: "WHATSAPP",
      leadName: "Free Recharge Spam",
      phone: "+918448646057",
      message: "Pradhan Mantri free recharge link click karein",
    });
    const real = engine.ingestEcosystemLead({
      source: "WHATSAPP",
      leadName: "Real Buyer",
      phone: "+919876543210",
      message: "3BHK Noida Sector 75 budget 1.2 Cr",
    });
    engine.createAutoReminder({
      threadId: spam.thread.threadId,
      triggerType: "MANUAL",
      dueDateLabel: "Tomorrow",
      customNote: "spam reminder",
    });
    const beforeMsgs = engine.getStateSummary().totalMessages;
    const res = engine.deleteThread(spam.thread.threadId);
    assert.equal(res.deleted, true);
    assert.equal(res.removedMessages, 1);
    assert.equal(res.removedReminders, 1);
    assert.equal(engine.getStateSummary().totalThreads, 1);
    assert.equal(engine.getStateSummary().totalMessages, beforeMsgs - 1);
    assert.equal(engine.getStateSummary().threads[0].threadId, real.thread.threadId);
    assert.equal(engine.deleteThread("thr_missing").deleted, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
