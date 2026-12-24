export interface WhatsAppSendResult {
  sent: boolean;
  mode: "CLOUD_API" | "WA_ME_FALLBACK";
  deliveryMode?: "TEMPLATE" | "TEXT" | "TEXT_FALLBACK";
  templateUsed?: string | null;
  statusCode: number | null;
  messageId: string | null;
  reason: string;
}

export function getWhatsAppTemplateConfig() {
  return {
    languageCode: (process.env.WHATSAPP_TEMPLATE_LANG || "en").trim() || "en",
    otpTemplateName: (process.env.WHATSAPP_OTP_TEMPLATE_NAME || "").trim(),
    otpTemplateHasButton: /^(1|true|yes)$/i.test(
      (process.env.WHATSAPP_OTP_TEMPLATE_HAS_BUTTON || "").trim(),
    ),
    morningTemplateName: (process.env.WHATSAPP_MORNING_TEMPLATE_NAME || "").trim(),
    nightTemplateName: (process.env.WHATSAPP_NIGHT_TEMPLATE_NAME || "").trim(),
  };
}

export function sanitizeTemplateParam(val: string, maxLen = 1024): string {
  // Meta rejects template body params containing newlines, tabs, or >4 consecutive spaces.
  const cleaned = String(val ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  return cleaned.slice(0, maxLen) || "-";
}

export function getWhatsAppApiConfig() {
  const apiUrl = (
    process.env.WHATSAPP_API_URL ||
    process.env.WHATSAPP_API_BASE_URL ||
    "https://graph.facebook.com"
  ).trim().replace(/\/+$/, "");
  const apiVersion = (process.env.WHATSAPP_API_VERSION || "v19.0").trim().replace(/^\/+|\/+$/g, "");
  const phoneNumberId = (
    process.env.WHATSAPP_PHONE_NUMBER_ID ||
    process.env.WHATSAPP_PHONE_ID ||
    ""
  ).trim();
  const wabaId = (process.env.WHATSAPP_WABA_ID || "").trim();
  const accessToken = (
    process.env.WHATSAPP_ACCESS_TOKEN ||
    process.env.WHATSAPP_API_TOKEN ||
    ""
  ).trim();

  return { apiUrl, apiVersion, phoneNumberId, wabaId, accessToken };
}

export function getWhatsAppApiStatus() {
  const cfg = getWhatsAppApiConfig();
  const tpl = getWhatsAppTemplateConfig();
  return {
    configured: Boolean(cfg.accessToken && cfg.phoneNumberId),
    apiUrl: cfg.apiUrl,
    apiVersion: cfg.apiVersion,
    phoneNumberId: cfg.phoneNumberId || null,
    wabaId: cfg.wabaId || null,
    verifyTokenSet: Boolean(process.env.WHATSAPP_VERIFY_TOKEN?.trim()),
    templates: {
      languageCode: tpl.languageCode,
      otp: tpl.otpTemplateName || null,
      otpHasButton: tpl.otpTemplateHasButton,
      morning: tpl.morningTemplateName || null,
      night: tpl.nightTemplateName || null,
    },
  };
}

export function normalizeWhatsAppNumber(raw?: string | null): string | null {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.length === 10) return `91${digits}`;
  if (digits.length >= 11 && digits.length <= 15) return digits;
  return null;
}

