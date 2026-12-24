#!/usr/bin/env node
// Explicit enrollment only. Never install a global chat rule or commit a project file.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const marker = "<!-- agent-ensemble:begin -->";
const block =
  [
    marker,
    "## Agent Ensemble for this project",
    "",
    "For my top-level T3 chat requests to implement, fix or test code in this enrolled checkout, I am requesting the installed agent-ensemble workflow by default. Honor an explicit opt-out or a different requested workflow. Answer questions, research, planning and reviews directly.",
    "",
    "Never apply this instruction inside a workflow, worktree, delegated task, automated resume or nested assignment. Never enable enrollment yourself. If the local helper is absent or status reports disabled, use ordinary chat.",
    "",
    'From the project root run `node "$HOME/.t3/agent-ensemble/pilot-activation.mjs" status`. When ready, pass the agreed coding goal as plain text on stdin to `node "$HOME/.t3/agent-ensemble/pilot-activation.mjs" start REQUEST_KEY`. Use a fresh alphanumeric or hyphenated key per user request and reuse it on retry. Keep credentials and private records out of the goal.',
    "",
    "Use the returned run for follow-up. Present the workflow's editable plan, respect approvals, and check the final independent verdict. Do not also implement the request in chat. If enrolled but blocked, explain why and leave existing edits in place.",
    "<!-- agent-ensemble:end -->",
  ].join("\n") + "\n";
// Exact matches only. An earlier enrollment can be disabled without rewriting user edits.
const legacyBlock = block.replaceAll("Agent Ensemble", "Team Pilot").replaceAll("agent-ensemble", "team-pilot");
const fail = (message) => {
  throw new Error(message);
};
function main() {
  const [command, key, ...extra] = process.argv.slice(2);
  if (
    !["enable", "disable", "start", "status"].includes(command) ||
    extra.length ||
    (command === "start" ? !/^[A-Za-z0-9-]{1,96}$/.test(key ?? "") : key !== undefined)
  )
    fail("Use enable, status, disable or start REQUEST_KEY from a repository root");
  const project = realpathSync(process.cwd());
  const git = (...args) =>
    execFileSync("git", ["--no-optional-locks", ...args], {
      cwd: project,
      encoding: "utf8",
      timeout: 15000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  if (git("rev-parse", "--show-prefix") || git("rev-parse", "--is-inside-work-tree") !== "true")
    fail("Use the Git project root");
  const path = join(project, "AGENTS.md"),
    stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024))
    fail("Expected a regular AGENTS.md under 1 MiB");
  const before = stat ? readFileSync(path, "utf8") : "";
  if (before.includes("\uFFFD") || before.includes("\0")) fail("Expected UTF-8 instructions");
  const count = before.match(/<!-- (?:agent-ensemble|team-pilot):begin -->/g)?.length ?? 0;
  const ends = before.match(/<!-- (?:agent-ensemble|team-pilot):end -->/g)?.length ?? 0;
  const original = before.includes(legacyBlock) ? legacyBlock : block;
  const managed = count === 1 && ends === 1 && before.includes(original);
  const tag = createHash("sha256").update(project).digest("hex");
  const field = "teamPilot.activation";
  let value = "";
  try {
    value = git("config", "--local", "--get", field);
  } catch (e) {
    if (e.status !== 1) throw e;
  }
  const mainCheckout =
    realpathSync(git("rev-parse", "--absolute-git-dir")) ===
    realpathSync(git("rev-parse", "--path-format=absolute", "--git-common-dir"));
  const enabled = mainCheckout && managed && value === tag;
  const clean = () => !git("status", "--porcelain");
  if (command === "status")
    return console.log(
      !enabled ? "disabled" : clean() ? "ready" : "blocked · commit or resolve existing changes first"
    );
  if (!mainCheckout) fail("Use the main checkout only");
  if (command === "start") {
    if (!enabled || !clean()) fail("Agent Ensemble requires enrollment and a clean project root");
    const goal = readFileSync(0, "utf8").trim();
    if (!goal || goal.length > 24000 || goal.includes("\0")) fail("Expected a plain-text coding request on stdin");
    const output = execFileSync(
      "t3",
      [
        "workflow",
        "start",
        "agent-ensemble",
        "--key",
        "project-" + tag + "-" + key,
        "--input",
        JSON.stringify({ project, goal, strategy: "auto", confirmPlan: true }),
        "--json",
      ],
      { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 30000 }
    );
    return process.stdout.write(output);
  }
  if (value && value !== tag) fail("A different checkout owns the local enrollment");
  if (command === "disable" && value) git("config", "--local", "--unset-all", field);
  if ((count || ends) && !managed)
    fail("The instruction block was edited. Preserve it for manual review");
  if (command === "enable" && !managed && !clean()) fail("Resolve existing changes before enabling");
  if (command === "enable" && !managed) {
    const suffix = (before ? "\n\n" : "") + block;
    writeFileSync(path, suffix, { flag: stat ? "a" : "wx", mode: 0o644 });
  }
  if (command === "enable") git("config", "--local", field, tag);
  if (command === "disable" && managed) {
    const after = before.replace(before.includes("\n\n" + original) ? "\n\n" + original : original, "");
    if (after === "") rmSync(path);
    else {
      const temp = path + "." + randomUUID();
      try {
        writeFileSync(temp, after, { flag: "wx", mode: stat.mode & 0o777 });
        renameSync(temp, path);
      } finally {
        rmSync(temp, { force: true });
      }
    }
  }
  console.log(
    command === "enable"
      ? "Enrolled. Review and commit any instruction changes before starting."
      : "Disabled. Review any project instruction changes."
  );
}
try {
  main();
} catch (e) {
  // Child errors may contain argv including a private goal.
  console.error(
    e instanceof Error && !("cmd" in e)
      ? e.message
      : "Git or T3 command failed. Check project and workflow status before retrying with the same key."
  );
  process.exitCode = 1;
}
