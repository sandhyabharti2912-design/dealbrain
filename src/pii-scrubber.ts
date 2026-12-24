export interface RedactionResult {
  maskedText: string;
  redactedCount: number;
}

/**
 * Masks sensitive personal identifiers (Aadhaar, PAN, IFSC, long bank account numbers)
 * before storing or forwarding WhatsApp messages to an LLM (DPDP Act privacy hygiene).
 * Preserves 10-digit Indian phone numbers and real-estate budgets (e.g., 60-70L, 1.5Cr).
 */
export function scrubSensitivePii(input: string): RedactionResult {
  let count = 0;
  let text = input;

  // 1. Aadhaar (12 digits grouped as 4-4-4 or 4 4 4)
  text = text.replace(/\b\d{4}[\s-]\d{4}[\s-]\d{4}\b/g, () => {
    count++;
    return "[AADHAAR_REDACTED]";
  });

  // 2. PAN Card (5 letters + 4 digits + 1 letter)
  text = text.replace(/\b[A-Z]{5}\d{4}[A-Z]\b/gi, () => {
    count++;
    return "[PAN_REDACTED]";
  });

  // 3. IFSC Code (4 letters + 0 + 6 alphanumeric)
  text = text.replace(/\b[A-Z]{4}0[A-Z0-9]{6}\b/gi, () => {
    count++;
    return "[IFSC_REDACTED]";
  });

  // 4. Bank Account numbers (11 to 18 continuous digits, avoids 10-digit mobile numbers)
  text = text.replace(/\b\d{11,18}\b/g, () => {
    count++;
    return "[ACCOUNT_REDACTED]";
  });

  // 5. OTP mentions (4-6 digit OTPs explicitly labeled as OTP)
  text = text.replace(/\b(otp\s*(?:is|:|-)?\s*)\d{4,6}\b/gi, (_, prefix: string) => {
    count++;
    return `${prefix}[OTP_REDACTED]`;
  });

  return { maskedText: text, redactedCount: count };
}
