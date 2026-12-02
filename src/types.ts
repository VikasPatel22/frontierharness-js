/** Data structures and telemetry models for frontierharness. */

import crypto from "node:crypto";

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
  callId: string;
  timestamp: number;
}

export function createToolCall(input: {
  name: string;
  args?: Record<string, unknown>;
  callId?: string;
  timestamp?: number;
}): ToolCall {
  return {
    name: input.name,
    args: input.args ?? {},
    callId: input.callId ?? crypto.randomUUID().slice(0, 8),
    timestamp: input.timestamp ?? Date.now() / 1000,
  };
}

export interface ToolResult {
  callId: string;
  toolName: string;
  success: boolean;
  output: string;
  error: string | null;
  durationMs: number;
  metadata: Record<string, unknown>;
}

export interface FileSpan {
  path: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  totalBytes: number;
  content: string;
  hasMore: boolean;
}

export type TaskStatus = "running" | "completed" | "failed" | "killed";

export interface TaskHandle {
  taskId: string;
  command: string;
  pid: number | null;
  startedAt: number;
  status: TaskStatus;
  exitCode: number | null;
  durationMs: number;
}

/** Aggregated latency and operational telemetry across tool executions. */
export class ExecutionMetrics {
  totalCalls = 0;
  successfulCalls = 0;
  failedCalls = 0;
  totalDurationMs = 0;
  p50DurationMs = 0;
  p95DurationMs = 0;
  readonly latencies: number[] = [];

  record(durationMs: number, success: boolean): void {
    this.totalCalls += 1;
    if (success) this.successfulCalls += 1;
    else this.failedCalls += 1;

    this.totalDurationMs += durationMs;
    this.latencies.push(durationMs);

    const sorted = [...this.latencies].sort((a, b) => a - b);
    if (sorted.length > 0) {
      this.p50DurationMs = sorted[Math.floor(sorted.length * 0.5)];
      this.p95DurationMs = sorted[Math.floor(sorted.length * 0.95)];
    }
  }

  toJSON(): Record<string, unknown> {
    return {
      total_calls: this.totalCalls,
      successful_calls: this.successfulCalls,
      failed_calls: this.failedCalls,
      total_duration_ms: Number(this.totalDurationMs.toFixed(3)),
      p50_duration_ms: Number(this.p50DurationMs.toFixed(3)),
      p95_duration_ms: Number(this.p95DurationMs.toFixed(3)),
    };
  }
}
