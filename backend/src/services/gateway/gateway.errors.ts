/**
 * Errors raised by network gateway providers and gateway configuration.
 * Messages are safe to store and show to administrators: they never contain credentials,
 * hostnames with passwords, tokens or payment secrets.
 */
export type GatewayErrorCode =
  /** The gateway could not be reached or refused the connection. */
  | "GATEWAY_UNAVAILABLE"
  /** The gateway did not answer in time. */
  | "GATEWAY_TIMEOUT"
  /** The request failed validation before anything was sent to the gateway. */
  | "GATEWAY_INVALID_REQUEST"
  /** The gateway understood the request and refused it. */
  | "GATEWAY_REJECTED"
  /** No access entry exists on the gateway for this Wi-Fi session. */
  | "GATEWAY_ACCESS_NOT_FOUND"
  /** The configured gateway mode exists but its provider has not been built yet. */
  | "GATEWAY_NOT_IMPLEMENTED"
  /** Gateway environment configuration is missing, contradictory or unsafe. */
  | "GATEWAY_CONFIG_INVALID"
  /** An unexpected provider failure. */
  | "GATEWAY_INTERNAL_ERROR";

export class GatewayError extends Error {
  constructor(
    public readonly code: GatewayErrorCode,
    message: string,
    /** Whether repeating the same operation later could succeed. */
    public readonly retryable: boolean
  ) {
    super(message);
    this.name = "GatewayError";
  }
}

/** Converts anything thrown by a provider into a GatewayError without leaking internal details. */
export function toGatewayError(err: unknown): GatewayError {
  if (err instanceof GatewayError) return err;
  return new GatewayError(
    "GATEWAY_INTERNAL_ERROR",
    "The network gateway failed unexpectedly.",
    true
  );
}
