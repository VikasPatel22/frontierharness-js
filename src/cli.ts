import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CheckpointManager } from "./checkpoint.js";
import { ToolEngine } from "./engine.js";
import { ApprovalGate } from "./interactive.js";
import { PromptBuilder } from "./prompt.js";
import { SkillManager } from "./skills.js";
import { VerificationGate } from "./verifier.js";

const VERSION = "0.1.2";

function readFlag(argv: string[], longFlag: string, shortFlag?: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if ((argv[i] === longFlag || (shortFlag && argv[i] === shortFlag)) && argv[i + 1] !== undefined) {
      return argv[i + 1];
    }
  }
  return undefined;
}

export function benchmarkSuite(iterations = 500): { readP50Ms: number; writeP50Ms: number; editP50Ms: number } {
  const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "frontierharness-bench-"));
  try {
    const engine = new ToolEngine({ workspaceRoots: [tmpdir] });
    const testFile = path.join(tmpdir, "benchmark_sample.txt");

    const tWrite = performance.now();
    for (let i = 0; i < iterations; i++) {
      engine.execute("write_file", { path: testFile, content: `hello world ${i}`, overwrite: true });
    }
    const writeP50Ms = (performance.now() - tWrite) / iterations;

    const tEdit = performance.now();
    for (let i = 0; i < iterations; i++) {
      engine.execute("edit_file", {
        path: testFile,
        target: `hello world ${i}`,
        replacement: `hello world ${i + 1}`,
      });
    }
    const editP50Ms = (performance.now() - tEdit) / iterations;

    const tRead = performance.now();
    for (let i = 0; i < iterations; i++) {
      engine.execute("read_file", { path: testFile, start_line: 1, end_line: 1 });
    }
    const readP50Ms = (performance.now() - tRead) / iterations;

    return { readP50Ms, writeP50Ms, editP50Ms };
  } finally {
    fs.rmSync(tmpdir, { recursive: true, force: true });
  }
}

export function main(argv: string[] = process.argv.slice(2)): number {
  if (argv.includes("--version") || argv.includes("-v")) {
    console.log(`frontierharness ${VERSION}`);
    return 0;
  }

  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    console.log(
      "Usage:\n" +
        "  frontierharness benchmark [--iterations 500]\n" +
        "  frontierharness verify <path>\n" +
        "  frontierharness run <tool> [jsonArgs] [--workspace .] [--interactive]\n" +
        "  frontierharness undo [--workspace .]\n" +
        "  frontierharness rewind <checkpointId> [--workspace .]\n" +
        "  frontierharness skills list [--path <dir>]\n" +
        "  frontierharness skills install <source> [--target <dir>]\n" +
        "  frontierharness prompt [--role general] [--workspace <dir>] [--output <file>]",
    );
    return argv.length === 0 ? 1 : 0;
  }

  const sub = argv[0];

  if (sub === "benchmark") {
    const iterations = Number(readFlag(argv, "--iterations", "-n") ?? 500);
    console.log(`=== Running frontierharness Empirical Latency Benchmark (${iterations} iterations) ===`);
    const stats = benchmarkSuite(iterations);
    console.log(`[OK] read_file avg latency:   ${stats.readP50Ms.toFixed(3)} ms`);
    console.log(`[OK] write_file avg latency:  ${stats.writeP50Ms.toFixed(3)} ms`);
    console.log(`[OK] edit_file avg latency:   ${stats.editP50Ms.toFixed(3)} ms`);
    console.log("=== Benchmark Finished Successfully ===");
    return 0;
  }

  if (sub === "verify") {
    const targetPath = argv[1];
    if (!targetPath) {
      console.error("Error: Missing file path for verify.");
      return 1;
    }
    const gate = new VerificationGate();
    const res = gate.checkSyntax(targetPath);
    if (res.ok) {
      console.log(`[PASS] Syntax verification passed for '${targetPath}'`);
      return 0;
    }
    console.error(`[FAIL] ${res.error}`);
    return 1;
  }

  if (sub === "run") {
    const tool = argv[1];
    if (!tool) {
      console.error("Error: Missing tool name.");
      return 1;
    }
    const maybeArgs = argv[2] && !argv[2].startsWith("-") ? argv[2] : "{}";
    const workspace = readFlag(argv, "--workspace", "-w") ?? ".";
    const interactive = argv.includes("--interactive") || argv.includes("-i");
    const gate = interactive ? new ApprovalGate({ interactive: true }) : undefined;
    const engine = new ToolEngine({ workspaceRoots: [workspace], approvalGate: gate });

    let parsedArgs: Record<string, unknown>;
    try {
      parsedArgs = JSON.parse(maybeArgs) as Record<string, unknown>;
    } catch (err) {
      console.error(`Error parsing JSON arguments: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    const result = engine.execute(tool, parsedArgs);
    console.log(JSON.stringify(result, null, 2));
    return result.success ? 0 : 1;
  }

  if (sub === "undo" || sub === "rewind") {
    const workspace = readFlag(argv, "--workspace", "-w") ?? ".";
    const cpId = sub === "rewind" ? argv[1] : undefined;
    const mgr = new CheckpointManager({ storageDir: path.join(workspace, ".harness", "checkpoints") });
    const report = mgr.revert(cpId);
    if (report.success) {
      console.log(`[OK] Reverted '${report.checkpointId}' (${report.label})`);
      return 0;
    }
    console.error(`[FAIL] ${report.error}`);
    return 1;
  }

  if (sub === "skills") {
    const action = argv[1] ?? "list";
    const customPath = readFlag(argv, "--path", "-p");
    const sm = new SkillManager({ customStoragePath: customPath });

    if (action === "install") {
      const src = argv[2];
      if (!src) {
        console.error("Error: Missing skill source directory.");
        return 1;
      }
      const target = readFlag(argv, "--target", "-t");
      const installed = sm.installSkill(src, target);
      console.log(`[OK] Installed skill '${installed.name}' to ${installed.path}`);
      return 0;
    }

    const skills = sm.listSkills();
    console.log(`Configured Skills Storage: ${sm.customStoragePath}`);
    console.log(`Total Skills Discovered:   ${skills.length}`);
    for (const s of skills) {
      console.log(`- ${String(s.name)}: ${String(s.description)}`);
    }
    return 0;
  }

  if (sub === "prompt") {
    const role = readFlag(argv, "--role", "-r") ?? "general";
    const workspace = readFlag(argv, "--workspace", "-w");
    const outputPath = readFlag(argv, "--output", "-o");
    const engine = new ToolEngine({ workspaceRoots: workspace ? [workspace] : undefined });
    const sm = new SkillManager();
    const builder = new PromptBuilder({ engine, skillManager: sm });
    const md = builder.build({ role, workspaceRoot: workspace });

    if (outputPath) {
      const dest = builder.save(outputPath, { role, workspaceRoot: workspace });
      console.log(`[OK] System prompt written to ${dest}`);
    } else {
      console.log(md);
    }
    return 0;
  }

  console.error(`Error: Unknown subcommand '${sub}'`);
  return 1;
}

if (typeof require !== "undefined" && require.main === module) {
  process.exit(main());
}
