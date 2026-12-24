export type InteractionChannel = "WHATSAPP" | "CALL" | "EMAIL";

export interface WhatsAppMessage {
  id: string;
  threadId: string;
  channel: InteractionChannel;
  sender: string;
  isBroker: boolean;
  sentAtIso: string;
  displayTime: string;
  rawText: string;
  maskedText: string;
  subject?: string;
  audioFileName?: string;
  isVoiceNotePlaceholder: boolean;
  piiRedactedCount: number;
}

export interface HiddenObjection {
  surfaceExcuse: string;
  realBlocker: string;
  mentionCount: number;
  summaryLine: string;
  evidenceMessageIds: string[];
}

export interface BuyerSignalSummary {
  urgencyLevel: "HIGH" | "MEDIUM" | "LOW";
  urgencyEvidence: string[];
  urgencyMessageIds: string[];
  hiddenObjections: HiddenObjection[];
  unfinishedPromise: string | null;
  unfinishedPromiseMessageId: string | null;
  recommendedNextMessage: string;
}

export interface BuyerThread {
  threadId: string;
  buyerName: string;
  phone: string | null;
  email: string | null;
  channels: InteractionChannel[];
  bhk: number | null;
  budgetMinLakhs: number | null;
  budgetMaxLakhs: number | null;
  localities: string[];
  stage: "HOT" | "WARM" | "COLD";
  lastMessageAtIso: string;
  lastBuyerMessage: string;
  lastBrokerMessage: string;
  messageCount: number;
  callPriorityScore: number;
  callReason: string;
  signals: BuyerSignalSummary;
  syncedToLeadPulseAt: string | null;
  syncedToCrmAt?: string | null;
  crmEnquiryRef?: string | null;
  pushedToBuilderPulseAt?: string | null;
  builderPulseLeadId?: string | null;
  ecosystemSource?: string | null;
  assignedAgent?: string | null;
}

export interface CitationQuote {
  messageId: string;
  threadId: string;
  channel: InteractionChannel;
  buyerName: string;
  sender: string;
  displayTime: string;
  subject?: string;
  quote: string;
}

export interface DealBrainAnswer {
  question: string;
  answerHinglish: string;
  engineUsed: "GROQ" | "GEMINI" | "OPENAI" | "LOCAL_HYBRID";
  latencyMs: number;
  citations: CitationQuote[];
  matchedBuyers: Array<{
    threadId: string;
    buyerName: string;
    channels: InteractionChannel[];
    bhk: number | null;
    budgetLabel: string;
    localities: string[];
    lastMessageAtIso: string;
  }>;
  disclaimer: string;
}

export interface PropertyInventoryItem {
  id: string;
  title: string;
  locality: string;
  bhk: number;
  priceLakhs: number;
  highlights: string;
}

export interface RoomAssessment {
  roomName: string;
  lighting: string;
  estimatedSize: string;
  condition: string;
}

export interface PropertyDefectObservation {
  area: string;
  observation: string;
  roughRepairRangeInr: string;
  advisoryNote: string;
}

export interface VideoFrameInput {
  index: number;
  timestampLabel: string;
  jpegBase64: string;
}

export interface VideoPropertyReport {
  reportId: string;
  propertyTitle: string;
  locality: string;
  bhk: number;
  askingPriceLakhs: number;
  whatsappListing: string;
  portal99AcresListing: string;
  rooms: RoomAssessment[];
  defects: PropertyDefectObservation[];
  bestFrameIndices: number[];
  engineUsed: "GEMINI_VISION" | "OPENAI_VISION" | "DEMO_SIMULATED";
  visualDisclaimer: string;
  matchedBuyers: Array<{
    threadId: string;
    buyerName: string;
    budgetLabel: string;
    matchReason: string;
  }>;
}

export interface ReminderItem {
  id: string;
  buyerName: string;
  threadId: string | null;
  dueDateLabel: string;
  note: string;
  followUpDraft: string;
  createdAtIso: string;
  status: "PENDING" | "DONE";
}

export interface VoiceVisitDraft {
  transcript: string;
  oneLineConfirmation: string;
  buyerName: string;
  bhk: number | null;
  quotedPriceLakhs: number | null;
  feedbackSummary: string;
  reminderDueLabel: string;
  followUpWhatsAppDraft: string;
  suggestedProperties: PropertyInventoryItem[];
}

export type AgentActionType =
  | "CLOSING_PUSH"
  | "SILENCE_RESCUE"
  | "OBJECTION_MATCH"
  | "AUTO_REMINDER";

export interface AgentActionItem {
  id: string;
  type: AgentActionType;
  threadId: string;
  buyerName: string;
  phone: string | null;
  priority: number;
  headline: string;
  reason: string;
  draftMessage: string;
  matchedPropertyTitle?: string;
  silenceDays?: number;
}

export interface AgentActionLogEntry {
  id: string;
  action: "APPROVED" | "DISMISSED";
  atIso: string;
  dateKey: string;
}

