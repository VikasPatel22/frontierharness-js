# frontierharness

[![Version](https://img.shields.io/badge/version-v0.1.2-3178C6.svg)](https://github.com/VikasPatel22/frontierharness-js)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](#)

High-speed, zero-dependency core tool execution, path-boundary safety, time-travel checkpointing, and subagent RBAC orchestration runtime for TypeScript & JavaScript AI agents.

**Zero runtime dependencies. Dual ESM + CommonJS + CLI.**

---

## Installation

```bash
# Install directly from GitHub (auto-compiles ESM + CJS)
npm install github:VikasPatel22/frontierharness-js

# Or clone to inspect, customize, and run tests
git clone https://github.com/VikasPatel22/frontierharness-js.git
cd frontierharness-js && npm install && npm test
```

---

## Core Capabilities

- **`SafeFilesystem`**: Strict workspace root enforcement (`PathTraversalError`), windowed line/byte reads (`readFile`), atomic writes via temp rename (`writeFile`), and exact-match surgical diffs (`editFile` with `TargetNotFoundError` / `AmbiguousTargetError`).
- **`SubprocessManager` & `DockerSandbox`**: Timeout-bounded command execution with ANSI stripping and head/tail line+byte truncation (`formatObservation`), non-blocking background task handles, and optional `--network none` Docker execution.
- **`CheckpointManager`**: Pre-mutation file snapshots + created-file tracking for instant time-travel undo/rewind (`revert`).
- **`SessionManager` & `TokenBudget`**: Persistent `.jsonl` trace streaming, long-horizon compaction (`compact`), and OpenAI/Anthropic chat message export (`exportMessages`).
- **`AdaptiveOrchestrator`**: Explorer / Implementer / Verifier subagent triad with strict RBAC tool enforcement, verification gates (`VerificationGate`), and self-healing recovery injection.
- **`SkillManager` & `PromptBuilder`**: Discover `SKILL.md` directories, bind script tools onto `ToolEngine`, and synthesize Markdown system prompts.
- **Plugin Hooks**: Plug `loopcircuit`'s `CircuitBreaker` into `loopGovernor` and `groundanchor`'s `Verifier` into `groundingVerifier`.

---

## Quick Start

```ts
import { ToolEngine, CheckpointManager, AdaptiveOrchestrator } from "frontierharness";

const checkpoints = new CheckpointManager();
const engine = new ToolEngine({
  workspaceRoots: [process.cwd()],
  checkpointManager: checkpoints,
});

const orch = new AdaptiveOrchestrator({ engine, checkpointManager: checkpoints });
orch.setPlan([
  { title: "Inspect source files", role: "explorer" },
  { title: "Apply surgical fix", role: "implementer" },
]);

// Explorer cannot mutate files (blocked by RBAC)
const blocked = orch.executeAsRole("explorer", "write_file", { path: "foo.ts", content: "x" });
console.log(blocked.success); // false

// Implementer edits safely with automatic pre-mutation snapshot
orch.executeAsRole("implementer", "write_file", { path: "foo.ts", content: "export const ok = true;\n" });

// Run verification & inject self-healing step on failure
const report = orch.verifyAndHeal("npm test");
if (!report.passed) {
  checkpoints.revert();
}
```

### Combining With `loopcircuit` and `groundanchor`

```ts
import { CircuitBreaker } from "loopcircuit";
import { Verifier } from "groundanchor";
import { ToolEngine } from "frontierharness";

const engine = new ToolEngine({
  workspaceRoots: [process.cwd()],
  loopGovernor: new CircuitBreaker(),
  groundingVerifier: new Verifier(),
});
```

---

## CLI

```bash
npx frontierharness benchmark --iterations 500
npx frontierharness verify src/index.js
npx frontierharness run list_dir '{"path":"."}' --workspace .
npx frontierharness prompt --role implementer --workspace .
npx frontierharness skills list
npx frontierharness undo --workspace .
```

---

## License

MIT — [Vikas Patel](https://github.com/VikasPatel22/frontierharness-js)
