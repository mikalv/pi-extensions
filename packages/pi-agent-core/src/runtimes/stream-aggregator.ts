import type { ToolCallRecord } from "../types.js";

export interface ParsedStreamResult {
  output: string;
  turns: number;
  tokens: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    total: number;
  };
  toolCalls?: ToolCallRecord[];
  verdict?: string;
  error?: string;
}

/** Text of an assistant message, excluding thinking blocks. */
export function assistantText(message: unknown): string | undefined {
  if (!message || typeof message !== "object") return undefined;
  const record = message as Record<string, unknown>;
  if (record.role !== "assistant") return undefined;
  if (typeof record.content === "string") {
    return record.content.trim() || undefined;
  }
  if (!Array.isArray(record.content)) return undefined;

  const text = record.content
    .filter(
      (part): part is Record<string, unknown> =>
        typeof part === "object" && part !== null && (part as Record<string, unknown>).type === "text"
    )
    .map((part) => String(part.text ?? ""))
    .join("")
    .trim();
  return text || undefined;
}

/**
 * Accumulates a run's result from pi's event stream.
 *
 * Kept separate from any one transport so the print-mode parser and the RPC runner agree on what an
 * event means; two copies of this drifted apart is how a run's turns and tokens end up wrong.
 */
export class StreamAggregator {
  private output = "";
  private turns = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private cacheRead = 0;
  private cacheWrite = 0;
  private readonly toolCalls: ToolCallRecord[] = [];
  private readonly toolCallsById = new Map<string, ToolCallRecord>();
  private structured = false;
  private error?: string;
  private verdict?: string;

  /** True once any line parsed as a JSON event, which suppresses plain-text collection. */
  get isStructured(): boolean {
    return this.structured;
  }

  handleEvent(ev: Record<string, unknown>): void {
    this.structured = true;

    if (ev.type === "turn_start" || ev.type === "turn") {
      this.turns = typeof ev.turn === "number" ? ev.turn : this.turns + 1;
    } else if (ev.type === "message_end" || ev.type === "turn_end") {
      // pi's real protocol: the assistant message and its usage arrive under `message`.
      const text = assistantText(ev.message);
      if (text) {
        this.output = text;
      }
      const message = ev.message as Record<string, unknown> | undefined;
      const usage = message?.usage;
      if (usage && typeof usage === "object") {
        const u = usage as Record<string, number>;
        if (typeof u.input === "number") this.inputTokens = u.input;
        if (typeof u.output === "number") this.outputTokens = u.output;
        if (typeof u.cacheRead === "number") this.cacheRead = u.cacheRead;
        if (typeof u.cacheWrite === "number") this.cacheWrite = u.cacheWrite;
      }
    } else if (ev.type === "agent_end") {
      if (Array.isArray(ev.messages)) {
        for (const message of ev.messages) {
          const text = assistantText(message);
          if (text) this.output = text;
        }
      }
    } else if (ev.type === "tool_execution_start") {
      const call: ToolCallRecord = {
        tool: String(ev.toolName ?? "unknown"),
        args: ev.args,
        timestamp: Date.now(),
      };
      this.toolCalls.push(call);
      if (typeof ev.toolCallId === "string") {
        this.toolCallsById.set(ev.toolCallId, call);
      }
    } else if (ev.type === "tool_execution_end") {
      const call =
        typeof ev.toolCallId === "string" ? this.toolCallsById.get(ev.toolCallId) : undefined;
      if (call) {
        call.result = ev.result;
      } else {
        this.toolCalls.push({
          tool: String(ev.toolName ?? "unknown"),
          result: ev.result,
          timestamp: Date.now(),
        });
      }
    } else if (ev.type === "message" || ev.type === "assistant") {
      const content = typeof ev.content === "string" ? ev.content : "";
      if (content) {
        this.output = content;
      }
    } else if (ev.type === "tool_call" || ev.type === "tool") {
      this.toolCalls.push({
        tool: String(ev.tool ?? "unknown"),
        args: ev.args,
        result: ev.result,
        timestamp: Date.now(),
      });
    } else if (ev.type === "done" || ev.type === "finish") {
      if (typeof ev.output === "string") {
        this.output = ev.output;
      }
      if (typeof ev.turns === "number") {
        this.turns = ev.turns;
      }
      if (ev.usage && typeof ev.usage === "object") {
        const u = ev.usage as Record<string, unknown>;
        this.inputTokens =
          typeof u.input === "number"
            ? u.input
            : typeof u.input_tokens === "number"
              ? u.input_tokens
              : this.inputTokens;
        this.outputTokens =
          typeof u.output === "number"
            ? u.output
            : typeof u.output_tokens === "number"
              ? u.output_tokens
              : this.outputTokens;
        this.cacheRead = typeof u.cacheRead === "number" ? u.cacheRead : this.cacheRead;
        this.cacheWrite = typeof u.cacheWrite === "number" ? u.cacheWrite : this.cacheWrite;
      }
      if (typeof ev.verdict === "string") {
        this.verdict = ev.verdict;
      }
    } else if (ev.type === "error") {
      this.error = String(ev.message ?? ev.error ?? "Subprocess error");
    }
  }

  /** A line that was not JSON. Only collected while nothing structured has been seen. */
  handleText(line: string): void {
    if (!this.structured) {
      this.output = this.output ? `${this.output}\n${line}` : line;
    }
  }

  /**
   * @param raw Whole stream, when the caller has it, used only for the empty-output fallbacks.
   */
  result(raw = ""): ParsedStreamResult {
    const total = this.inputTokens + this.outputTokens;
    return {
      output: this.output || raw.trim(),
      turns: Math.max(1, this.turns),
      tokens: {
        input: this.inputTokens,
        output: this.outputTokens,
        cacheRead: this.cacheRead,
        cacheWrite: this.cacheWrite,
        total: total || Math.ceil((this.output.length || raw.length) / 4),
      },
      toolCalls: this.toolCalls.length > 0 ? this.toolCalls : undefined,
      verdict: this.verdict,
      error: this.error,
    };
  }
}

/**
 * Splits a byte stream into whole JSONL events. Chunk boundaries fall wherever the pipe happens to
 * flush, so a line can straddle two chunks and must be buffered until its newline arrives.
 */
export class JsonLineStream {
  private buffer = "";

  constructor(
    private readonly onEvent: (ev: Record<string, unknown>) => void,
    private readonly onText?: (line: string) => void,
  ) {}

  push(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) {
        try {
          const ev = JSON.parse(line) as unknown;
          if (typeof ev === "object" && ev !== null) {
            this.onEvent(ev as Record<string, unknown>);
          }
        } catch {
          this.onText?.(line);
        }
      }
      index = this.buffer.indexOf("\n");
    }
  }
}
