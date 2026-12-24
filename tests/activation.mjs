import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, symlinkSync } from "node:fs";

const helper = fileURLToPath(new URL("../pilot-activation.mjs", import.meta.url));
function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), "pilot enrollment "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    PATH: cwd + ":" + process.env.PATH,
  };
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=t@example.invalid", ...args], {
      cwd,
      env,
      encoding: "utf8",
    }).trim();
  git("init", "-q");
  writeFileSync(join(cwd, "t3"), "#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)))\n", {
    mode: 0o755,
  });
  const path = join(cwd, "AGENTS.md");
  const original = "Existing instructions with no trailing newline.";
  writeFileSync(path, original);
  const commit = () => {
    git("add", ".");
    git("commit", "-qm", "fixture");
  };
  commit();
  function call(command, key, input = "") {
    const r = spawnSync(process.execPath, [helper, command, ...(key ? [key] : [])], {
      cwd,
      env,
      input,
      encoding: "utf8",
    });
    return { status: r.status, out: r.stdout.trim(), error: r.stderr };
  }
  return { path, call, original, commit, cwd, git };
}
test("v13 / activation requires explicit enrollment, pins the root and supports reversal", (t) => {
  const { path, call, original, commit, git } = setup(t);
  assert.equal(call("status").out, "disabled");
  assert.equal(call("start", "one", "test").status, 1);
  assert.equal(call("enable").status, 0);
  assert.match(call("status").out, /blocked/);
  assert.equal(call("start", "one", "test").status, 1);
  assert.equal(call("enable").status, 0);
  assert.equal(readFileSync(path, "utf8").split("<!-- agent-ensemble:begin -->").length, 2);
  commit();
  assert.equal(call("status").out, "ready");
  const text = "Add export with $(echo text) & quotes ' and newlines.\nInclude tests.";
  const invocation = call("start", "one", text);
  assert.equal(invocation.status, 0, invocation.error);
  const args = JSON.parse(invocation.out);
  assert.deepEqual(args.slice(0, 4), ["workflow", "start", "agent-ensemble", "--key"]);
  assert.equal(JSON.parse(args[6]).goal, text);
  assert.equal(JSON.parse(args[6]).confirmPlan, true);
  assert.equal(call("start", "one", text).out, invocation.out);
  assert.notEqual(call("start", "two", text).out, invocation.out);
  assert.equal(call("start", "../bad", text).status, 1);
  assert.equal(call("start", "one", "").status, 1);
  git("config", "--local", "--unset", "teamPilot.activation");
  assert.equal(call("status").out, "disabled");
  assert.equal(call("enable").status, 0);
  assert.equal(call("disable").status, 0);
  assert.equal(readFileSync(path, "utf8"), original);
  assert.equal(call("status").out, "disabled");
});
test("v13 / activation protects changed instructions and rejects symlinks", (t) => {
  const { path, call, original, cwd } = setup(t);
  writeFileSync(path, original + " edits");
  assert.equal(call("enable").status, 1);
  assert.equal(readFileSync(path, "utf8"), original + " edits");
  writeFileSync(path, original);
  assert.equal(call("enable").status, 0);
  const modified = readFileSync(path, "utf8").replace("## Agent Ensemble", "## Custom");
  writeFileSync(path, modified);
  assert.equal(call("disable").status, 1);
  assert.equal(readFileSync(path, "utf8"), modified);
  assert.equal(call("status").out, "disabled");
  rmSync(path);
  symlinkSync(join(cwd, "t3"), path);
  assert.equal(call("enable").status, 1);
});

test("Agent Ensemble recognizes a prior enrollment and removes only its instruction block", (t) => {
  const { call, path, original, commit } = setup(t);
  assert.equal(call("enable").status, 0);
  const earlier = readFileSync(path, "utf8").replaceAll("Agent Ensemble", "Team Pilot").replaceAll("agent-ensemble", "team-pilot");
  writeFileSync(path, earlier);
  commit();
  assert.equal(call("status").out, "ready");
  assert.equal(JSON.parse(call("start", "legacy", "test").out)[2], "agent-ensemble");
  assert.equal(call("disable").status, 0);
  assert.equal(readFileSync(path, "utf8"), original);
});
