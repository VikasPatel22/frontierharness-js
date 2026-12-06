/** Subprocess execution manager with timeouts, output sanitization, background tasks, and Docker sandboxing. */

import { ChildProcess, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { formatObservation } from "./context.js";
import { TaskHandle, ToolResult } from "./types.js";

function killProcessTree(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", timeout: 3000 });
      return;
    } catch {
      // fall through
    }
  } else {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // fall through
    }
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // ignore if already exited
  }
}

function summarizeCommandFailure(exitCode: number, rawOutput: string): string {
  const lines = rawOutput
    .split(/\r?\n/)
    .map((ln) => ln.trim())
    .filter((ln) => ln.length > 0 && ln !== "[STDERR]");
  if (lines.length === 0) {
    return `Exit code ${exitCode}`;
  }
  const highlights = lines.filter((ln) =>
    /Error|Exception|FAILED|FAIL:|AssertionError|not ok/i.test(ln),
  );
  const tail = (highlights.length > 0 ? highlights : lines).slice(-2).join(" | ").slice(0, 160);
  return `Exit code ${exitCode}: ${tail}`;
}

export interface DockerSandboxOptions {
  image?: string;
  workspaceDir?: string;
  containerWorkspace?: string;
  networkDisabled?: boolean;
  memoryLimit?: string;
  cpuQuota?: number;
}

/** Executes commands inside an isolated Docker container with strict resource boundaries. */
export class DockerSandbox {
  readonly image: string;
  readonly workspaceDir: string;
  readonly containerWorkspace: string;
  readonly networkDisabled: boolean;
  readonly memoryLimit: string;
  readonly cpuQuota: number;

  constructor(options: DockerSandboxOptions = {}) {
    this.image = options.image ?? "node:22-alpine";
    this.workspaceDir = options.workspaceDir ?? process.cwd();
    this.containerWorkspace = options.containerWorkspace ?? "/workspace";
    this.networkDisabled = options.networkDisabled ?? true;
    this.memoryLimit = options.memoryLimit ?? "1g";
    this.cpuQuota = options.cpuQuota ?? 1.0;
  }

  /** Check whether Docker CLI and daemon are operational. */
  static isAvailable(): boolean {
    try {
      const res = spawnSync("docker", ["info"], { stdio: "ignore", timeout: 3000 });
      return res.status === 0;
    } catch {
      return false;
    }
  }

  /** Construct the `docker run` CLI arguments for a sandboxed command. */
  buildDockerCommand(command: string, env?: Record<string, string>): string[] {
    const hostWorkspace = path.resolve(this.workspaceDir).replace(/\\/g, "/");
    const args = [
      "run", "--rm",
      "-v", `${hostWorkspace}:${this.containerWorkspace}:rw`,
      "-w", this.containerWorkspace,
    ];

    if (this.networkDisabled) args.push("--network", "none");
    if (this.memoryLimit) args.push("-m", this.memoryLimit);
    if (this.cpuQuota) args.push(`--cpus=${this.cpuQuota}`);

    if (env) {
      for (const [k, v] of Object.entries(env)) {
        args.push("-e", `${k}=${v}`);
      }
    }

    args.push(this.image, "/bin/sh", "-c", command);
    return args;
  }
}

export interface RunCommandOptions {
  cwd?: string;
  timeoutSeconds?: number;
  env?: Record<string, string>;
  maxLines?: number;
  maxBytes?: number;
  callId?: string;
  useDocker?: boolean;
}

/** Subprocess execution manager with bounded output, background handles, and optional Docker sandboxing. */
export class SubprocessManager {
  readonly defaultCwd: string;
  readonly dockerSandbox?: DockerSandbox;
  readonly useDocker: boolean;
  private readonly processes = new Map<string, ChildProcess>();
  private readonly handles = new Map<string, TaskHandle>();

  constructor(options: { defaultCwd?: string; dockerSandbox?: DockerSandbox; useDocker?: boolean } = {}) {
    this.defaultCwd = options.defaultCwd ?? process.cwd();
    this.dockerSandbox = options.dockerSandbox;
    this.useDocker = options.useDocker ?? false;
  }

