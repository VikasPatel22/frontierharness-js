import fs from "node:fs";
import path from "node:path";

fs.mkdirSync("dist/esm", { recursive: true });
fs.mkdirSync("dist/cjs", { recursive: true });

fs.writeFileSync("dist/esm/package.json", JSON.stringify({ type: "module" }, null, 2) + "\n");
fs.writeFileSync("dist/cjs/package.json", JSON.stringify({ type: "commonjs" }, null, 2) + "\n");

for (const cliPath of [path.join("dist", "cjs", "cli.js"), path.join("dist", "esm", "cli.js")]) {
  if (fs.existsSync(cliPath)) {
    const raw = fs.readFileSync(cliPath, "utf8");
    if (!raw.startsWith("#!/usr/bin/env node")) {
      fs.writeFileSync(cliPath, `#!/usr/bin/env node\n${raw}`);
    }
  }
}
