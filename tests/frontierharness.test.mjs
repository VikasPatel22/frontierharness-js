import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import * as esm from "../dist/esm/index.js";

const require = createRequire(import.meta.url);
const cjs = require("../dist/cjs/index.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "../dist/cjs/cli.js");

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fh-test-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("dual ESM and CJS builds expose identical runtime exports", () => {
  for (const key of [
    "ToolEngine",
    "SafeFilesystem",
    "SubprocessManager",
    "DockerSandbox",
    "AdaptiveOrchestrator",
    "ROLES",
    "SessionManager",
    "TokenBudget",
    "CheckpointManager",
    "SkillManager",
    "PromptBuilder",
    "VerificationGate",
    "DiffViewer",
    "PlanRenderer",
    "ApprovalGate",
    "ExecutionMetrics",
    "stripAnsi",
    "truncateLines",
    "truncateBytes",
    "formatObservation",
    "HarnessError",
    "PathTraversalError",
    "FileOperationError",
    "TargetNotFoundError",
    "AmbiguousTargetError",
  ]) {
    assert.ok(key in esm, `Missing ESM export: ${key}`);
    assert.ok(key in cjs, `Missing CJS export: ${key}`);
  }
});

test("SafeFilesystem enforces workspace boundary and surgical edit/read/write guarantees", () => {
  withTempDir((dir) => {
    const fsMgr = new esm.SafeFilesystem([dir]);
    assert.throws(() => fsMgr.resolveAndValidate("../outside.txt"), esm.PathTraversalError);

    const file = path.join(dir, "sample.txt");
    fsMgr.writeFile(file, "line1\nline2\nline3\nline2\n");

    assert.throws(() => fsMgr.writeFile(file, "overwrite"), esm.FileOperationError);
    assert.throws(() => fsMgr.editFile(file, "nonexistent", "x"), esm.TargetNotFoundError);
    assert.throws(() => fsMgr.editFile(file, "line2", "changed", true), esm.AmbiguousTargetError);

    const span = fsMgr.readFile(file, { startLine: 2, endLine: 3 });
    assert.equal(span.startLine, 2);
    assert.equal(span.endLine, 3);
    assert.equal(span.content, "line2\nline3\n");
    assert.equal(span.hasMore, true);

    const replaced = fsMgr.editFile(file, "line1", "header", true);
    assert.equal(replaced, 1);
    assert.equal(fs.readFileSync(file, "utf8").startsWith("header\n"), true);
  });
});

test("Context utilities strip ANSI escapes and truncate safely", () => {
  const dirty = "\u001b[31mError\u001b[0m: failure";
  assert.equal(esm.stripAnsi(dirty), "Error: failure");

  const lines = Array.from({ length: 50 }, (_, i) => `row-${i}\n`).join("");
  const trunc = esm.truncateLines(lines, 10, 3, 3);
  assert.equal(trunc.truncated, true);
  assert.ok(trunc.text.includes("row-0"));
  assert.ok(trunc.text.includes("row-49"));
  assert.ok(trunc.text.includes("truncated 44 lines"));
});

test("CheckpointManager snapshots and reverts modified and newly created files", () => {
  withTempDir((dir) => {
    const existing = path.join(dir, "app.ts");
    const created = path.join(dir, "temp.ts");
    fs.writeFileSync(existing, "const v = 1;\n", "utf8");

    const cpMgr = new esm.CheckpointManager({ storageDir: path.join(dir, ".harness/checkpoints") });
    const engine = new esm.ToolEngine({ workspaceRoots: [dir], checkpointManager: cpMgr });

    cpMgr.createCheckpoint("before_edit");
    const editRes = engine.execute("edit_file", {
      path: existing,
      target: "const v = 1;",
      replacement: "const v = 2;",
    });
    assert.equal(editRes.success, true);

    const writeRes = engine.execute("write_file", { path: created, content: "export const tmp = true;\n" });
    assert.equal(writeRes.success, true);
    assert.equal(fs.existsSync(created), true);

    const revRes = engine.execute("revert_checkpoint");
    assert.equal(revRes.success, true);
    assert.equal(fs.readFileSync(existing, "utf8"), "const v = 1;\n");
    assert.equal(fs.existsSync(created), false);
  });
});

test("SessionManager persists JSONL traces, reconstructs via load(), and compacts history", () => {
  withTempDir((dir) => {
    const sess = new esm.SessionManager({ sessionId: "test_sess", storageDir: path.join(dir, "sessions") });
    sess.appendEvent("user_prompt", { prompt: "Fix bug" });
    for (let i = 0; i < 12; i++) {
      sess.appendEvent("tool_result", { tool_name: "read_file", success: true, output: "long text ".repeat(20) });
    }
    const compacted = sess.compact(2);
    assert.ok(compacted > 0);

    const reloaded = esm.SessionManager.load("test_sess", path.join(dir, "sessions"));
    assert.ok(reloaded.events.length > 0);
    const messages = reloaded.exportMessages();
    assert.equal(messages[0].role, "user");
  });
});

test("SkillManager discovers SKILL.md and binds script tools onto ToolEngine", () => {
  withTempDir((dir) => {
    const skillDir = path.join(dir, "my-skill");
    const scriptsDir = path.join(skillDir, "scripts");
    fs.mkdirSync(scriptsDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
      "---\nname: hello-skill\ndescription: Greets users cleanly\n---\nInstructions here.",
      "utf8",
    );
    fs.writeFileSync(path.join(scriptsDir, "greet.js"), 'console.log("hi");\n', "utf8");

    const sm = new esm.SkillManager({ customStoragePath: dir });
    const list = sm.listSkills();
    assert.equal(list.length, 1);
    assert.equal(list[0].name, "hello-skill");

    const engine = new esm.ToolEngine({ workspaceRoots: [dir], skillManager: sm });
    assert.ok(engine.listTools().includes("skill_hello_skill_greet"));
  });
});

test("AdaptiveOrchestrator enforces RBAC and injects self-healing recovery on failed verify", () => {
  withTempDir((dir) => {
    const badJson = path.join(dir, "broken.json");
    fs.writeFileSync(badJson, '{"valid": true}', "utf8");

    const engine = new esm.ToolEngine({ workspaceRoots: [dir] });
    const session = new esm.SessionManager({ storageDir: path.join(dir, ".harness/sessions") });
    const orch = new esm.AdaptiveOrchestrator({ engine, session });

    orch.setPlan([{ title: "Explore files", role: "explorer" }, { title: "Edit config", role: "implementer" }]);

    const denied = orch.executeAsRole("explorer", "edit_file", { path: badJson, target: "true", replacement: "false" });
    assert.equal(denied.success, false);
    assert.ok(denied.error.includes("Security violation"));

    const breakEdit = orch.executeAsRole("implementer", "edit_file", {
      path: badJson,
      target: '{"valid": true}',
      replacement: '{"valid": }',
    });
    assert.equal(breakEdit.success, true);

    const report = orch.verifyAndHeal();
    assert.equal(report.passed, false);
    assert.equal(report.syntaxOk, false);
    assert.ok(orch.plan.some((step) => step.title.startsWith("Self-healing:")));
  });
});

test("SubprocessManager, DockerSandbox, DiffViewer, PromptBuilder, and loopGovernor work together", () => {
  const sandbox = new esm.DockerSandbox({ image: "node:22-alpine", workspaceDir: "/tmp/ws" });
  const dockerArgs = sandbox.buildDockerCommand("npm test", { CI: "true" });
  assert.ok(dockerArgs.includes("docker") === false && dockerArgs.includes("--network"));
  assert.ok(dockerArgs.includes("CI=true"));

  const diff = esm.DiffViewer.computeDiff("a\nb\nc", "a\nx\nc", "test.txt");
  assert.equal(diff.additions, 1);
  assert.equal(diff.deletions, 1);

  const pb = new esm.PromptBuilder();
  const prompt = pb.build({ role: "explorer" });
  assert.ok(prompt.includes("STRICTLY READ-ONLY"));

  let count = 0;
  const engine = new esm.ToolEngine({
    loopGovernor: {
      recordStep() {
        count += 1;
        return count <= 1;
      },
    },
  });
  assert.equal(engine.execute("list_checkpoints").success, true);
  const tripped = engine.execute("list_checkpoints");
  assert.equal(tripped.success, false);
  assert.ok(tripped.error.includes("circuit breaker"));
});

test("CLI benchmark and prompt subcommands execute cleanly", () => {
  const benchOut = execFileSync(process.execPath, [CLI_PATH, "benchmark", "--iterations", "25"], {
    encoding: "utf8",
  });
  assert.ok(benchOut.includes("Benchmark Finished Successfully"));

  const promptOut = execFileSync(process.execPath, [CLI_PATH, "prompt", "--role", "verifier"], {
    encoding: "utf8",
  });
  assert.ok(promptOut.includes("Adversarial Quality Gate"));
});

test("ToolEngine validates workspace subdirectory cwd and summarizes non-zero command errors", () => {
  withTempDir((dir) => {
    const subDir = path.join(dir, "services");
    fs.mkdirSync(subDir, { recursive: true });
    const engine = new esm.ToolEngine({ workspaceRoots: [dir] });

    const ok = engine.execute("run_command", {
      command: `node -e "console.log(require('path').basename(process.cwd()))"`,
      cwd: "services",
    });
    assert.equal(ok.success, true);
    assert.ok(ok.output.includes("services"));

    const esc = engine.execute("run_command", { command: "echo nope", cwd: ".." });
    assert.equal(esc.success, false);
    assert.ok((esc.error ?? "").includes("Security violation"));

    const fail = engine.execute("run_command", {
      command: `node -e "console.error('AssertionError: status 0 != 200'); process.exit(1)"`,
    });
    assert.equal(fail.success, false);
    assert.ok((fail.error ?? "").includes("Exit code 1"));
    assert.ok((fail.error ?? "").includes("AssertionError: status 0 != 200"));
  });
});
