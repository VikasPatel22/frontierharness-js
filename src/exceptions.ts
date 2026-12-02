/** Structured exceptions for frontierharness. */

export class HarnessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class PathTraversalError extends HarnessError {
  readonly path: string;
  readonly workspaceRoot: string;

  constructor(path: string, workspaceRoot: string) {
    super(`Security violation: path '${path}' escapes workspace boundary '${workspaceRoot}'.`);
    this.path = path;
    this.workspaceRoot = workspaceRoot;
  }
}

export class FileOperationError extends HarnessError {}

export class TargetNotFoundError extends FileOperationError {
  readonly target: string;
  readonly path: string;

  constructor(target: string, path: string) {
    super(`Target string not found in '${path}'. Target preview: '${target.slice(0, 80)}...'`);
    this.target = target;
    this.path = path;
  }
}

export class AmbiguousTargetError extends FileOperationError {
  readonly target: string;
  readonly path: string;
  readonly count: number;

  constructor(target: string, path: string, count: number) {
    super(`Target string found ${count} times in '${path}'. Must match exactly once.`);
    this.target = target;
    this.path = path;
    this.count = count;
  }
}

export class CommandExecutionError extends HarnessError {
  readonly command: string;
  readonly exitCode: number;
  readonly stderr: string;

  constructor(command: string, exitCode: number, stderr: string) {
    super(`Command '${command}' exited with code ${exitCode}: ${stderr.slice(0, 120)}`);
    this.command = command;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

export class CommandTimeoutError extends HarnessError {
  readonly command: string;
  readonly timeoutSeconds: number;

  constructor(command: string, timeoutSeconds: number) {
    super(`Command '${command}' exceeded execution timeout of ${timeoutSeconds}s.`);
    this.command = command;
    this.timeoutSeconds = timeoutSeconds;
  }
}
