/** Time-travel checkpointing, workspace state snapshotting, and rewind engine. */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HarnessError } from "./exceptions.js";

export interface Checkpoint {
  checkpointId: string;
  label: string;
  timestamp: number;
  fileSnapshots: Record<string, string>;
  createdFiles: string[];
  sessionEventIndex: number;
}

export interface RevertReport {
  success: boolean;
  checkpointId?: string;
  label?: string;
  revertedFiles: string[];
  deletedFiles: string[];
  sessionEventIndex?: number;
  error?: string;
}

/**
 * Manages pre-mutation file snapshots, state rollbacks, and session memory rewinding.
 */
export class CheckpointManager {
  readonly sessionId: string;
  readonly storageDir: string;
  private checkpoints: Checkpoint[] = [];
  private activeCheckpoint: Checkpoint | null = null;

  constructor(options: { storageDir?: string; sessionId?: string } = {}) {
    this.sessionId = options.sessionId ?? `sess_${crypto.randomUUID().slice(0, 8)}`;
    const base = options.storageDir
      ? path.resolve(options.storageDir)
      : path.join(process.cwd(), ".harness", "checkpoints");
    this.storageDir = path.join(base, this.sessionId);
    fs.mkdirSync(this.storageDir, { recursive: true });
  }

  /** Create a new state checkpoint before executing an agent step. */
  createCheckpoint(label: string, sessionEventIndex = 0): Checkpoint {
    const cid = `cp_${String(this.checkpoints.length + 1).padStart(3, "0")}_${crypto.randomUUID().slice(0, 6)}`;
    const cp: Checkpoint = {
      checkpointId: cid,
      label,
      timestamp: Date.now() / 1000,
      fileSnapshots: {},
      createdFiles: [],
      sessionEventIndex,
    };
    this.checkpoints.push(cp);
    this.activeCheckpoint = cp;
    return cp;
  }

  /** Record the exact pre-mutation state of a target file before modifying or creating it. */
  recordPreMutation(filePath: string): void {
    if (!this.activeCheckpoint) {
      this.createCheckpoint("auto_pre_mutation");
    }

    const cp = this.activeCheckpoint!;
    const target = path.resolve(filePath);

    if (target in cp.fileSnapshots || cp.createdFiles.includes(target)) {
      return;
    }

    if (fs.existsSync(target) && fs.statSync(target).isFile()) {
      try {
        cp.fileSnapshots[target] = fs.readFileSync(target, "utf8");
      } catch (err) {
        throw new HarnessError(
          `Failed to snapshot '${target}' for checkpoint: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      cp.createdFiles.push(target);
    }
  }

  /** Rewind modified and created files to the specified checkpoint (or latest if omitted). */
  revert(checkpointId?: string): RevertReport {
    if (this.checkpoints.length === 0) {
      return {
        success: false,
        error: "No checkpoints available to revert.",
        revertedFiles: [],
        deletedFiles: [],
      };
    }

    let targetIdx = this.checkpoints.length - 1;
    let targetCp: Checkpoint | undefined = this.checkpoints[targetIdx];

    if (checkpointId) {
      const idx = this.checkpoints.findIndex(
        (cp) => cp.checkpointId === checkpointId || cp.label === checkpointId,
      );
      if (idx === -1) {
        return {
          success: false,
          error: `Checkpoint '${checkpointId}' not found.`,
          revertedFiles: [],
          deletedFiles: [],
        };
      }
      targetIdx = idx;
      targetCp = this.checkpoints[idx];
    }

    const revertedFiles: string[] = [];
    const deletedFiles: string[] = [];

    for (const [filePath, originalContent] of Object.entries(targetCp.fileSnapshots)) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, originalContent, "utf8");
      revertedFiles.push(filePath);
    }

    for (const createdPath of targetCp.createdFiles) {
      if (fs.existsSync(createdPath) && fs.statSync(createdPath).isFile()) {
        try {
          fs.unlinkSync(createdPath);
          deletedFiles.push(createdPath);
        } catch {
          // ignore deletion failures
        }
      }
    }

    this.checkpoints = this.checkpoints.slice(0, targetIdx);
    this.activeCheckpoint = this.checkpoints[this.checkpoints.length - 1] ?? null;

    return {
      success: true,
      checkpointId: targetCp.checkpointId,
      label: targetCp.label,
      revertedFiles,
      deletedFiles,
      sessionEventIndex: targetCp.sessionEventIndex,
    };
  }

  /** Return list of all registered checkpoints (summary view). */
  listCheckpoints(): Array<Record<string, unknown>> {
    return this.checkpoints.map((cp) => ({
      checkpoint_id: cp.checkpointId,
      label: cp.label,
      timestamp: cp.timestamp,
      file_count: Object.keys(cp.fileSnapshots).length,
      created_count: cp.createdFiles.length,
      session_event_index: cp.sessionEventIndex,
    }));
  }
}
