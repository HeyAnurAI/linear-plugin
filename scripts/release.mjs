/**
 * Releases this plugin: tests, then one ES module built from src/index.ts,
 * then a GitHub release `v<version>` with it and manifest.json. Anur's feed
 * picks a release up by the version it names (plugins.json in
 * HeyAnurAI/plugin-feed), checks it, and signs it.
 *
 *   pnpm release          needs a clean, pushed main and a version not yet released
 *   pnpm build            dist/<id>-<version>.mjs only
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { build } from "rolldown";

const root = path.resolve(import.meta.dirname, "..");
const manifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8"));
const file = path.join(root, "dist", `${manifest.id}-${manifest.version}.mjs`);
const sh = (cmd, ...args) => execFileSync(cmd, args, { cwd: root, encoding: "utf8" }).trim();

mkdirSync(path.dirname(file), { recursive: true });
await build({
  input: path.join(root, "src", "index.ts"),
  platform: "node",
  logLevel: "silent",
  output: { file, format: "esm" },
});
console.log(`Built ${path.relative(root, file)}`);
if (process.argv[2] !== "release") process.exit(0);

if (sh("git", "status", "--porcelain")) throw new Error("Commit or drop your changes first.");
sh("git", "fetch", "-q", "origin", "main");
if (sh("git", "rev-parse", "HEAD") !== sh("git", "rev-parse", "origin/main"))
  throw new Error("Release from main as pushed: pull or push first.");
const tag = `v${manifest.version}`;
if (sh("git", "tag", "--list", tag) || sh("git", "ls-remote", "--tags", "origin", tag))
  throw new Error(`${tag} is out already: bump "version" in manifest.json.`);
execFileSync("pnpm", ["test"], { cwd: root, stdio: "inherit" });
execFileSync(
  "gh",
  ["release", "create", tag, file, "manifest.json", "--title", `${manifest.name} ${manifest.version}`, "--notes", ""],
  { cwd: root, stdio: "inherit" },
);
console.log(`✓ Released ${manifest.id} ${manifest.version}: name it in HeyAnurAI/plugin-feed's plugins.json.`);
