/** Adaptive orchestrator with specialized subagent triad and self-healing error recovery. */

import { CheckpointManager } from "./checkpoint.js";
import { ToolEngine } from "./engine.js";
import { PlanRenderer } from "./interactive.js";
import { SessionManager } from "./session.js";
import { ToolResult } from "./types.js";
import { VerificationGate, VerificationReport } from "./verifier.js";

export interface SubagentRole {
  name: string;
  allowedTools: Set<string>;
  description: string;
}

export const ROLES: Record<string, SubagentRole> = {
  explorer: {
    name: "explorer",
    allowedTools: new Set(["read_file", "list_dir"]),
    description: "Read-only codebase exploration, file reading, and directory survey.",
  },
  implementer: {
    name: "implementer",
    allowedTools: new Set(["read_file", "list_dir", "edit_file", "write_file", "run_command"]),
    description: "Surgical diffing, code implementation, and environment manipulation.",
  },
  verifier: {
    name: "verifier",
    allowedTools: new Set(["read_file", "list_dir", "run_command"]),
    description: "Syntax auditing, test suite execution, and diff verification.",
  },
};

export type PlanStepStatus = "pending" | "in_progress" | "done" | "failed" | "skipped";

export interface PlanStep {
  stepId: number;
  title: string;
  role: string;
  status: PlanStepStatus;
  result?: string | null;
  diagnostics?: string | null;
}

/** Coordinates the Explorer -> Implementer -> Verifier triad with RBAC, session traces, and self-healing recovery. */
export class AdaptiveOrchestrator {
  readonly engine: ToolEngine;
  readonly session: SessionManager;
  readonly verifier: VerificationGate;
  readonly checkpointMgr: CheckpointManager;
  readonly maxRecoveryAttempts: number;
  plan: PlanStep[] = [];
  currentStepIndex = 0;
  activeRole = "implementer";

  constructor(options: {
    engine: ToolEngine;
    session?: SessionManager;
    verifier?: VerificationGate;
    checkpointManager?: CheckpointManager;
    maxRecoveryAttempts?: number;
  }) {
    this.engine = options.engine;
    this.session = options.session ?? new SessionManager();
    this.verifier = options.verifier ?? new VerificationGate({ processManager: this.engine.proc });
    this.checkpointMgr = options.checkpointManager ?? new CheckpointManager({ sessionId: this.session.sessionId });
    this.engine.checkpointManager = this.checkpointMgr;
    this.maxRecoveryAttempts = options.maxRecoveryAttempts ?? 3;
  }

  /** Initialize or replace the execution plan. */
  setPlan(steps: Array<{ title: string; role?: string }>): PlanStep[] {
    this.plan = steps.map((s, idx) => ({
      stepId: idx + 1,
      title: s.title,
      role: s.role ?? "implementer",
      status: "pending",
    }));
    this.currentStepIndex = 0;
    this.session.appendEvent("plan_initialized", { steps: this.plan });
    return [...this.plan];
  }

  /** Execute a tool while enforcing the subagent role's RBAC boundary. */
  executeAsRole(role: string, toolName: string, args: Record<string, unknown> = {}): ToolResult {
    const roleDef = ROLES[role.toLowerCase()];
    if (!roleDef) {
      throw new Error(`Unknown subagent role: '${role}'. Valid: ${Object.keys(ROLES).join(", ")}`);
    }

    if (!roleDef.allowedTools.has(toolName)) {
      const allowedList = Array.from(roleDef.allowedTools).sort();
      this.session.appendEvent("role_violation", { role, tool: toolName });
      return {
        callId: "rbac_denial",
        toolName,
        success: false,
        output: "",
        error: `Security violation: Subagent '${role}' is not permitted to call '${toolName}'. Allowed tools: ${allowedList.join(", ")}`,
        durationMs: 0,
        metadata: {},
      };
    }

    this.checkpointMgr.createCheckpoint(`${role}_${toolName}`, this.session.events.length);
    this.session.appendEvent("tool_call", { role, name: toolName, args });

    const result = this.engine.execute(toolName, args);
    const meta = { ...result.metadata };
    if (typeof args.path === "string") meta.path = args.path;

    this.session.appendEvent("tool_result", {
      role,
      tool_name: toolName,
      args,
      success: result.success,
      output: result.output,
      error: result.error,
      duration_ms: result.durationMs,
      metadata: meta,
    });

    return result;
  }

  /** Run verification across modified files; injects a self-healing step into the plan on failure. */
  verifyAndHeal(testCommand?: string, cwd?: string): VerificationReport {
    const report = this.verifier.verifyChange(this.session.modifiedFiles, testCommand, cwd);
    this.session.appendEvent("verification_report", { ...report });

    if (!report.passed) {
      const preview = (report.diagnostics ?? "verification failure").slice(0, 60);
      const recoveryStep: PlanStep = {
        stepId: this.plan.length + 1,
        title: `Self-healing: Fix failures detected by verification gate (${preview}...)`,
        role: "implementer",
        status: "pending",
        diagnostics: report.diagnostics,
      };
      this.plan.push(recoveryStep);
      this.session.appendEvent("plan_recovery_injected", { ...recoveryStep });
    }

    return report;
  }

  renderPlan(currentAction = "In progress", thoughtSummary?: string): string {
    return PlanRenderer.render(this.plan, currentAction, thoughtSummary);
  }
}
