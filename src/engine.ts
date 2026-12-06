/** Unified tool execution engine with workspace isolation, telemetry, checkpoints, and optional governor/grounding plugins. */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CheckpointManager } from "./checkpoint.js";
import { HarnessError } from "./exceptions.js";
import { SafeFilesystem } from "./filesystem.js";
import { ApprovalGate } from "./interactive.js";
import { DockerSandbox, SubprocessManager } from "./process.js";
import { RegisterableToolEngine, SkillManager } from "./skills.js";
import { ExecutionMetrics, ToolResult } from "./types.js";

export interface LoopGovernorLike {
  recordStep(fingerprint: string): boolean;
}

export interface GroundingVerifierLike {
  verify(sources: string | string[], response: string): { isGrounded: boolean };
}

export interface ToolEngineOptions {
  workspaceRoots?: string[];
  defaultCwd?: string;
  dockerSandbox?: DockerSandbox;
  useDocker?: boolean;
  loopGovernor?: LoopGovernorLike;
  groundingVerifier?: GroundingVerifierLike;
  approvalGate?: ApprovalGate;
  checkpointManager?: CheckpointManager;
  skillManager?: SkillManager;
}

export type ToolHandler = (args: Record<string, unknown>) => unknown;

/** Production-grade agent harness execution engine. */
export class ToolEngine implements RegisterableToolEngine {
  readonly fs: SafeFilesystem;
  readonly proc: SubprocessManager;
  readonly metrics: ExecutionMetrics;
  readonly approvalGate?: ApprovalGate;
  checkpointManager?: CheckpointManager;
  readonly skillManager?: SkillManager;
  readonly loopGovernor?: LoopGovernorLike;
  readonly groundingVerifier?: GroundingVerifierLike;

  private readonly customTools = new Map<string, ToolHandler>();
  private readonly toolDescriptions = new Map<string, string>();
  private readonly history: ToolResult[] = [];

  constructor(options: ToolEngineOptions = {}) {
    const roots = options.workspaceRoots && options.workspaceRoots.length > 0
      ? options.workspaceRoots
      : [process.cwd()];
    this.fs = new SafeFilesystem(roots);
    this.proc = new SubprocessManager({
      defaultCwd: options.defaultCwd ?? roots[0],
      dockerSandbox: options.dockerSandbox,
      useDocker: options.useDocker,
    });
    this.metrics = new ExecutionMetrics();
    this.approvalGate = options.approvalGate;
    this.checkpointManager = options.checkpointManager;
    this.skillManager = options.skillManager;
    this.loopGovernor = options.loopGovernor;
    this.groundingVerifier = options.groundingVerifier;

    this.registerBuiltins();

    if (this.skillManager) {
      this.skillManager.registerToolsToEngine(this);
    }
  }

  private registerBuiltins(): void {
    this.registerTool("read_file", (a) => this.toolReadFile(a), "Read slice of a file bounded by lines or bytes.");
    this.registerTool("edit_file", (a) => this.toolEditFile(a), "Perform exact-match surgical string replacement.");
    this.registerTool("write_file", (a) => this.toolWriteFile(a), "Create or overwrite a file with atomic commit.");
    this.registerTool("list_dir", (a) => this.toolListDir(a), "List entries in a validated workspace directory.");
    this.registerTool("run_command", (a) => this.toolRunCommand(a), "Execute shell command with timeout and context truncation.");
    this.registerTool("start_background", (a) => {
      const rawCwd = a.cwd ? String(a.cwd) : undefined;
      const validatedCwd = rawCwd ? this.fs.resolveAndValidateDir(rawCwd) : undefined;
      return this.proc.startBackground(String(a.command ?? ""), { cwd: validatedCwd });
    }, "Start non-blocking background command task.");
    this.registerTool("get_task_status", (a) => this.proc.getTaskStatus(String(a.task_id ?? a.taskId ?? "")), "Get status and exit code of a background task.");
    this.registerTool("kill_task", (a) => this.proc.killTask(String(a.task_id ?? a.taskId ?? "")), "Terminate a running background task.");
    this.registerTool("list_tasks", () => this.proc.listTasks(), "List all active and completed background tasks.");
    this.registerTool("revert_checkpoint", (a) => this.toolRevertCheckpoint(a), "Rewind files to previous checkpoint.");
    this.registerTool("list_checkpoints", () => this.checkpointManager?.listCheckpoints() ?? [], "List all available state checkpoints.");
  }

  registerTool(name: string, handler: ToolHandler, description = ""): void {
    this.customTools.set(name, handler);
    this.toolDescriptions.set(name, description);
  }

  getRegisteredTools(): Record<string, string> {
    return Object.fromEntries(this.toolDescriptions.entries());
  }

  listTools(): string[] {
    return Array.from(this.customTools.keys());
  }

