/** Interactive terminal interface, unified diff viewer, plan renderer, and approval gates. */

import readline from "node:readline/promises";

const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m";
const RESET = "\x1b[0m";

export interface DiffResult {
  filePath: string;
  additions: number;
  deletions: number;
  diffLines: string[];
}

function lcsDiffLines(oldLines: string[], newLines: string[]): string[] {
  const m = oldLines.length;
  const n = newLines.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] =
        oldLines[i] === newLines[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      out.push(` ${oldLines[i]}`);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push(`-${oldLines[i]}`);
      i += 1;
    } else {
      out.push(`+${newLines[j]}`);
      j += 1;
    }
  }
  while (i < m) out.push(`-${oldLines[i++]}`);
  while (j < n) out.push(`+${newLines[j++]}`);
  return out;
}

/** Computes and renders line-by-line unified diffs with ANSI color highlighting. */
export class DiffViewer {
  static computeDiff(oldText: string, newText: string, filePath = "file"): DiffResult {
    const oldLines = oldText.length === 0 ? [] : oldText.split(/\r?\n/);
    const newLines = newText.length === 0 ? [] : newText.split(/\r?\n/);
    const ops = lcsDiffLines(oldLines, newLines);

    let additions = 0;
    let deletions = 0;
    const diffLines: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`];

    for (const line of ops) {
      if (line.startsWith("+")) additions += 1;
      else if (line.startsWith("-")) deletions += 1;
      diffLines.push(line);
    }

    return { filePath, additions, deletions, diffLines };
  }

  static renderDiff(diff: DiffResult, reason?: string, outStream: NodeJS.WritableStream = process.stdout): void {
    outStream.write(`\n${YELLOW}${BOLD}Pending edit${RESET}\n`);
    outStream.write(`${BOLD}${diff.filePath}${RESET}  ${GREEN}+${diff.additions}${RESET} ${RED}-${diff.deletions}${RESET}\n`);

    let lineNum = 1;
    for (const line of diff.diffLines) {
      if (line.startsWith("---") || line.startsWith("+++")) continue;
      if (line.startsWith("+")) {
        outStream.write(` ${GREEN}${String(lineNum).padStart(3)} + ${line.slice(1)}${RESET}\n`);
        lineNum += 1;
      } else if (line.startsWith("-")) {
        outStream.write(` ${RED}${String(lineNum).padStart(3)} - ${line.slice(1)}${RESET}\n`);
      } else {
        outStream.write(` ${DIM}${String(lineNum).padStart(3)}   ${line.slice(1)}${RESET}\n`);
        lineNum += 1;
      }
    }

    if (reason) outStream.write(`${DIM}Reason: ${reason}${RESET}\n`);
  }
}

/** Renders live task execution checklists. */
export class PlanRenderer {
  static render(
    steps: Array<{ title: string; status?: string }>,
    currentAction = "In progress",
    thoughtSummary?: string,
    outStream?: NodeJS.WritableStream,
  ): string {
    const total = steps.length;
    const completed = steps.filter((s) => s.status === "done").length;
    const lines: string[] = [];

    if (thoughtSummary) lines.push(`${DIM}o Thought: ${thoughtSummary}${RESET}`);
    lines.push(`${BOLD}${completed}/${total} steps · ${currentAction}${RESET}`);

    steps.forEach((s, i) => {
      const status = s.status ?? "pending";
      const prefix = i === 0 ? "L" : " ";
      if (status === "done") lines.push(`  ${prefix} ${GREEN}✓${RESET} ${DIM}${s.title}${RESET}`);
      else if (status === "in_progress") lines.push(`  ${prefix} ${YELLOW}●${RESET} ${BOLD}${s.title}${RESET}`);
      else if (status === "failed") lines.push(`  ${prefix} ${RED}✗${RESET} ${BOLD}${RED}${s.title}${RESET}`);
      else lines.push(`  ${prefix} ${DIM}○ ${s.title}${RESET}`);
    });

    const rendered = lines.join("\n") + "\n";
    if (outStream) outStream.write(rendered);
    return rendered;
  }
}

/** Human-in-the-loop gate requiring confirmation before mutating actions. */
export class ApprovalGate {
  interactive: boolean;
  alwaysAccept: boolean;
  private readonly onApproveCallback?: (kind: "edit" | "command", detail: string) => boolean;

  constructor(options: {
    interactive?: boolean;
    alwaysAccept?: boolean;
    onApprove?: (kind: "edit" | "command", detail: string) => boolean;
  } = {}) {
    this.interactive = options.interactive ?? true;
    this.alwaysAccept = options.alwaysAccept ?? false;
    this.onApproveCallback = options.onApprove;
  }

  requestFileEdit(filePath: string, oldContent: string, newContent: string, reason?: string): boolean {
    if (!this.interactive || this.alwaysAccept) return true;
    if (this.onApproveCallback) return this.onApproveCallback("edit", `${filePath}${reason ? `: ${reason}` : ""}`);
    DiffViewer.renderDiff(DiffViewer.computeDiff(oldContent, newContent, filePath), reason);
    return false;
  }

  requestCommand(command: string, cwd?: string): boolean {
    if (!this.interactive || this.alwaysAccept) return true;
    if (this.onApproveCallback) return this.onApproveCallback("command", `${command}${cwd ? ` (${cwd})` : ""}`);
    return false;
  }

  async promptInteractive(question: string): Promise<boolean> {
    if (!this.interactive || this.alwaysAccept) return true;
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = (await rl.question(`${BOLD}${question}${RESET} [y]es / [n]o / [a]lways: `))
        .trim()
        .toLowerCase();
      if (answer === "a" || answer === "always") {
        this.alwaysAccept = true;
        return true;
      }
      return answer === "y" || answer === "yes" || answer === "";
    } finally {
      rl.close();
    }
  }
}
