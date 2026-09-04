import { constants as fsConstants } from "node:fs";
import { type FileHandle, mkdir, open, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * O_NOFOLLOW refuses to open a symlink. Without it a child process that plants a symlink in the
 * output directory could redirect the parent's writes onto an arbitrary file. Not available on
 * Windows, where the sandboxed-child attack vector does not apply.
 */
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

/** Ceiling for one run's output file. Past this the writer drops chunks and records a marker. */
export const MAX_TASK_OUTPUT_BYTES = 64 * 1024 * 1024;

const TRUNCATION_MARKER = `\n[output truncated: exceeded ${MAX_TASK_OUTPUT_BYTES / (1024 * 1024)}MB cap]\n`;

/** Temp rather than ~/.pi so abandoned run output is reclaimed by the OS instead of accumulating. */
export function getTaskOutputDir(): string {
  return join(tmpdir(), "pi-subagent-output");
}

export function getTaskOutputPath(runId: string, dir: string = getTaskOutputDir()): string {
  return join(dir, `${runId}.output`);
}

/** Upper bound on a single delta read, so a viewer cannot pull a huge transcript into memory. */
const MAX_DELTA_BYTES = 1024 * 1024;

/**
 * Reads whatever was appended to a transcript since the given byte offset.
 *
 * Readers keep the returned offset and ask again, so watching a live run costs the new bytes rather
 * than a re-read of the whole file.
 */
export async function readTaskOutputDelta(
  path: string,
  fromOffset: number,
  maxBytes: number = MAX_DELTA_BYTES,
): Promise<{ content: string; newOffset: number }> {
  let handle: FileHandle | undefined;
  try {
    const size = (await stat(path)).size;
    // A truncated or replaced file would otherwise leave the reader stuck past the end.
    const start = fromOffset > size ? 0 : fromOffset;
    const length = Math.min(size - start, maxBytes);
    if (length <= 0) {
      return { content: "", newOffset: start };
    }

    handle = await open(path, "r");
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, start);
    return { content: buffer.subarray(0, bytesRead).toString("utf8"), newOffset: start + bytesRead };
  } catch {
    // A run that has not written anything yet, or a transcript that was cleaned up.
    return { content: "", newOffset: fromOffset };
  } finally {
    await handle?.close();
  }
}

/**
 * Append-only writer for a single run's output.
 *
 * The child's stdout is written here as it arrives so the transcript survives a crash, a kill, or a
 * parse failure, and so the parent never has to hold the whole stream in memory to show it later.
 */
export class TaskOutputWriter {
  readonly path: string;
  private handle: FileHandle | null = null;
  private queue: string[] = [];
  private draining: Promise<void> | null = null;
  private bytes = 0;
  private capped = false;
  private closed = false;

  constructor(
    path: string,
    private readonly maxBytes: number = MAX_TASK_OUTPUT_BYTES,
  ) {
    this.path = path;
  }

  /** Creates the file up front, so a notification can reference the path even for a silent run. */
  async init(): Promise<void> {
    await this.ensureHandle();
  }

  append(chunk: string): void {
    if (this.closed || this.capped || !chunk) return;

    this.bytes += Buffer.byteLength(chunk, "utf8");
    if (this.bytes > this.maxBytes) {
      this.capped = true;
      this.queue.push(TRUNCATION_MARKER);
    } else {
      this.queue.push(chunk);
    }
    this.schedule();
  }

  async flush(): Promise<void> {
    while (this.draining || this.queue.length > 0) {
      if (!this.draining) this.schedule();
      await this.draining;
    }
  }

  async close(): Promise<void> {
    await this.flush();
    this.closed = true;
    const handle = this.handle;
    this.handle = null;
    await handle?.close();
  }

  private schedule(): void {
    if (this.draining) return;
    this.draining = this.drain().finally(() => {
      this.draining = null;
    });
  }

  private async drain(): Promise<void> {
    try {
      const handle = await this.ensureHandle();
      while (this.queue.length > 0) {
        await handle.write(this.queue.splice(0, this.queue.length).join(""));
      }
    } catch {
      // A run must not fail because its transcript could not be persisted. Drop the backlog so a
      // broken path (unwritable dir, symlinked file) cannot wedge the writer in a retry loop.
      this.queue.length = 0;
      this.closed = true;
    }
  }

  private async ensureHandle(): Promise<FileHandle> {
    if (!this.handle) {
      await mkdir(dirname(this.path), { recursive: true });
      this.handle = await open(
        this.path,
        process.platform === "win32"
          ? "a"
          : fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | O_NOFOLLOW,
        0o600,
      );
    }
    return this.handle;
  }
}
