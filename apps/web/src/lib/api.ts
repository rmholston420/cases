/**
 * Typed API client for the CASES control plane (spec §API surface).
 *
 * The browser only ever talks to the control plane (proxied to
 * 127.0.0.1:8420 by the dev server, same-origin in production);
 * it never contacts the inference server.
 */
import { API_BASE_PATH, RUN_STATUSES } from "@cases/contracts";
import type { RunStatus, TerminalReason } from "@cases/contracts";

/* ---- Wire shapes (must mirror OpenAPI 3.1.1 / RunRecord exactly). ---- */

/** GET /runs and GET /runs/:id body (OpenAPI `Run` schema). */
export interface RunRecord {
  readonly id: string;
  readonly threadId: string | null;
  readonly status: RunStatus;
  readonly model: string;
  readonly policyVersion: string;
  readonly requestedAt: string; // RFC3339
  readonly terminalReason: TerminalReason | null;
  readonly queuePosition: number | null;
}

export interface HealthResponse {
  readonly status: string;
}

export interface CreateRunResponse {
  readonly run: RunRecord;
  readonly queued: boolean;
}

/** RFC 9457 problem detail (control plane error responses). */
export interface ProblemDetail {
  readonly type: string;
  readonly title: string;
  readonly status: number;
  readonly detail?: string;
}

export class ApiError extends Error {
  constructor(
    readonly problem: ProblemDetail | null,
    readonly status: number
  ) {
    super(problem?.detail ?? problem?.title ?? `HTTP ${status}`);
    this.name = "ApiError";
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE_PATH}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) }
  });
  if (!res.ok) {
    let problem: ProblemDetail | null;
    try {
      problem = (await res.json()) as ProblemDetail;
    } catch {
      problem = null;
    }
    throw new ApiError(problem, res.status);
  }
  return (await res.json()) as T;
}

export const api = {
  health(): Promise<HealthResponse> {
    return fetch("/healthz").then((r) => r.json() as Promise<HealthResponse>);
  },

  listRuns(): Promise<readonly RunRecord[]> {
    return request<readonly RunRecord[]>("/runs");
  },

  getRun(runId: string): Promise<RunRecord> {
    return request<RunRecord>(`/runs/${encodeURIComponent(runId)}`);
  },

  createRun(
    body: {
      userPrompt: string;
      threadId?: string | null;
      model?: string | null;
      temperature?: number;
      maxOutputTokens?: number;
    },
    signal?: AbortSignal
  ): Promise<CreateRunResponse> {
    const init: RequestInit = { method: "POST", body: JSON.stringify(body) };
    if (signal !== undefined) init.signal = signal;
    return request<CreateRunResponse>("/runs", init);
  },

  cancelRun(runId: string): Promise<RunRecord> {
    return request<RunRecord>(`/runs/${encodeURIComponent(runId)}/cancel`, {
      method: "POST"
    });
  }
};

export { RUN_STATUSES };
