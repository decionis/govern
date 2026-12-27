// Builds the extension's Govern task into build/govern: the compiled task,
// its production dependencies, and the repository's one Govern pin
// (../govern.release.json) as release.json beside task.json. The GovernCheck
// task is a server task with nothing to build and is packaged as it is.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const task = join(root, "tasks", "govern");
const out = join(root, "build", "govern");
const pin = resolve(root, "..", "govern.release.json");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const run = (args, cwd) => execFileSync(npm, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });

if (!existsSync(pin)) throw new Error(`the Govern pin is missing: ${pin}`);
run(["ci", "--no-audit", "--no-fund"], task);
run(["run", "build"], task);

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const file of ["task.json", "icon.png", "package.json", "package-lock.json"]) cpSync(join(task, file), join(out, file));
cpSync(join(task, "dist", "src"), join(out, "dist", "src"), { recursive: true });
cpSync(pin, join(out, "release.json"));
run(["ci", "--omit=dev", "--no-audit", "--no-fund"], out);
console.log(`Built the Govern task into ${out}`);
