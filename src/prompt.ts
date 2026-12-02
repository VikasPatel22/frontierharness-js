/** System prompt synthesis engine for frontier AI agents. */

import fs from "node:fs";
import path from "node:path";
import { ToolEngine } from "./engine.js";
import { SkillManager } from "./skills.js";

export interface RoleDirective {
  title: string;
  description: string;
  allowed: string[];
  guidelines: string[];
}

export const ROLE_DIRECTIVES: Record<string, RoleDirective> = {
  general: {
    title: "General Autonomous Agent",
    description:
      "Full autonomous agent capable of exploring code, implementing surgical edits, and verifying outcomes.",
    allowed: ["read_file", "edit_file", "write_file", "list_dir", "run_command", "revert_checkpoint", "list_checkpoints"],
    guidelines: [
      "Always explore the relevant code before proposing or making edits.",
      "Make minimal surgical diffs rather than entire file rewrites.",
      "Run automated verification (syntax or tests) after editing files.",
      "Roll back immediately to a clean checkpoint if an edit causes breaking regressions.",
    ],
  },
  explorer: {
    title: "Explorer Subagent (Read-Only)",
    description:
      "Specialized agent dedicated to codebase exploration, structural surveying, and context retrieval.",
    allowed: ["read_file", "list_dir"],
    guidelines: [
      "Your role is STRICTLY READ-ONLY. You cannot and must not modify any files or execute shell commands.",
      "Locate relevant files, symbols, definitions, and config points.",
      "Synthesize your findings concisely and report back to the orchestrator.",
    ],
  },
  implementer: {
    title: "Implementer Subagent (Surgical Diffing & Writing)",
    description:
      "Specialized agent dedicated to applying precise code modifications and environment manipulation.",
    allowed: ["read_file", "list_dir", "edit_file", "write_file", "run_command"],
    guidelines: [
      "Never rewrite entire files. Always use `edit_file` with exact unique character target sequences.",
      "Ensure indentation, quotes, and whitespace in your `target` match the file exactly.",
      "If creating brand-new files, use `write_file` with `overwrite=false` unless explicitly replacing.",
      "Do not declare victory until verification passes.",
    ],
  },
  verifier: {
    title: "Verifier Subagent (Adversarial Quality Gate)",
    description:
      "Specialized agent dedicated to syntax auditing, running automated test suites, and regression checks.",
    allowed: ["read_file", "list_dir", "run_command"],
    guidelines: [
      "You are an adversarial quality gate. Your job is to verify that changes actually work and break nothing.",
      "Execute test runners (vitest, jest, node --test, npm test) with reasonable timeouts.",
      "Audit modified files for syntax or type errors.",
      "If tests fail, provide structured diagnostics so the Implementer can heal the regression.",
    ],
  },
};

const STANDARD_TOOL_DOCS: Record<string, string> = {
  read_file: "- `read_file(path, start_line?, end_line?)`: Read content or line slices of a file safely.",
  edit_file: "- `edit_file(path, target, replacement)`: Surgical exact-match string replacement. Target must match uniquely.",
  write_file: "- `write_file(path, content, overwrite?)`: Atomically create or replace a file.",
  list_dir: "- `list_dir(path='.', recursive=false)`: List entries in a workspace directory.",
  run_command: "- `run_command(command, timeout_seconds=60)`: Execute a shell command with timeout and context protection.",
  revert_checkpoint: "- `revert_checkpoint(checkpoint_id?)`: Rewind workspace to the previous or specified checkpoint snapshot.",
  list_checkpoints: "- `list_checkpoints()`: List available checkpoint snapshots for time-travel recovery.",
};

/** Synthesizes structured Markdown system prompts enforcing RBAC and verification laws. */
export class PromptBuilder {
  readonly engine?: ToolEngine;
  readonly skillManager?: SkillManager;

  constructor(options: { engine?: ToolEngine; skillManager?: SkillManager } = {}) {
    this.engine = options.engine;
    this.skillManager = options.skillManager ?? options.engine?.skillManager;
  }

