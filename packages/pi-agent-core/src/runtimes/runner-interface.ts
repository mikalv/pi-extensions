import type {
  AgentDefinition,
  ExecutionOptions,
  ProgressPayload,
  RunRecord,
  RuntimeType,
} from "../types.js";

export interface SpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export type SpawnFunction = (
  cmd: string,
  args: string[],
  options?: {
    cwd?: string;
    env?: Record<string, string>;
    signal?: AbortSignal;
    timeout?: number;
    /** Called with each stdout chunk as it arrives, so the caller can stream instead of waiting. */
    onStdout?: (chunk: string) => void;
  }
) => Promise<SpawnResult>;

export interface AgentRunner {
  readonly runtime: RuntimeType;
  execute(
    agent: AgentDefinition,
    options: ExecutionOptions,
    signal?: AbortSignal,
    onUpdate?: (chunk: string | ProgressPayload) => void
  ): Promise<RunRecord>;
}
