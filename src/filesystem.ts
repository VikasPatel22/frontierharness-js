/** Safe filesystem operations with strict path traversal boundaries and surgical diffs. */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  AmbiguousTargetError,
  FileOperationError,
  PathTraversalError,
  TargetNotFoundError,
} from "./exceptions.js";
import { FileSpan } from "./types.js";

export interface ReadFileOptions {
  startLine?: number;
  endLine?: number;
  byteOffset?: number;
  maxBytes?: number;
}

export interface ListDirEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  modified: number;
}

function isWithinRoot(candidate: string, root: string): boolean {
  const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const normCand = process.platform === "win32" ? candidate.toLowerCase() : candidate;
  const rel = path.relative(normRoot, normCand);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Filesystem manager bounded by workspace roots. */
export class SafeFilesystem {
  readonly workspaceRoots: string[];

  constructor(workspaceRoots: string[]) {
    if (!workspaceRoots || workspaceRoots.length === 0) {
      throw new Error("At least one workspace root must be specified.");
    }
    this.workspaceRoots = workspaceRoots.map((r) => path.resolve(r));
  }

  /** Resolve a path and verify it resides within at least one workspace root. */
  resolveAndValidate(targetPath: string): string {
    const candidate = path.isAbsolute(targetPath)
      ? path.resolve(targetPath)
      : path.resolve(this.workspaceRoots[0], targetPath);

    for (const root of this.workspaceRoots) {
      if (isWithinRoot(candidate, root)) {
        return candidate;
      }
    }

    throw new PathTraversalError(targetPath, this.workspaceRoots.join(", "));
  }

  /** Resolve a directory path inside workspace bounds and ensure it exists. */
  resolveAndValidateDir(targetPath: string): string {
    const resolved = this.resolveAndValidate(targetPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new FileOperationError(`Directory not found inside workspace: '${resolved}'`);
    }
    return resolved;
  }

  /** Read a line- and byte-bounded slice of a file (1-indexed inclusive line numbers). */
  readFile(targetPath: string, options: ReadFileOptions = {}): FileSpan {
    const resolved = this.resolveAndValidate(targetPath);
    if (!fs.existsSync(resolved)) {
      throw new FileOperationError(`File not found: '${resolved}'`);
    }
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new FileOperationError(`Path is not a regular file: '${resolved}'`);
    }

    const rawBuf = fs.readFileSync(resolved);
    const offset = options.byteOffset ?? 0;
    const text = rawBuf.subarray(Math.max(0, offset)).toString("utf8");
    const allLines = text ? (text.match(/[^\n]*\n|[^\n]+/g) ?? []) : [];
    const totalLines = allLines.length;

    if (totalLines === 0) {
      return {
        path: resolved,
        startLine: 1,
        endLine: 0,
        totalLines: 0,
        totalBytes: 0,
        content: "",
        hasMore: false,
      };
    }

    const sLine = options.startLine !== undefined ? Math.max(1, options.startLine) : 1;
    const eLine = options.endLine !== undefined ? Math.min(totalLines, options.endLine) : totalLines;
    const slicedLines = allLines.slice(sLine - 1, eLine);
    let joined = slicedLines.join("");
    const maxBytes = options.maxBytes ?? 65536;

    const encoded = Buffer.from(joined, "utf8");
    const totalBytes = encoded.byteLength;
    let hasMore = false;

    if (totalBytes > maxBytes) {
      hasMore = true;
      let cut = maxBytes;
      while (cut > 0 && (encoded[cut] & 0xc0) === 0x80) cut -= 1;
      joined = encoded.subarray(0, cut).toString("utf8");
    }

    return {
      path: resolved,
      startLine: sLine,
      endLine: Math.min(eLine, sLine + slicedLines.length - 1),
      totalLines,
      totalBytes,
      content: joined,
      hasMore: hasMore || eLine < totalLines,
    };
  }

  /** Atomically write or append content to a file inside workspace bounds. Returns bytes written. */
  writeFile(
    targetPath: string,
    content: string,
    options: { overwrite?: boolean; append?: boolean } = {},
  ): number {
    const resolved = this.resolveAndValidate(targetPath);
    const overwrite = options.overwrite ?? false;
    const append = options.append ?? false;

    if (fs.existsSync(resolved) && !overwrite && !append) {
      throw new FileOperationError(`File already exists and overwrite is false: '${resolved}'`);
    }

    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const bytes = Buffer.byteLength(content, "utf8");

    if (append) {
      fs.appendFileSync(resolved, content, "utf8");
      return bytes;
    }

    const tempPath = path.join(
      path.dirname(resolved),
      `.tmp_harness_${crypto.randomUUID().slice(0, 8)}`,
    );
    try {
      fs.writeFileSync(tempPath, content, "utf8");
      fs.renameSync(tempPath, resolved);
      return bytes;
    } catch (err) {
      if (fs.existsSync(tempPath)) {
        try {
          fs.unlinkSync(tempPath);
        } catch {
          // ignore cleanup failure
        }
      }
      throw new FileOperationError(
        `Failed atomic write to '${resolved}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Surgical exact-match replacement inside a file. Returns count replaced. */
  editFile(
    targetPath: string,
    target: string,
    replacement: string,
    requireUnique = true,
  ): number {
    const resolved = this.resolveAndValidate(targetPath);
    if (!fs.existsSync(resolved)) {
      throw new FileOperationError(`File not found: '${resolved}'`);
    }

    const content = fs.readFileSync(resolved, "utf8");
    const count = target ? content.split(target).length - 1 : 0;

    if (count === 0) {
      throw new TargetNotFoundError(target, resolved);
    }
    if (requireUnique && count > 1) {
      throw new AmbiguousTargetError(target, resolved, count);
    }

    const updated = content.split(target).join(replacement);
    this.writeFile(resolved, updated, { overwrite: true });
    return count;
  }

  /** List files and directories within a validated directory path. */
  listDir(
    targetPath = ".",
    options: { recursive?: boolean; maxEntries?: number } = {},
  ): ListDirEntry[] {
    const resolved = this.resolveAndValidate(targetPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new FileOperationError(`Directory not found: '${resolved}'`);
    }

    const recursive = options.recursive ?? false;
    const maxEntries = options.maxEntries ?? 1000;
    const entries: ListDirEntry[] = [];

    const walk = (dir: string) => {
      for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entries.length >= maxEntries) return;
        const full = path.join(dir, dirent.name);
        try {
          const stat = fs.statSync(full);
          const isDir = stat.isDirectory();
          entries.push({
            name: dirent.name,
            path: full,
            isDir,
            size: isDir ? 0 : stat.size,
            modified: stat.mtimeMs / 1000,
          });
          if (recursive && isDir && entries.length < maxEntries) {
            walk(full);
          }
        } catch {
          continue;
        }
      }
    };

    walk(resolved);
    return entries;
  }
}