export interface DealBrainStoreData {
  brokerName: string;
  consentAcceptedAtIso: string | null;
  leadPulseWebhookUrl: string;
  builderPulseUrl?: string;
  crmApiUrl?: string;
  crmTenantSlug?: string;
  whatsappVerifyToken?: string;
  messages: WhatsAppMessage[];
  threads: BuyerThread[];
  reminders: ReminderItem[];
  inventory: PropertyInventoryItem[];
  deals: DealRecord[];
  rolePlaySessions?: RolePlaySession[];
  agentActionLog?: AgentActionLogEntry[];
  appPinHash?: string | null;
  reportPhone?: string | null;
  dailyReportsEnabled?: boolean;
  teamAgents?: string[];
  autoAssignRoundRobin?: boolean;
  roundRobinCursor?: number;
  pinResetOtp?: {
    otpHash: string;
    expiresAtIso: string;
    attempts: number;
  } | null;
  revivalLeads?: import("./revival-engine.ts").RevivalLeadItem[];
}

export type ToughPersonaId = "PRICE_SQUEEZER" | "SCHOOL_COMMUTE_SKEPTIC" | "BUILDER_TRUST_SKEPTIC";

export interface RolePlayTurn {
  role: "BUYER" | "BROKER";
  text: string;
  atIso: string;
}

export interface RolePlayEvaluation {
  overallScore: number;
  objectionHandlingScore: number;
  valueReframingScore: number;
  discoveryScore: number;
  closingScore: number;
  ignoredObjectionCount: number;
  panicDiscountCount: number;
  strengths: string[];
  mistakes: string[];
  suggestedBetterResponse: string;
  verdictBadge: "DEAL_CLOSER" | "NEEDS_COACHING" | "PRICE_LEAKER";
}

export interface RolePlaySession {
  sessionId: string;
  repName: string;
  personaId: ToughPersonaId;
  personaTitle: string;
  propertyTitle: string;
  askingPriceLakhs: number;
  linkedThreadId: string | null;
  status: "ACTIVE" | "COMPLETED";
  turns: RolePlayTurn[];
  evaluation: RolePlayEvaluation | null;
  createdAtIso: string;
}

export type StagingStyle = "INDIAN_MODERN" | "INDIAN_TRADITIONAL" | "BUDGET_SMART";

// ─── Commission Tracker ─────────────────────────────────────────────────────

export type DealStatus = "NEGOTIATING" | "TOKEN_PAID" | "REGISTERED" | "FALLEN_THROUGH";

export interface DealRecord {
  id: string;
  buyerName: string;
  threadId: string | null;
  propertyTitle: string;
  locality: string;
  bhk: number | null;
  salePriceLakhs: number;
  agreedCommissionPct: number;       // broker ne buyer/builder se jo maanga
  builderOfferedCommissionPct: number; // builder ka standard rate
  expectedCommissionInr: number;     // calculated: salePriceLakhs * agreedPct / 100 * 100000
  builderCommissionInr: number;      // calculated: salePriceLakhs * builderPct / 100 * 100000
  discrepancyInr: number;            // difference — negative = broker loss
  discrepancyFlag: boolean;          // true if >10% gap
  status: DealStatus;
  closedAtIso: string | null;
  createdAtIso: string;
  notes: string;
}

export interface CommissionSummary {
  totalDeals: number;
  closedDeals: number;
  totalExpectedInr: number;
  totalBuilderInr: number;
  totalDiscrepancyInr: number;
  flaggedDeals: number;
  deals: DealRecord[];
}

// ─── BrokerOS: Daily Briefing ───────────────────────────────────────────────

export interface BriefingBuyerItem {
  threadId: string;
  buyerName: string;
  phone: string | null;
  channels: InteractionChannel[];
  stage: "HOT" | "WARM" | "COLD";
  callPriorityScore: number;
  callReason: string;
  silenceDays: number;          // kitne din se koi contact nahi
  budgetLabel: string;
  bhk: number | null;
  localities: string[];
  lastBuyerMessage: string;
  followUpDraft: string;        // 1-tap WhatsApp ke liye pre-written message
  silenceAlert: boolean;        // 7+ din se chup tha to true
}

export interface DailyBriefing {
  brokerName: string;
  generatedAtIso: string;
  greetingHinglish: string;     // e.g. "Subah Mubarak Rajesh bhai! Aaj 4 follow-up hain."
  totalPendingFollowUps: number;
  hotBuyers: BriefingBuyerItem[];
  warmBuyers: BriefingBuyerItem[];
  silenceAlerts: BriefingBuyerItem[];   // HOT/WARM jo 7+ din se chup hain
  topPickToday: BriefingBuyerItem | null;  // ek best bet
}

export interface VirtualStagingResult {
  stagingId: string;
  roomType: string;
  style: StagingStyle;
  styleTitle: string;
  estimatedDecorRangeInr: string;
  roomAnalysis: string;
  furnitureItems: string[];
  whatsappCaptionHinglish: string;
  mandatoryWatermarkText: string;
  generatedImageDataUrl: string | null;
  engineUsed: "OPENAI_IMAGE" | "GEMINI_VISION_PLAN" | "LOCAL_CANVAS_STAGER";
}

export interface PersonalizedPitchScript {
  threadId: string;
  buyerName: string;
  propertyId: string | null;
  propertyTitle: string;
  propertyPriceLakhs: number | null;
  matchedMemoryHooks: string[];
  evidenceQuotes: CitationQuote[];
  script30SecHinglish: string;
  whatsappTextFallback: string;
  estimatedReadSec: number;
  engineUsed: "GROQ" | "GEMINI" | "OPENAI" | "LOCAL_HYBRID";
  consentReminder: string;
}