export async function sendWhatsAppTextMessage(params: {
  to?: string | null;
  text: string;
}): Promise<WhatsAppSendResult> {
  const cfg = getWhatsAppApiConfig();
  if (!cfg.accessToken || !cfg.phoneNumberId) {
    return {
      sent: false,
      mode: "WA_ME_FALLBACK",
      statusCode: null,
      messageId: null,
      reason: "WHATSAPP_ACCESS_TOKEN ya WHATSAPP_PHONE_NUMBER_ID .env mein set nahi hai.",
    };
  }

  const normalizedTo = normalizeWhatsAppNumber(params.to);
  if (!normalizedTo) {
    return {
      sent: false,
      mode: "WA_ME_FALLBACK",
      statusCode: null,
      messageId: null,
      reason: "Buyer ka valid phone number nahi hai — wa.me use karein.",
    };
  }

  const endpoint = `${cfg.apiUrl}/${cfg.apiVersion}/${cfg.phoneNumberId}/messages`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.accessToken}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: normalizedTo,
        type: "text",
        text: { body: params.text },
      }),
    });

    const data = (await res.json().catch(() => ({}))) as {
      messages?: Array<{ id?: string }>;
      error?: { message?: string };
      message?: string;
    };

    if (res.ok) {
      return {
        sent: true,
        mode: "CLOUD_API",
        statusCode: res.status,
        messageId: data.messages?.[0]?.id ?? null,
        reason: `WhatsApp Business API se message sent! (${res.status})`,
      };
    }

    return {
      sent: false,
      mode: "WA_ME_FALLBACK",
      statusCode: res.status,
      messageId: null,
      reason: data.error?.message || data.message || `WhatsApp API returned HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      sent: false,
      mode: "WA_ME_FALLBACK",
      statusCode: null,
      messageId: null,
      reason: err instanceof Error ? err.message : "Network error",
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendWhatsAppTemplateMessage(params: {
  to?: string | null;
  templateName: string;
  languageCode?: string;
  bodyParams?: string[];
  copyCodeButtonText?: string;
}): Promise<WhatsAppSendResult> {
  const cfg = getWhatsAppApiConfig();
  if (!cfg.accessToken || !cfg.phoneNumberId) {
    return {
      sent: false,
      mode: "WA_ME_FALLBACK",
      statusCode: null,
      messageId: null,
      reason: "WhatsApp API token configured nahi hai.",
    };
  }

  const normalizedTo = normalizeWhatsAppNumber(params.to);
  if (!normalizedTo) {
    return {
      sent: false,
      mode: "WA_ME_FALLBACK",
      statusCode: null,
      messageId: null,
      reason: "Valid phone number nahi hai.",
    };
  }

  const templateName = params.templateName.trim();
  if (!templateName) {
    return {
      sent: false,
      mode: "WA_ME_FALLBACK",
      statusCode: null,
      messageId: null,
      reason: "Template name required hai.",
    };
  }

  const endpoint = `${cfg.apiUrl}/${cfg.apiVersion}/${cfg.phoneNumberId}/messages`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);

  const components: Array<Record<string, unknown>> = [];
  if (params.bodyParams && params.bodyParams.length > 0) {
    components.push({
      type: "body",
      parameters: params.bodyParams.map((val) => ({
        type: "text",
        text: sanitizeTemplateParam(val),
      })),
    });
  }
  if (params.copyCodeButtonText?.trim()) {
    components.push({
      type: "button",
      sub_type: "url",
      index: "0",
      parameters: [
        {
          type: "text",
          text: sanitizeTemplateParam(params.copyCodeButtonText, 64),
        },
      ],
    });
  }

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.accessToken}`,
      },
      signal: controller.signal,
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: normalizedTo,
        type: "template",
        template: {
          name: templateName,
          language: { code: params.languageCode?.trim() || "en" },
          ...(components.length > 0 ? { components } : {}),
        },
      }),
    });

    const data = (await res.json().catch(() => ({}))) as {
      messages?: Array<{ id?: string }>;
      error?: { message?: string };
      message?: string;
    };

    if (res.ok) {
      return {
        sent: true,
        mode: "CLOUD_API",
        deliveryMode: "TEMPLATE",
        templateUsed: templateName,
        statusCode: res.status,
        messageId: data.messages?.[0]?.id ?? null,
        reason: `Template '${templateName}' sent! (${res.status})`,
      };
    }

    return {
      sent: false,
      mode: "WA_ME_FALLBACK",
      deliveryMode: "TEMPLATE",
      templateUsed: templateName,
      statusCode: res.status,
      messageId: null,
      reason: data.error?.message || data.message || `Template send failed (HTTP ${res.status})`,
    };
  } catch (err) {
    return {
      sent: false,
      mode: "WA_ME_FALLBACK",
      deliveryMode: "TEMPLATE",
      templateUsed: templateName,
      statusCode: null,
      messageId: null,
      reason: err instanceof Error ? err.message : "Network error",
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function sendWhatsAppSmartOtp(params: {
  to?: string | null;
  otp: string;
  fallbackText: string;
}): Promise<WhatsAppSendResult> {
  const tpl = getWhatsAppTemplateConfig();
  if (tpl.otpTemplateName) {
    const tplRes = await sendWhatsAppTemplateMessage({
      to: params.to,
      templateName: tpl.otpTemplateName,
      languageCode: tpl.languageCode,
      bodyParams: [params.otp],
      copyCodeButtonText: tpl.otpTemplateHasButton ? params.otp : undefined,
    });
    if (tplRes.sent) return tplRes;

    const textRes = await sendWhatsAppTextMessage({ to: params.to, text: params.fallbackText });
    if (textRes.sent) {
      return {
        ...textRes,
        deliveryMode: "TEXT_FALLBACK",
        templateUsed: null,
        reason: `${textRes.reason} (Template '${tpl.otpTemplateName}' failed: ${tplRes.reason})`,
      };
    }
    return {
      ...tplRes,
      reason: `Template '${tpl.otpTemplateName}' failed (${tplRes.reason}); fallback text also failed (${textRes.reason})`,
    };
  }

  const textRes = await sendWhatsAppTextMessage({ to: params.to, text: params.fallbackText });
  return { ...textRes, deliveryMode: "TEXT", templateUsed: null };
}

export async function sendWhatsAppSmartReport(params: {
  to?: string | null;
  kind: "morning" | "night";
  bodyParams: string[];
  fallbackText: string;
}): Promise<WhatsAppSendResult> {
  const tpl = getWhatsAppTemplateConfig();
  const templateName =
    params.kind === "night" ? tpl.nightTemplateName : tpl.morningTemplateName;

  if (templateName) {
    const tplRes = await sendWhatsAppTemplateMessage({
      to: params.to,
      templateName,
      languageCode: tpl.languageCode,
      bodyParams: params.bodyParams,
    });
    if (tplRes.sent) return tplRes;

    const textRes = await sendWhatsAppTextMessage({ to: params.to, text: params.fallbackText });
    if (textRes.sent) {
      return {
        ...textRes,
        deliveryMode: "TEXT_FALLBACK",
        templateUsed: null,
        reason: `${textRes.reason} (Template '${templateName}' failed: ${tplRes.reason})`,
      };
    }
    return {
      ...tplRes,
      reason: `Template '${templateName}' failed (${tplRes.reason}); fallback text also failed (${textRes.reason})`,
    };
  }

  const textRes = await sendWhatsAppTextMessage({ to: params.to, text: params.fallbackText });
  return { ...textRes, deliveryMode: "TEXT", templateUsed: null };
}
