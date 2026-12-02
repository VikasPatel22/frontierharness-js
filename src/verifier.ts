/** Automated verification gates, syntax validators, and test runners. */

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { SubprocessManager } from "./process.js";
import { ToolResult } from "./types.js";

export interface VerificationReport {
  passed: boolean;
  syntaxOk: boolean;
  testsOk: boolean;
  diagnostics: string | null;
  details: Record<string, unknown>;
}

/** Automated gate inspecting syntax and test suites before allowing task completion. */
export class VerificationGate {
  readonly proc: SubprocessManager;
  readonly testCommand?: string;

  constructor(options: { processManager?: SubprocessManager; testCommand?: string } = {}) {
    this.proc = options.processManager ?? new SubprocessManager();
    this.testCommand = options.testCommand;
  }

  /** Validate syntax of modified files (JSON via `JSON.parse`, JS/CJS via `vm.Script`, etc.). */
  checkSyntax(filePath: string): { ok: boolean; error: string | null } {
    const resolved = path.resolve(filePath);
    if (!fs.existsSync(resolved)) {
      return { ok: false, error: `File does not exist: ${filePath}` };
    }

    const ext = path.extname(resolved).toLowerCase();
    const content = fs.readFileSync(resolved, "utf8");

    try {
      if (ext === ".json") {
        JSON.parse(content);
      } else if (ext === ".js" || ext === ".cjs") {
        new vm.Script(content, { filename: path.basename(resolved) });
      }
      return { ok: true, error: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `Syntax error in ${path.basename(resolved)}: ${msg}` };
    }
  }

  /** Execute configured or custom automated test command. */
  runTests(customCommand?: string, cwd?: string): ToolResult {
    const cmd = customCommand ?? this.testCommand;
    if (!cmd) {
      return {
        callId: "test_skip",
        toolName: "verify_tests",
        success: true,
        output: "No test command configured; skipping test gate.",
        error: null,
        durationMs: 0,
        metadata: {},
      };
    }

    return this.proc.runCommand(cmd, { cwd, timeoutSeconds: 60 });
  }

  /** Execute full verification pipeline across modified files and test suite. */
  verifyChange(
    modifiedFiles: string[],
    customCommand?: string,
    cwd?: string,
  ): VerificationReport {
    const diagnostics: string[] = [];

    for (const f of modifiedFiles) {
      const check = this.checkSyntax(f);
      if (!check.ok && check.error) {
        diagnostics.push(check.error);
      }
    }

    if (diagnostics.length > 0) {
      return {
        passed: false,
        syntaxOk: false,
        testsOk: false,
        diagnostics: diagnostics.join("\n"),
        details: { stage: "syntax_validation" },
      };
    }

    const testRes = this.runTests(customCommand, cwd);
    if (!testRes.success) {
      const diag = testRes.output || testRes.error || "Test execution failed.";
      return {
        passed: false,
        syntaxOk: true,
        testsOk: false,
        diagnostics: `Automated tests failed:\n${diag}`,
        details: { stage: "test_execution", exit_code: testRes.metadata.exit_code },
      };
    }

    return {
      passed: true,
      syntaxOk: true,
      testsOk: true,
      diagnostics: null,
      details: { stage: "complete", verified_files: modifiedFiles },
    };
  }
}
