import type { RunInfo } from "#paperclip-api";

export type { RunInfo } from "#paperclip-api";

/**
 * What the gateway reads about runs beyond their event stream: how a run ended after its stream
 * was lost, the runs the agent has, which message a run was started with, the session a
 * conversation holds, and stopping a run. `PaperclipApi` was its REST implementation; on NanoClaw
 * the run layer (`nanoclaw-runs.ts`) answers from its own record, exactly.
 */
export interface RunsApi {
  available(): boolean;
  getRun(runId: string): Promise<RunInfo | null>;
  startReasons(runId: string): Promise<string[] | null>;
  listRuns(companyId: string, agentId: string, limit?: number): Promise<RunInfo[] | null>;
  findTaskSession(agentId: string, taskKey: string): Promise<string | null>;
  cancelRun(runId: string): Promise<RunInfo | null | undefined>;
  requestSelfReload(opts: { pluginKey: string; dataDir: string; reason: string }): boolean;
}