  /** Execute a command synchronously with timeout protection and ANSI/size bounded output. */
  runCommand(command: string, options: RunCommandOptions = {}): ToolResult {
    const cid = options.callId ?? crypto.randomUUID().slice(0, 8);
    const effectiveCwd = options.cwd ?? this.defaultCwd;
    const timeoutSeconds = options.timeoutSeconds ?? 30;
    const maxLines = options.maxLines ?? 400;
    const maxBytes = options.maxBytes ?? 65536;
    const shouldUseDocker = options.useDocker ?? this.useDocker;
    const startMs = performance.now();

    if (shouldUseDocker) {
      const sandbox = this.dockerSandbox ?? new DockerSandbox({ workspaceDir: effectiveCwd });
      if (!DockerSandbox.isAvailable()) {
        return {
          callId: cid,
          toolName: "run_command",
          success: false,
          output: "",
          error: "Docker sandbox requested, but Docker is not installed or daemon is not running.",
          durationMs: 0,
          metadata: { sandbox: "docker", status: "unavailable" },
        };
      }

      const dockerArgs = sandbox.buildDockerCommand(command, options.env);
      const proc = spawnSync("docker", dockerArgs, {
        encoding: "utf8",
        timeout: timeoutSeconds * 1000,
      });
      const durationMs = performance.now() - startMs;

      if ((proc.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
        return {
          callId: cid,
          toolName: "run_command",
          success: false,
          output: "[Docker container execution timed out]",
          error: `Container execution timed out after ${timeoutSeconds} seconds`,
          durationMs,
          metadata: { command, sandbox: "docker" },
        };
      }

      const raw = proc.stderr ? `${proc.stdout ?? ""}\n[STDERR]\n${proc.stderr}`.trim() : (proc.stdout ?? "");
      const ok = proc.status === 0 && !proc.error;
      return {
        callId: cid,
        toolName: "run_command",
        success: ok,
        output: formatObservation(raw, { maxLines, maxBytes }),
        error: ok ? null : proc.error?.message ?? `Container exit code ${proc.status ?? 1}`,
        durationMs,
        metadata: { command, exit_code: proc.status, sandbox: "docker", image: sandbox.image },
      };
    }

    const mergedEnv = options.env ? { ...process.env, ...options.env } : process.env;
    const proc = spawnSync(command, {
      cwd: effectiveCwd,
      shell: true,
      encoding: "utf8",
      timeout: timeoutSeconds * 1000,
      env: mergedEnv,
    });
    const durationMs = performance.now() - startMs;

    const stdout = proc.stdout ?? "";
    const stderr = proc.stderr ?? "";
    const combined = stderr ? (stdout ? `${stdout}\n[STDERR]\n${stderr}` : stderr) : stdout;
    const formatted = formatObservation(combined, { maxLines, maxBytes });

    if ((proc.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
      return {
        callId: cid,
        toolName: "run_command",
        success: false,
        output: formatted,
        error: `Command timed out after ${timeoutSeconds} seconds`,
        durationMs,
        metadata: { command, timeout_seconds: timeoutSeconds, cwd: effectiveCwd, sandbox: "native" },
      };
    }

    const success = proc.status === 0 && !proc.error;
    return {
      callId: cid,
      toolName: "run_command",
      success,
      output: formatted,
      error: success ? null : (proc.error?.message ?? summarizeCommandFailure(proc.status ?? 1, combined)),
      durationMs,
      metadata: { command, exit_code: proc.status, cwd: effectiveCwd, sandbox: "native" },
    };
  }

  /** Spawn a non-blocking background process task. */
  startBackground(command: string, options: { cwd?: string; env?: Record<string, string> } = {}): TaskHandle {
    const effectiveCwd = options.cwd ?? this.defaultCwd;
    const mergedEnv = options.env ? { ...process.env, ...options.env } : process.env;
    const taskId = `task_${crypto.randomUUID().slice(0, 8)}`;
    const startedAt = Date.now() / 1000;

    const child = spawn(command, {
      cwd: effectiveCwd,
      shell: true,
      detached: process.platform !== "win32",
      env: mergedEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const handle: TaskHandle = {
      taskId,
      command,
      pid: child.pid ?? null,
      startedAt,
      status: "running",
      exitCode: null,
      durationMs: 0,
    };

    child.on("close", (code, signal) => {
      if (handle.status !== "killed") {
        handle.exitCode = code ?? (signal ? -9 : 1);
        handle.status = code === 0 ? "completed" : "failed";
      }
      handle.durationMs = (Date.now() / 1000 - handle.startedAt) * 1000;
    });

    this.processes.set(taskId, child);
    this.handles.set(taskId, handle);
    return handle;
  }

  /** Poll current status of a background task. */
  getTaskStatus(taskId: string): TaskHandle | null {
    return this.handles.get(taskId) ?? null;
  }

  /** Terminate a running background task. */
  killTask(taskId: string): boolean {
    const proc = this.processes.get(taskId);
    const handle = this.handles.get(taskId);
    if (!proc || !handle) return false;
    if (handle.status !== "running") return false;

    handle.status = "killed";
    handle.exitCode = -9;
    handle.durationMs = (Date.now() / 1000 - handle.startedAt) * 1000;
    killProcessTree(proc.pid);
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore if already exited
    }
    return true;
  }

  /** List all managed background tasks. */
  listTasks(): TaskHandle[] {
    return Array.from(this.handles.values());
  }
}
