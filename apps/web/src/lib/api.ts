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
  /** Constitution the run was governed by (Governance 1); null on legacy lanes. */
  readonly constitutionVersion: string | null;
  readonly constitutionDigest: string | null;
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

  /**
   * POST /runs (spec §Run request). The wire shape is
   * `{messages: [{id, role: "user", content}], threadId?, configuration?}` —
   * the client assembles the required single user message; the server
   * validates it against run-request.schema.json (422 on mismatch).
   */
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
    const wire: {
      messages: { id: string; role: "user"; content: string }[];
      threadId?: string;
      configuration?: {
        model?: string;
        temperature?: number;
        maxOutputTokens?: number;
      };
    } = { messages: [{ id: "m-1", role: "user", content: body.userPrompt }] };
    if (body.threadId !== undefined && body.threadId !== null) {
      wire.threadId = body.threadId;
    }
    const configuration: {
      model?: string;
      temperature?: number;
      maxOutputTokens?: number;
    } = {};
    if (body.model !== undefined && body.model !== null) configuration.model = body.model;
    if (body.temperature !== undefined) configuration.temperature = body.temperature;
    if (body.maxOutputTokens !== undefined) configuration.maxOutputTokens = body.maxOutputTokens;
    if (Object.keys(configuration).length > 0) wire.configuration = configuration;

    const init: RequestInit = { method: "POST", body: JSON.stringify(wire) };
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
