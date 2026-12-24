import { GatewayError } from "../gateway.errors";

/**
 * Failures of the RouterOS API-SSL connection, kept apart so an administrator can tell a network
 * problem from a certificate problem from a wrong password. Messages are fixed, safe strings: they
 * never contain the password, the raw TLS/socket error text or anything the router sent back.
 */
export type RouterOsErrorCode =
  /** ROUTEROS_ENABLED is not "true": DSH must not contact the router. */
  | "ROUTEROS_DISABLED"
  /** Missing, contradictory or unsafe RouterOS settings (also an unreadable CA file). */
  | "ROUTEROS_CONFIG_INVALID"
  /** TCP connection refused, host or network unreachable, or reset before TLS completed. */
  | "ROUTEROS_UNREACHABLE"
  /** No answer within the connect or request timeout. */
  | "ROUTEROS_TIMEOUT"
  /** The TLS handshake failed or the router's certificate was not trusted for this address. */
  | "ROUTEROS_TLS_ERROR"
  /** The router refused the API user name or password, or the user may not use the API from here. */
  | "ROUTEROS_AUTH_FAILED"
  /** The router answered a command with an error (!trap). */
  | "ROUTEROS_COMMAND_FAILED"
  /** The client refused to send a command outside the read-only allow-list. */
  | "ROUTEROS_COMMAND_NOT_ALLOWED"
  /** The router sent something that isn't valid API protocol, or too much of it. */
  | "ROUTEROS_PROTOCOL_ERROR"
  /** The connection was closed (by either side) before the command finished. */
  | "ROUTEROS_CONNECTION_CLOSED";

/** Why a TLS connection was refused, from Node's certificate verification codes. */
export type RouterOsTlsFailure = "UNTRUSTED_CERTIFICATE" | "CERTIFICATE_EXPIRED" | "CERTIFICATE_NOT_YET_VALID" | "ADDRESS_MISMATCH" | "HANDSHAKE_FAILED";

const MESSAGES: Record<RouterOsErrorCode, string> = {
  ROUTEROS_DISABLED: "RouterOS integration is disabled (ROUTEROS_ENABLED is not true).",
  ROUTEROS_CONFIG_INVALID: "RouterOS settings are missing or invalid.",
  ROUTEROS_UNREACHABLE: "The router could not be reached on the management network.",
  ROUTEROS_TIMEOUT: "The router did not answer in time.",
  ROUTEROS_TLS_ERROR: "The router's TLS certificate could not be verified.",
  ROUTEROS_AUTH_FAILED: "The router refused the DSH API account.",
  ROUTEROS_COMMAND_FAILED: "The router refused a read-only command.",
  ROUTEROS_COMMAND_NOT_ALLOWED: "That RouterOS command is not allowed in read-only mode.",
  ROUTEROS_PROTOCOL_ERROR: "The router sent an invalid API response.",
  ROUTEROS_CONNECTION_CLOSED: "The router connection closed unexpectedly.",
};

const TLS_MESSAGES: Record<RouterOsTlsFailure, string> = {
  UNTRUSTED_CERTIFICATE: "The router's certificate is not signed by the configured DSH CA.",
  CERTIFICATE_EXPIRED: "The router's certificate has expired.",
  CERTIFICATE_NOT_YET_VALID: "The router's certificate is not valid yet (check the clocks).",
  ADDRESS_MISMATCH: "The router's certificate does not match the configured router address.",
  HANDSHAKE_FAILED: "The TLS handshake with the router failed.",
};

export class RouterOsError extends Error {
  readonly retryable: boolean;
  constructor(
    public readonly code: RouterOsErrorCode,
    options: { message?: string; tlsFailure?: RouterOsTlsFailure; phase?: "connect" | "login" | "command"; detailCode?: string } = {}
  ) {
    super(options.message ?? (options.tlsFailure ? TLS_MESSAGES[options.tlsFailure] : MESSAGES[code]));
    this.name = "RouterOsError";
    this.tlsFailure = options.tlsFailure;
    this.phase = options.phase;
    this.detailCode = options.detailCode;
    this.retryable = code === "ROUTEROS_UNREACHABLE" || code === "ROUTEROS_TIMEOUT" || code === "ROUTEROS_CONNECTION_CLOSED";
  }
  readonly tlsFailure?: RouterOsTlsFailure;
  readonly phase?: "connect" | "login" | "command";
  /** A short machine code for logs (e.g. the Node TLS/socket error code). Never a message or secret. */
  readonly detailCode?: string;
}

/** Classifies Node's certificate verification error codes. */
export function classifyTlsError(code: string | undefined): RouterOsTlsFailure {
  switch (code) {
    case "CERT_HAS_EXPIRED":
      return "CERTIFICATE_EXPIRED";
    case "CERT_NOT_YET_VALID":
      return "CERTIFICATE_NOT_YET_VALID";
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return "ADDRESS_MISMATCH";
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "UNABLE_TO_GET_ISSUER_CERT":
    case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "CERT_SIGNATURE_FAILURE":
    case "CERT_UNTRUSTED":
    case "CERT_REJECTED":
    case "INVALID_CA":
      return "UNTRUSTED_CERTIFICATE";
    default:
      return "HANDSHAKE_FAILED";
  }
}

/** Socket error codes that mean "nothing is listening / no route", as opposed to TLS problems. */
export const UNREACHABLE_SOCKET_CODES = new Set(["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EHOSTDOWN", "ECONNRESET", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "EADDRNOTAVAIL"]);

/** Maps a RouterOS failure onto the provider-neutral gateway error used by billing/session code. */
export function routerOsToGatewayError(err: RouterOsError): GatewayError {
  switch (err.code) {
    case "ROUTEROS_UNREACHABLE":
    case "ROUTEROS_CONNECTION_CLOSED":
      return new GatewayError("GATEWAY_UNAVAILABLE", err.message, true);
    case "ROUTEROS_TIMEOUT":
      return new GatewayError("GATEWAY_TIMEOUT", err.message, true);
    case "ROUTEROS_COMMAND_FAILED":
    case "ROUTEROS_COMMAND_NOT_ALLOWED":
      return new GatewayError("GATEWAY_REJECTED", err.message, false);
    case "ROUTEROS_PROTOCOL_ERROR":
      return new GatewayError("GATEWAY_INTERNAL_ERROR", err.message, true);
    default:
      // Disabled, configuration, TLS and authentication problems need a person to fix them.
      return new GatewayError("GATEWAY_CONFIG_INVALID", err.message, false);
  }
}
