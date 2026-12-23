import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { StringDecoder } from "node:string_decoder";

export class ProcessExecutionError extends Error {
  constructor(message: string, readonly timedOut: boolean, readonly exitCode: number | null) { super(message); }
}

export interface ProcessOptions {
  /** Controller-owned working directory. Untrusted project code still runs only in containers. */
  cwd?: string;
  signal?: AbortSignal; timeoutMs?: number; maxBytes?: number; stdin?: string;
  stdoutFile?: string; env?: Record<string, string>; label?: string;
  stdinFile?: string;
  stderrFile?: string;
  onStderrLine?: (line: string) => void;
}
export function childEnvironment(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "Path", "PATHEXT", "SystemRoot", "WINDIR", "TEMP", "TMP", "USERPROFILE", "ProgramData", "ProgramFiles"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}
export async function runProcess(executable: string, args: string[], options: ProcessOptions = {}): Promise<string> {
  const label = options.label ?? "Внешний процесс";
  const timeoutMs = options.timeoutMs ?? 120_000;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd: options.cwd ?? tmpdir(), shell: false, windowsHide: true,
      env: childEnvironment(options.env), signal, stdio: ["pipe", "pipe", "pipe"] });
    const file = options.stdoutFile ? createWriteStream(options.stdoutFile, { flags: "wx", mode: 0o600 }) : undefined;
    const chunks: Buffer[] = [];
    const diagnostic = options.stderrFile ? createWriteStream(options.stderrFile, { flags: "w", mode: 0o600 }) : undefined;
    let stdoutSize = 0, stderrSize = 0, failure: Error | undefined;
    const decoder = new StringDecoder("utf8"); let pending = "";
    const fail = (message: string) => { failure ??= new Error(`${label}: ${message}`); child.kill("SIGKILL"); };
    child.stdout.on("data", (data: Buffer) => {
      stdoutSize += data.length;
      if (stdoutSize > (options.maxBytes ?? 2 * 1024 * 1024)) { fail("превышен лимит вывода."); return; }
      if (file) { if (!file.write(data)) { child.stdout.pause(); file.once("drain", () => child.stdout.resume()); } }
      else chunks.push(data);
    });
    child.stderr.on("data", (data: Buffer) => {
      stderrSize += data.length;
      if (stderrSize > 2 * 1024 * 1024) { fail("превышен лимит журнала."); return; }
      if (options.onStderrLine) {
        pending += decoder.write(data);
        const lines = pending.split("\n"); pending = lines.pop()!.slice(-4096);
        for (const line of lines) options.onStderrLine(line.slice(0, 4096));
      }
      if (diagnostic && !diagnostic.write(data)) { child.stderr.pause(); diagnostic.once("drain", () => child.stderr.resume()); }
    });
    file?.on("error", () => fail("не удалось сохранить артефакт."));
    diagnostic?.on("error", () => fail("не удалось сохранить журнал."));
    child.stdin.on("error", () => {});
    if (options.stdinFile) {
      const input = createReadStream(options.stdinFile);
      input.on("error", () => fail("не удалось прочитать входной файл."));
      input.pipe(child.stdin);
      child.once("close", () => input.destroy());
    } else child.stdin.end(options.stdin);
    child.on("error", () => { if (!signal.aborted) failure ??= new Error(`${label}: процесс недоступен.`); });
    child.on("close", (code) => {
      const finish = async () => {
        if (diagnostic) await new Promise<void>((done) => { if (diagnostic.destroyed) done(); else diagnostic.end(done); });
        const timedOut = signal.aborted && !options.signal?.aborted;
        if (failure || code !== 0 || signal.aborted) {
          const reason = timedOut ? `превышено время выполнения (${Math.ceil(timeoutMs / 1000)} с)` : signal.aborted ? "процесс отменён" : `код завершения ${code}`;
          reject(failure ?? new ProcessExecutionError(`${label}: ${reason}.`, timedOut, code));
        }
        else resolve(Buffer.concat(chunks).toString("utf8").trim());
      };
      if (file) file.end(finish); else finish();
    });
  });
}
