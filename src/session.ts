/** Session persistence, smart context compaction, and token budgeting. */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface SessionEvent {
  eventType: string;
  content: Record<string, unknown>;
  eventId: string;
  timestamp: number;
}

/** Tracks estimated token consumption and compaction thresholds. */
export class TokenBudget {
  inputTokens = 0;
  outputTokens = 0;
  readonly maxContextTokens: number;
  readonly compactionThreshold: number;

  constructor(maxContextTokens = 128000, compactionThreshold = 0.75) {
    this.maxContextTokens = maxContextTokens;
    this.compactionThreshold = compactionThreshold;
  }

  static estimateTokens(text: string): number {
    if (!text) return 0;
    return Math.max(1, Math.floor(text.length / 4));
  }

  get totalTokens(): number {
    return this.inputTokens + this.outputTokens;
  }

  needsCompaction(): boolean {
    return this.totalTokens >= this.maxContextTokens * this.compactionThreshold;
  }
}

/** Manages persistent `.jsonl` session traces and long-horizon context compaction. */
export class SessionManager {
  readonly sessionId: string;
  readonly storagePath: string;
  readonly budget: TokenBudget;
  events: SessionEvent[] = [];
  readonly modifiedFiles: string[] = [];

  constructor(options: {
    sessionId?: string;
    storageDir?: string;
    maxContextTokens?: number;
  } = {}) {
    this.sessionId = options.sessionId ?? `sess_${crypto.randomUUID().slice(0, 10)}`;
    const baseDir = options.storageDir
      ? path.resolve(options.storageDir)
      : path.join(process.cwd(), ".harness", "sessions");
    this.storagePath = path.join(baseDir, `${this.sessionId}.jsonl`);
    this.budget = new TokenBudget(options.maxContextTokens ?? 128000);
    fs.mkdirSync(path.dirname(this.storagePath), { recursive: true });
  }

  /** Record an event in memory and append to the persistent `.jsonl` trace. */
  appendEvent(eventType: string, content: Record<string, unknown>): SessionEvent {
    const event: SessionEvent = {
      eventType,
      content,
      eventId: crypto.randomUUID().slice(0, 8),
      timestamp: Date.now() / 1000,
    };
    this.events.push(event);

    const tokens = TokenBudget.estimateTokens(JSON.stringify(content));
    if (eventType === "tool_result" || eventType === "user_prompt") {
      this.budget.inputTokens += tokens;
    } else {
      this.budget.outputTokens += tokens;
    }

    if (
      eventType === "tool_result" &&
      (content.tool_name === "edit_file" || content.tool_name === "write_file")
    ) {
      const meta = (content.metadata as Record<string, unknown> | undefined) ?? {};
      const args = (content.args as Record<string, unknown> | undefined) ?? {};
      const targetPath = meta.path ?? args.path;
      if (typeof targetPath === "string" && !this.modifiedFiles.includes(targetPath)) {
        this.modifiedFiles.push(targetPath);
      }
    }

    fs.appendFileSync(this.storagePath, JSON.stringify(event) + "\n", "utf8");
    return event;
  }

  /** Compact historical tool outputs into concise state summaries. Returns count compacted. */
  compact(keepRecentTurns = 4): number {
    if (this.events.length <= keepRecentTurns * 2) return 0;

    let compactedCount = 0;
    const cutoff = this.events.length - keepRecentTurns * 2;
    const older = this.events.slice(0, cutoff);
    const recent = this.events.slice(cutoff);

    const summarized: SessionEvent[] = [];
    for (const ev of older) {
      if (ev.eventType === "tool_result") {
        const toolName = String(ev.content.tool_name ?? "unknown");
        const success = Boolean(ev.content.success);
        summarized.push({
          eventType: "compacted_tool_result",
          eventId: crypto.randomUUID().slice(0, 8),
          timestamp: ev.timestamp,
          content: {
            tool_name: toolName,
            status: success ? "success" : "failed",
            note: `[Compacted historical output from ${toolName}]`,
          },
        });
        compactedCount += 1;
      } else {
        summarized.push(ev);
      }
    }

    this.events = [...summarized, ...recent];

    this.appendEvent("compaction_checkpoint", {
      compacted_events: compactedCount,
      modified_files: [...this.modifiedFiles],
      remaining_events: this.events.length,
    });

    const totalChars = this.events.reduce((sum, e) => sum + JSON.stringify(e.content).length, 0);
    this.budget.inputTokens = Math.floor(totalChars / 4);
    return compactedCount;
  }

  /** Export events formatted for OpenAI/Anthropic chat completion message arrays. */
  exportMessages(): Array<Record<string, unknown>> {
    const messages: Array<Record<string, unknown>> = [];
    for (const ev of this.events) {
      if (ev.eventType === "user_prompt") {
        messages.push({ role: "user", content: ev.content.prompt ?? "" });
      } else if (ev.eventType === "agent_reply") {
        messages.push({ role: "assistant", content: ev.content.text ?? "" });
      } else if (ev.eventType === "tool_call") {
        messages.push({
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: ev.content.call_id ?? "",
              type: "function",
              function: {
                name: ev.content.name ?? "",
                arguments: JSON.stringify(ev.content.args ?? {}),
              },
            },
          ],
        });
      } else if (ev.eventType === "tool_result" || ev.eventType === "compacted_tool_result") {
        messages.push({
          role: "tool",
          tool_call_id: ev.content.call_id ?? "historical",
          content: ev.content.output || ev.content.note || "",
        });
      }
    }
    return messages;
  }

  /** Reconstruct a SessionManager from an existing `.jsonl` session trace. */
  static load(sessionId: string, storageDir?: string): SessionManager {
    const mgr = new SessionManager({ sessionId, storageDir });
    if (!fs.existsSync(mgr.storagePath)) {
      throw new Error(`Session trace not found: ${mgr.storagePath}`);
    }
    const raw = fs.readFileSync(mgr.storagePath, "utf8");
    mgr.events = raw
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as SessionEvent);
    return mgr;
  }
}
