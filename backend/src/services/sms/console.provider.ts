import { normalizePhoneNumber } from "../../db/normalize";
import { SmsDeliveryProvider, SmsDeliveryResult } from "./sms.types";
import { defaultSmsDeliveryProvider } from "./unconfigured.provider";

/**
 * Development-only provider that prints transactional SMS (such as e-receipt links) to the server
 * console instead of sending them, so the receipt flow can be tried without an SMS gateway.
 * - Refuses to run when NODE_ENV is "production".
 * - Never prints OTP codes: verification OTPs are reported as unavailable, exactly like the
 *   unconfigured provider.
 */
export class ConsoleSmsDeliveryProvider implements SmsDeliveryProvider {
  public readonly providerName = "console-sms";

  constructor(
    private readonly nodeEnv: string = process.env.NODE_ENV || "development",
    private readonly write: (line: string) => void = (line) => console.log(line)
  ) {}

  public isConfigured(): boolean {
    return this.nodeEnv !== "production";
  }

  public async sendVerificationOtp(phoneNumber: string, code: string): Promise<SmsDeliveryResult> {
    return defaultSmsDeliveryProvider.sendVerificationOtp(phoneNumber, code);
  }

  public async sendMessage(phoneNumber: string, message: string): Promise<SmsDeliveryResult> {
    let normalized: string;
    try {
      normalized = normalizePhoneNumber(phoneNumber);
    } catch {
      return { delivered: false, provider: this.providerName, errorCode: "SMS_INVALID_PHONE_NUMBER", errorReason: "Invalid phone number." };
    }
    if (!this.isConfigured()) {
      return { delivered: false, provider: this.providerName, errorCode: "SMS_UNAVAILABLE", errorReason: "The console SMS provider is disabled in production." };
    }
    const messageId = `console_sms_${Date.now().toString(36)}`;
    this.write(`[console-sms] to ${normalized} (${message.length} chars):\n  ${message}`);
    return { delivered: true, provider: this.providerName, providerMessageId: messageId };
  }
}

/**
 * Picks the SMS provider for transactional messages from SMS_PROVIDER:
 * - "console" -> ConsoleSmsDeliveryProvider (development only)
 * - unset / anything else -> the unconfigured provider (messages are recorded as not sent)
 * A live gateway (e.g. Africa's Talking) plugs in here once one is chosen.
 */
export function getTransactionalSmsProvider(
  providerName: string | undefined = process.env.SMS_PROVIDER,
  nodeEnv: string = process.env.NODE_ENV || "development"
): SmsDeliveryProvider {
  if (providerName?.trim().toLowerCase() === "console" && nodeEnv !== "production") {
    return new ConsoleSmsDeliveryProvider(nodeEnv);
  }
  return defaultSmsDeliveryProvider;
}