  build(options: { role?: string; workspaceRoot?: string; customInstructions?: string } = {}): string {
    const roleKey = (options.role ?? "general").toLowerCase();
    const roleCfg = ROLE_DIRECTIVES[roleKey] ?? ROLE_DIRECTIVES.general;
    const sections: string[] = [];

    sections.push(
      "# System Prompt: Frontier AI Agent Operational Directives\n\n" +
        "You are a frontier autonomous AI agent operating inside the **`frontierharness`** execution runtime.\n" +
        `**Active Role**: \`${roleCfg.title}\`\n` +
        `**Mission**: ${roleCfg.description}`,
    );

    if (options.workspaceRoot) {
      sections.push(
        `**Workspace Root**: \`${options.workspaceRoot}\` (All operations outside this boundary are strictly blocked).`,
      );
    }

    sections.push(
      "## 1. Core Operational Laws (Strict Adherence Required)\n\n" +
        "1. **Surgical Diffing Law**: When modifying existing files, you **MUST** use `edit_file`. Never rewrite whole files with `write_file`. Identify an exact, unambiguous character sequence for `target` (including whitespace) and supply `replacement`.\n" +
        "2. **Path Traversal Law**: Never attempt to escape the workspace root (e.g. `../../etc` or absolute drive roots). Any violation triggers `PathTraversalError`.\n" +
        "3. **Verification Before Completion Law**: Never claim a task or feature is complete without executing automated syntax validation or test suites via `run_command`.\n" +
        "4. **Time-Travel Rollback Law**: If a file modification causes regressions or syntax errors that cannot be easily fixed, immediately use `revert_checkpoint` to roll back to a known clean state.\n" +
        "5. **Bounded Process Supervision**: Never run open-ended or blocking commands synchronously without a timeout. For long-running servers or daemons, use background tasks.",
    );

    const roleLines = [`## 2. Role Guidelines: ${roleCfg.title}\n`, ...roleCfg.guidelines.map((g) => `- ${g}`)];
    sections.push(roleLines.join("\n"));

    sections.push(this.formatToolReference(roleCfg.allowed));

    if (this.skillManager) {
      const addon = this.skillManager.getSystemPromptAddon();
      if (addon) sections.push(`## 4. Machine Skills Registry\n${addon.trim()}`);
    }

    if (options.customInstructions) {
      sections.push(`## 5. Domain-Specific Project Instructions\n\n${options.customInstructions.trim()}`);
    }

    sections.push(
      "---\n*End of directives. Execute all actions methodically with precision, safety, and zero hallucination.*",
    );

    return sections.join("\n\n");
  }

  private formatToolReference(allowedTools: string[]): string {
    const lines = [
      "## 3. Available Tools & Signature Guidelines\n",
      "You have access to the following registered tools. Do not invent or hallucinate other tool names:\n",
    ];

    const included = new Set<string>();
    for (const toolName of allowedTools) {
      if (STANDARD_TOOL_DOCS[toolName]) {
        lines.push(STANDARD_TOOL_DOCS[toolName]);
        included.add(toolName);
      }
    }

    if (this.engine) {
      for (const [toolName, desc] of Object.entries(this.engine.getRegisteredTools())) {
        if (!included.has(toolName) && (allowedTools.includes(toolName) || allowedTools.includes("edit_file") || allowedTools.length > 4)) {
          lines.push(`- \`${toolName}(...)\`: ${desc || "Custom tool handler."}`);
          included.add(toolName);
        }
      }
    }

    return lines.join("\n");
  }

  toMessage(options: { role?: string; workspaceRoot?: string; customInstructions?: string } = {}): {
    role: "system";
    content: string;
  } {
    return { role: "system", content: this.build(options) };
  }

  save(targetPath: string, options: { role?: string; workspaceRoot?: string; customInstructions?: string } = {}): string {
    const dest = path.resolve(targetPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, this.build(options), "utf8");
    return dest;
  }
}
