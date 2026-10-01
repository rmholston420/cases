/**
 * App-level run state (single source of truth for all three panes).
 *
 * Owns: the selected run id, the runs list (TanStack Query, refetched
 * while any run is active), and run creation. The conversation pane
 * (task 8.5) streams the selected run's AG-UI events; the evidence
 * pane (task 8.6) renders its record + telemetry; the runs pane (8.4)
 * renders the list and selects.
 */
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type RunRecord } from "./api.js";
import { useRunStream, type UseRunStream } from "./use-run-stream.js";

/** Poll interval for the runs list while a run is active (ms). */
const ACTIVE_REFETCH_MS = 2_000;

export interface CreateRunInput {
  readonly userPrompt: string;
  readonly model?: string | null;
}

export interface RunsApi {
  /** Selected run id, or null (no run chosen). */
  readonly selectedRunId: string | null;
  readonly selectRun: (runId: string | null) => void;
  /** Create a run and select it. Throws ApiError on 4xx. */
  readonly createRun: (input: CreateRunInput) => Promise<RunRecord>;
  /** Runs list, most recent first (undefined while loading). */
  readonly runs: readonly RunRecord[] | undefined;
  readonly runsLoading: boolean;
  readonly runsError: Error | null;
  /** True while any listed run is not terminal — drives refetch cadence. */
  readonly anyActive: boolean;
  /** The selected run's record (or null). */
  readonly selectedRun: RunRecord | null;
  /**
   * The selected run's stream state — opened ONCE here by the provider.
   * Both the conversation pane and the evidence pane read this; a second
   * SSE connection to the same run would trip the control plane's
   * disconnect→cancel mandate when either pane unmounts.
   */
  readonly stream: UseRunStream;
}

const RunsContext = createContext<RunsApi | null>(null);

/** Provider: mounts the runs query + selection state for the whole app. */
export function RunsProvider({ children }: { readonly children: ReactNode }) {
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const queryClient = useQueryClient();

  // Poll while any listed run is active (status transitions), quiet
  // otherwise. `refetchInterval` is re-read every render, so deriving it
  // from this query's own data is stable.
  const runs = useQuery({
    queryKey: ["runs"],
    queryFn: api.listRuns,
    retry: 0,
    refetchInterval: (query) =>
      (query.state.data ?? []).some(
        (r) => r.status !== "completed" && r.status !== "cancelled" && r.status !== "failed"
      )
        ? ACTIVE_REFETCH_MS
        : false
  });

  const anyActive = (runs.data ?? []).some(
    (r) => r.status !== "completed" && r.status !== "cancelled" && r.status !== "failed"
  );

  const selectedRun = runs.data?.find((r) => r.id === selectedRunId) ?? null;

  // Replay hint for the stream: true when the run was already terminal at
  // selection (reload reconstruction), false for a live run. Derived from
  // the same record the list shows; stable per run.
  const terminalAtSelect =
    selectedRun !== null &&
    (selectedRun.status === "completed" ||
      selectedRun.status === "cancelled" ||
      selectedRun.status === "failed");

  // The ONE stream for the selected run (see RunsApi.stream).
  const stream = useRunStream(selectedRunId, terminalAtSelect);

  const selectRun = useCallback((runId: string | null) => setSelectedRunId(runId), []);

  const createRun = useCallback(
    async (input: CreateRunInput): Promise<RunRecord> => {
      const res = await api.createRun({ userPrompt: input.userPrompt, model: input.model ?? null });
      // Surface the new run immediately, then select it.
      void queryClient.invalidateQueries({ queryKey: ["runs"] });
      setSelectedRunId(res.run.id);
      return res.run;
    },
    [queryClient]
  );

  const value = useMemo<RunsApi>(
    () => ({
      selectedRunId,
      selectRun,
      createRun,
      runs: runs.data,
      runsLoading: runs.isLoading,
      runsError: runs.error instanceof Error ? runs.error : null,
      anyActive,
      selectedRun,
      stream
    }),
    [
      selectedRunId,
      selectRun,
      createRun,
      runs.data,
      runs.isLoading,
      runs.error,
      anyActive,
      selectedRun,
      stream
    ]
  );

  return <RunsContext.Provider value={value}>{children}</RunsContext.Provider>;
}

/** Access the shared runs state (throws outside RunsProvider). */
export function useRuns(): RunsApi {
  const ctx = useContext(RunsContext);
  if (ctx === null) throw new Error("useRuns must be used within <RunsProvider>");
  return ctx;
}
