export interface WhatsAppSendResult {
  sent: boolean;
  mode: "CLOUD_API" | "WA_ME_FALLBACK";
  statusCode: number | null;
  messageId: string | null;
  reason: string;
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
  return {
    configured: Boolean(cfg.accessToken && cfg.phoneNumberId),
    apiUrl: cfg.apiUrl,
    apiVersion: cfg.apiVersion,
    phoneNumberId: cfg.phoneNumberId || null,
    wabaId: cfg.wabaId || null,
    verifyTokenSet: Boolean(process.env.WHATSAPP_VERIFY_TOKEN?.trim()),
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

  const components =
    params.bodyParams && params.bodyParams.length > 0
      ? [
          {
            type: "body",
            parameters: params.bodyParams.map((val) => ({
              type: "text",
              text: String(val).slice(0, 120) || "Property",
            })),
          },
        ]
      : undefined;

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
          ...(components ? { components } : {}),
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
        statusCode: res.status,
        messageId: data.messages?.[0]?.id ?? null,
        reason: `Template '${templateName}' sent! (${res.status})`,
      };
    }

    return {
      sent: false,
      mode: "WA_ME_FALLBACK",
      statusCode: res.status,
      messageId: null,
      reason: data.error?.message || data.message || `Template send failed (HTTP ${res.status})`,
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
