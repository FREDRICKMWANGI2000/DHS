export type SmsDeliveryErrorCode =
  | "SMS_VERIFICATION_UNAVAILABLE"
  | "SMS_UNAVAILABLE"
  | "SMS_INVALID_PHONE_NUMBER"
  | "SMS_PROVIDER_REJECTED"
  | "SMS_PROVIDER_NETWORK_ERROR";

export interface SmsDeliveryResult {
  delivered: boolean;
  provider: string;
  providerMessageId?: string | null;
  errorCode?: SmsDeliveryErrorCode;
  errorReason?: string;
}

/**
 * Provider-independent SMS delivery abstraction for DSH phone OTP verification.
 * Note: No live SMS provider has been selected yet. Until a real SMS gateway is integrated
 * and tested, the default runtime adapter reports `isConfigured() === false` and returns
 * `SMS_VERIFICATION_UNAVAILABLE`.
 */
export interface SmsDeliveryProvider {
  readonly providerName: string;
  isConfigured(): boolean;
  sendVerificationOtp(
    phoneNumber: string,
    code: string
  ): Promise<SmsDeliveryResult>;
  /**
   * Sends a plain transactional text (e.g. an e-receipt link). Implementations must not log
   * message bodies in production, because they can carry private links.
   */
  sendMessage(phoneNumber: string, message: string): Promise<SmsDeliveryResult>;
}

/** Longest message we accept: three concatenated GSM-7 segments. */
export const MAX_TRANSACTIONAL_SMS_LENGTH = 459;
