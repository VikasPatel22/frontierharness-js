/** Skill discovery, custom machine directory configuration, and script-tool binding. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HarnessError } from "./exceptions.js";

export interface Skill {
  name: string;
  description: string;
  path: string;
  skillFile: string;
  instructions: string;
  scripts: Record<string, string>;
}

const FRONTMATTER_REGEX = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n/;
const SCRIPT_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".py", ".sh", ".ps1", ".bat"]);

export interface RegisterableToolEngine {
  registerTool(name: string, handler: (args: Record<string, unknown>) => unknown, description?: string): void;
  proc: { runCommand(cmd: string): unknown };
}

/** Discovers, manages, and binds modular agent skills from local directories. */
export class SkillManager {
  customStoragePath: string;
  readonly skillsDirs: string[];
  private readonly skills = new Map<string, Skill>();

  constructor(options: { skillsDirs?: string[]; customStoragePath?: string } = {}) {
    this.customStoragePath = path.resolve(
      options.customStoragePath ??
        process.env.FRONTIER_SKILLS_PATH ??
        path.join(os.homedir(), ".gemini", "config", "skills"),
    );

    const dirs: string[] = [this.customStoragePath];
    if (options.skillsDirs) {
      for (const d of options.skillsDirs) dirs.push(path.resolve(d));
    }
    const workspaceSkills = path.join(process.cwd(), ".agent", "skills");
    if (fs.existsSync(workspaceSkills)) {
      dirs.push(path.resolve(workspaceSkills));
    }

    this.skillsDirs = dirs;
    this.discover();
  }

  /** Configure where skills are stored and re-scan directories. */
  setSkillsDirectory(dirPath: string): void {
    const resolved = path.resolve(dirPath);
    fs.mkdirSync(resolved, { recursive: true });
    this.customStoragePath = resolved;
    if (!this.skillsDirs.includes(resolved)) {
      this.skillsDirs.unshift(resolved);
    }
    this.discover();
  }

  /** Scan configured skill directories for `SKILL.md` definitions. */
  discover(): Record<string, Skill> {
    this.skills.clear();

    for (const sDir of this.skillsDirs) {
      if (!fs.existsSync(sDir) || !fs.statSync(sDir).isDirectory()) continue;
      for (const dirent of fs.readdirSync(sDir, { withFileTypes: true })) {
        if (!dirent.isDirectory()) continue;
        const folder = path.join(sDir, dirent.name);
        const skillMd = path.join(folder, "SKILL.md");
        if (!fs.existsSync(skillMd)) continue;

        const parsed = this.parseSkillFile(folder, skillMd);
        if (parsed && !this.skills.has(parsed.name)) {
          this.skills.set(parsed.name, parsed);
        }
      }
    }

    return Object.fromEntries(this.skills.entries());
  }

  private parseSkillFile(folder: string, skillMd: string): Skill | null {
    let content = "";
    try {
      content = fs.readFileSync(skillMd, "utf8");
    } catch {
      return null;
    }

    let name = path.basename(folder);
    let description = "Agent operational skill specification.";
    let instructions = content;

    const match = FRONTMATTER_REGEX.exec(content);
    if (match) {
      const fmText = match[1];
      instructions = content.slice(match[0].length).trim();
      for (const line of fmText.split(/\r?\n/)) {
        if (line.startsWith("name:")) {
          name = line.slice("name:".length).trim().replace(/^["']|["']$/g, "");
        } else if (line.startsWith("description:")) {
          description = line.slice("description:".length).trim().replace(/^["']|["']$/g, "");
        }
      }
    }

    const scripts: Record<string, string> = {};
    const scriptsDir = path.join(folder, "scripts");
    if (fs.existsSync(scriptsDir) && fs.statSync(scriptsDir).isDirectory()) {
      for (const item of fs.readdirSync(scriptsDir, { withFileTypes: true })) {
        if (item.isFile() && SCRIPT_EXTENSIONS.has(path.extname(item.name))) {
          scripts[item.name] = path.join(scriptsDir, item.name);
        }
      }
    }

    return { name, description, path: folder, skillFile: skillMd, instructions, scripts };
  }

  getSkill(name: string): Skill | undefined {
    return this.skills.get(name);
  }

  listSkills(): Array<Record<string, unknown>> {
    return Array.from(this.skills.values()).map((s) => ({
      name: s.name,
      description: s.description,
      path: s.path,
      scripts: Object.keys(s.scripts),
    }));
  }

  /** Install a skill folder containing `SKILL.md` into machine skill storage. */
  installSkill(sourceDir: string, targetDir?: string): Skill {
    const src = path.resolve(sourceDir);
    if (!fs.existsSync(src) || !fs.statSync(src).isDirectory()) {
      throw new HarnessError(`Skill source directory not found: '${src}'`);
    }
    if (!fs.existsSync(path.join(src, "SKILL.md"))) {
      throw new HarnessError(`Source directory '${src}' does not contain a SKILL.md file.`);
    }

    const destBase = path.resolve(targetDir ?? this.customStoragePath);
    fs.mkdirSync(destBase, { recursive: true });
    const dest = path.join(destBase, path.basename(src));
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(src, dest, { recursive: true });

    this.discover();
    const installed = Array.from(this.skills.values()).find((s) => path.resolve(s.path) === dest);
    if (!installed) {
      throw new HarnessError(`Failed to load installed skill '${path.basename(src)}'.`);
    }
    return installed;
  }

  /** Bind discovered skill scripts onto a `ToolEngine`. */
  registerToolsToEngine(engine: RegisterableToolEngine): number {
    let registered = 0;
    for (const [skillName, skill] of this.skills.entries()) {
      for (const [scriptName, scriptPath] of Object.entries(skill.scripts)) {
        const stem = path.basename(scriptName, path.extname(scriptName));
        const toolId = `skill_${skillName.replace(/-/g, "_")}_${stem}`;
        const ext = path.extname(scriptName).toLowerCase();
        const runner = ext === ".js" || ext === ".mjs" || ext === ".cjs" ? "node" : ext === ".py" ? "python" : "";

        engine.registerTool(
          toolId,
          (args) => {
            const flags = Object.entries(args).map(([k, v]) => `--${k}=${String(v)}`);
            const cmd = runner ? `${runner} "${scriptPath}" ${flags.join(" ")}` : `"${scriptPath}" ${flags.join(" ")}`;
            return engine.proc.runCommand(cmd.trim());
          },
          `Execute skill script '${scriptName}' from '${skillName}'.`,
        );
        registered += 1;
      }
    }
    return registered;
  }

  /** Synthesize Markdown summary of available skills for LLM system prompts. */
  getSystemPromptAddon(): string {
    if (this.skills.size === 0) return "";
    const lines = ["\n# Available Agent Skills\n"];
    for (const s of this.skills.values()) {
      lines.push(`- **${s.name}**: ${s.description}`);
    }
    return lines.join("\n");
  }
}