  /** Execute a registered tool by name with telemetry and optional loop-governor protection. */
  execute(toolName: string, args: Record<string, unknown> = {}, callId?: string): ToolResult {
    const cid = callId ?? crypto.randomUUID().slice(0, 8);

    if (this.loopGovernor) {
      const sortedKeys = Object.keys(args).sort();
      const fingerprint = `${toolName}:${JSON.stringify(args, sortedKeys)}`;
      try {
        const allowed = this.loopGovernor.recordStep(fingerprint);
        if (!allowed) {
          const tripped: ToolResult = {
            callId: cid,
            toolName,
            success: false,
            output: "",
            error: "Action aborted: loop-governor circuit breaker tripped due to repetitive thrashing.",
            durationMs: 0,
            metadata: {},
          };
          this.metrics.record(0, false);
          this.history.push(tripped);
          return tripped;
        }
      } catch {
        // fail-open if custom governor throws unexpectedly
      }
    }

    const handler = this.customTools.get(toolName);
    if (!handler) {
      const missing: ToolResult = {
        callId: cid,
        toolName,
        success: false,
        output: "",
        error: `Unrecognized tool '${toolName}'. Available: ${this.listTools().join(", ")}`,
        durationMs: 0,
        metadata: {},
      };
      this.metrics.record(0, false);
      this.history.push(missing);
      return missing;
    }

    const startMs = performance.now();
    try {
      const raw = handler(args);
      const durationMs = performance.now() - startMs;

      let result: ToolResult;
      if (isToolResult(raw)) {
        result = { ...raw, durationMs };
      } else {
        result = {
          callId: cid,
          toolName,
          success: true,
          output: typeof raw === "string" ? raw : JSON.stringify(raw),
          error: null,
          durationMs,
          metadata: {},
        };
      }

      this.metrics.record(durationMs, result.success);
      this.history.push(result);
      return result;
    } catch (err) {
      const durationMs = performance.now() - startMs;
      const errName = err instanceof Error ? err.name : "Error";
      const errMsg = err instanceof Error ? err.message : String(err);
      const failed: ToolResult = {
        callId: cid,
        toolName,
        success: false,
        output: "",
        error: err instanceof HarnessError ? errMsg : `Unexpected ${errName}: ${errMsg}`,
        durationMs,
        metadata: { exception: errName },
      };
      this.metrics.record(durationMs, false);
      this.history.push(failed);
      return failed;
    }
  }

  getHistory(): ToolResult[] {
    return [...this.history];
  }

  private toolReadFile(args: Record<string, unknown>): string {
    const span = this.fs.readFile(String(args.path ?? ""), {
      startLine: (args.start_line ?? args.startLine) as number | undefined,
      endLine: (args.end_line ?? args.endLine) as number | undefined,
      byteOffset: (args.byte_offset ?? args.byteOffset) as number | undefined,
      maxBytes: (args.max_bytes ?? args.maxBytes) as number | undefined,
    });
    return span.content;
  }

  private toolEditFile(args: Record<string, unknown>): string {
    const filePath = String(args.path ?? "");
    const target = String(args.target ?? "");
    const replacement = String(args.replacement ?? "");
    const requireUnique = (args.require_unique ?? args.requireUnique ?? true) as boolean;

    const resolved = this.fs.resolveAndValidate(filePath);
    if (this.checkpointManager) {
      this.checkpointManager.recordPreMutation(resolved);
    }

    if (this.approvalGate) {
      const oldContent = this.fs.readFile(resolved).content;
      const newContent = oldContent.replace(target, replacement);
      const approved = this.approvalGate.requestFileEdit(resolved, oldContent, newContent, "Surgical string edit");
      if (!approved) throw new HarnessError(`Edit on '${filePath}' rejected by user.`);
    }

    const count = this.fs.editFile(resolved, target, replacement, requireUnique);
    return `Successfully replaced ${count} occurrence(s) in '${filePath}'.`;
  }

  private toolWriteFile(args: Record<string, unknown>): string {
    const filePath = String(args.path ?? "");
    const content = String(args.content ?? "");
    const overwrite = Boolean(args.overwrite ?? false);
    const append = Boolean(args.append ?? false);

    const resolved = this.fs.resolveAndValidate(filePath);
    if (this.checkpointManager) {
      this.checkpointManager.recordPreMutation(resolved);
    }

    if (this.approvalGate) {
      const oldContent = fs.existsSync(resolved) ? fs.readFileSync(resolved, "utf8") : "";
      const approved = this.approvalGate.requestFileEdit(resolved, oldContent, content, "Write file content");
      if (!approved) throw new HarnessError(`Write on '${filePath}' rejected by user.`);
    }

    const bytesWritten = this.fs.writeFile(resolved, content, { overwrite, append });
    return `Successfully wrote ${bytesWritten} bytes to '${filePath}'.`;
  }

  private toolListDir(args: Record<string, unknown>) {
    return this.fs.listDir(String(args.path ?? "."), {
      recursive: Boolean(args.recursive ?? false),
      maxEntries: (args.max_entries ?? args.maxEntries) as number | undefined,
    });
  }

  private toolRunCommand(args: Record<string, unknown>): ToolResult {
    const command = String(args.command ?? "");
    const rawCwd = args.cwd ? String(args.cwd) : undefined;
    const cwd = rawCwd ? this.fs.resolveAndValidateDir(rawCwd) : undefined;

    if (this.approvalGate) {
      const approved = this.approvalGate.requestCommand(command, cwd);
      if (!approved) {
        return {
          callId: "cmd_rejected",
          toolName: "run_command",
          success: false,
          output: "",
          error: `Command '${command}' rejected by user.`,
          durationMs: 0,
          metadata: {},
        };
      }
    }

    return this.proc.runCommand(command, {
      cwd,
      timeoutSeconds: (args.timeout_seconds ?? args.timeoutSeconds) as number | undefined,
      maxLines: (args.max_lines ?? args.maxLines) as number | undefined,
      maxBytes: (args.max_bytes ?? args.maxBytes) as number | undefined,
    });
  }

  private toolRevertCheckpoint(args: Record<string, unknown>) {
    if (!this.checkpointManager) {
      return { success: false, error: "No checkpoint manager configured." };
    }
    const id = (args.checkpoint_id ?? args.checkpointId) as string | undefined;
    return this.checkpointManager.revert(id);
  }
}

function isToolResult(v: unknown): v is ToolResult {
  return (
    typeof v === "object" &&
    v !== null &&
    "callId" in v &&
    "toolName" in v &&
    "success" in v &&
    "output" in v
  );
}
