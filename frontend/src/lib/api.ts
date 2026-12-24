/**
 * Frontend HTTP API Client for communicating with @dsh/backend
 * Note: Frontend never connects directly to the PostgreSQL database.
 */

export const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000/api/v1";

export interface HealthResponse {
  status: string;
  service?: string;
  database?: string;
  latencyMs?: number;
  timestamp: string;
}

export async function fetchBackendHealth(): Promise<HealthResponse> {
  const response = await fetch(`${API_BASE_URL}/health`, {
    method: "GET",
    headers: { "Content-Type": "application/json" },
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error(`Backend health check failed with status ${response.status}`);
  }
  return response.json() as Promise<HealthResponse>;
}

export class ApiError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * Calls the backend with the session cookie. State-changing calls (with a body) first fetch a CSRF
 * token bound to the current session, as the backend's CSRF middleware requires.
 */
export async function apiRequest<T>(path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { credentials: "include", cache: "no-store", headers: { "Content-Type": "application/json" } };
  if (body !== undefined) {
    const csrfResponse = await fetch(`${API_BASE_URL}/auth/csrf`, { credentials: "include", cache: "no-store" });
    const csrfPayload = await csrfResponse.json().catch(() => null);
    if (!csrfResponse.ok || !csrfPayload?.data?.csrfToken) throw new ApiError(csrfResponse.status, "CSRF_UNAVAILABLE", "Could not start a secure session. Please try again.");
    (init.headers as Record<string, string>)["X-CSRF-Token"] = csrfPayload.data.csrfToken;
    init.method = "POST";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${API_BASE_URL}${path}`, init);
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, payload?.code ?? "REQUEST_FAILED", payload?.message || "Something went wrong. Please try again.", payload?.details ?? {});
  return payload.data as T;
}
