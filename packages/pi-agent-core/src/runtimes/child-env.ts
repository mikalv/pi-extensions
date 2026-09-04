import type { AgentDefinition, ExecutionOptions } from "../types.js";

/**
 * Environment for a spawned child agent.
 *
 * Shared by every subprocess-based runner, so recursion depth and the parent session id are stamped
 * the same way regardless of which transport spawned the child.
 */
export function buildSubagentEnv(
  agent: AgentDefinition,
  options: ExecutionOptions,
): Record<string, string> {
  const depth = options.depth ?? 0;
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    PI_SUBAGENT: "1",
    PI_SUBAGENT_DEPTH: String(depth),
    PI_RECURSION_DEPTH_HEADER: `Depth: ${depth}/10`,
    ...(options.env ?? {}),
  };

  if (options.parentRunId) {
    env.PI_PARENT_RUN_ID = options.parentRunId;
  }

  if (agent.name) {
    env.PI_AGENT_NAME = agent.name;
  }

  // The permission system forwards the child's approval prompts to this session id. Without it
  // every approval-gated tool call inside the subagent is denied instead of asked.
  const parentSession =
    options.env?.PI_SUBAGENT_PARENT_SESSION ?? options.sessionId ?? process.env.PI_SESSION_ID;
  if (parentSession) {
    env.PI_SUBAGENT_PARENT_SESSION = parentSession;
  }

  return env;
}
