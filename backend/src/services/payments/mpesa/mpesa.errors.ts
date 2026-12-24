/**
 * Normalized M-Pesa (Daraja) errors. Messages are safe to log and store: they never contain
 * consumer keys, secrets, passkeys, access tokens or the generated STK password.
 */
export type MpesaErrorCode =
  | "MPESA_NOT_CONFIGURED"
  | "MPESA_CONFIG_INVALID"
  | "MPESA_AUTH_FAILED"
  | "MPESA_TIMEOUT"
  | "MPESA_NETWORK_ERROR"
  | "MPESA_RATE_LIMITED"
  | "MPESA_REJECTED"
  | "MPESA_UNAVAILABLE"
  | "MPESA_INVALID_RESPONSE";

export class MpesaError extends Error {
  constructor(
    public readonly code: MpesaErrorCode,
    message: string,
    /**
     * True when the request may have reached Safaricom and been acted on (timeout, dropped
     * connection, unparseable gateway error). Such a request must be reconciled, never blindly repeated.
     */
    public readonly ambiguous: boolean = false,
    /** Daraja's own error code (e.g. "400.002.02") when it sent one. */
    public readonly providerCode: string | null = null,
    public readonly httpStatus: number | null = null
  ) {
    super(message);
    this.name = "MpesaError";
  }
}

export function toMpesaError(err: unknown): MpesaError {
  if (err instanceof MpesaError) return err;
  return new MpesaError("MPESA_NETWORK_ERROR", "Unexpected error while contacting M-Pesa.", true);
}
