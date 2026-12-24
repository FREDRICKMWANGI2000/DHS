/**
 * Kenyan mobile number handling for M-Pesa. Accepts 07XXXXXXXX, 01XXXXXXXX, 7XXXXXXXX, 1XXXXXXXX,
 * 2547XXXXXXXX, 2541XXXXXXXX and +254 forms (spaces, dashes and brackets ignored).
 */
export interface KenyanMsisdn {
  /** +2547XXXXXXXX, matching the format stored in wifi_sessions.phone_number. */
  e164: string;
  /** 2547XXXXXXXX, the format Daraja expects in PartyA / PhoneNumber. */
  msisdn: string;
}

export function normalizeKenyanMsisdn(raw: unknown): KenyanMsisdn | null {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const cleaned = String(raw).trim().replace(/[\s\-().]/g, "");
  if (cleaned.length === 0 || cleaned.length > 16) return null;
  let national: string | null = null;
  let m: RegExpMatchArray | null;
  if ((m = cleaned.match(/^\+?254([17]\d{8})$/))) national = m[1];
  else if ((m = cleaned.match(/^0([17]\d{8})$/))) national = m[1];
  else if ((m = cleaned.match(/^([17]\d{8})$/))) national = m[1];
  if (!national) return null;
  return { e164: `+254${national}`, msisdn: `254${national}` };
}

/** "+254712345678" -> "+254 7•• ••• 678" style masking for customer-facing responses. */
export function maskMsisdn(e164: string | null | undefined): string | null {
  if (!e164) return null;
  const digits = e164.replace(/\D/g, "");
  if (digits.length < 6) return null;
  return `+${digits.slice(0, 4)}••••${digits.slice(-3)}`;
}

/**
 * Compares a phone number reported in a callback with the expected one. Safaricom may mask part of the
 * number (e.g. 2547******149); masked digits are treated as unknown and only visible digits are compared.
 * Returns "match", "mismatch" or "unknown" (absent or unreadable).
 */
export function comparePhone(reported: unknown, expectedE164: string | null): "match" | "mismatch" | "unknown" {
  if (!expectedE164 || reported === undefined || reported === null || reported === "") return "unknown";
  const text = String(reported).trim();
  const expected = expectedE164.replace(/\D/g, "");
  if (/^\d+$/.test(text)) {
    const normalized = normalizeKenyanMsisdn(text);
    return normalized && normalized.msisdn === expected ? "match" : "mismatch";
  }
  if (/^[\d*xX•]+$/.test(text) && text.length === expected.length) {
    for (let i = 0; i < text.length; i++) {
      if (/\d/.test(text[i]) && text[i] !== expected[i]) return "mismatch";
    }
    return "unknown";
  }
  return "unknown";
}
