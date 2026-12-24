import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { snapshotIndex, stageSnapshot } from "../lib/okf.mjs";

function profile(t) {
  const prev = process.env.T3CODE_HOME;
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ensemble-okf-")));
  const home = join(dir, "profile");
  mkdirSync(home);
  process.env.T3CODE_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.T3CODE_HOME;
    else process.env.T3CODE_HOME = prev;
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, home };
}

const base = "a".repeat(40);
const key = "b".repeat(64);
const record = {
  run: "test",
  base,
  commit: "c".repeat(40),
  at: Date.now(),
  expires: Date.now() + 60000,
  method: "pinned",
  repaired: false,
  route: "solo",
  workers: 0,
  notes: [
    {
      file: "library.js",
      kind: "dependency",
      text: "Check spelling",
      author: "integrate",
      blob: "d".repeat(40),
    },
  ],
};
const current = { current: [record], pending: [] };
const pending = { current: [], pending: [record] };

test("B36 / publish a complete bundle, discard an abandoned update and isolate projects", async (t) => {
  profile(t);
  const index = snapshotIndex(key);
  const first = await stageSnapshot(key, base, pending);
  assert.equal(existsSync(index), false);
  first.publish();
  await first.dispose();
  const old = readFileSync(index, "utf8");
  assert.match(old, /Pending local candidates/);
  assert.doesNotMatch(old, /Observation/);
  const abandoned = await stageSnapshot(key, base, current);
  assert.equal(readFileSync(index, "utf8"), old);
  await abandoned.dispose();
  await assert.rejects(stageSnapshot(key, base, { current: [record, record], pending: [] }), /Duplicate/);
  assert.equal(readFileSync(index, "utf8"), old);
  const other = await stageSnapshot("e".repeat(64), record.commit, current);
  other.publish();
  await other.dispose();
  assert.equal(readFileSync(index, "utf8"), old);
  const next = await stageSnapshot(key, record.commit, current);
  next.publish();
  await next.dispose();
  const updated = readFileSync(index, "utf8");
  assert.match(updated, /Observation/);
  assert.doesNotMatch(updated, /Pending local candidates/);
  const links = Array.from(updated.matchAll(/\]\(([^)]+)\)/g), (m) => m[1]);
  assert.equal(links.length, 2);
  assert.ok(links.every((page) => existsSync(join(dirname(index), page))));
  assert.equal(readdirSync(dirname(dirname(index))).length, 2);
});

test("B36 / refuse a Git checkout, unsafe parent, symlink and non-project key", async (t) => {
  const { home, dir } = profile(t);
  mkdirSync(join(dir, ".git"));
  await assert.rejects(stageSnapshot(key, base, pending), /inside repository/);
  rmSync(join(dir, ".git"), { recursive: true });
  const root = join(home, "agent-ensemble");
  mkdirSync(root, { mode: 0o700 });
  symlinkSync(dir, join(root, "knowledge"));
  await assert.rejects(stageSnapshot(key, base, pending), /Unsafe/);
  assert.equal(existsSync(join(dir, key)), false);
  await assert.rejects(stageSnapshot("../user", base, pending), /Invalid/);
});

test("B36 / private path lookup resolves aliases without opening the database or creating a bundle", (t) => {
  const { home, dir } = profile(t);
  const project = join(dir, "project");
  mkdirSync(project);
  const alias = join(dir, "alias");
  symlinkSync(project, alias);
  const cli = fileURLToPath(new URL("../team-context.mjs", import.meta.url));
  const expected = snapshotIndex(createHash("sha256").update(JSON.stringify(project)).digest("hex"));
  for (const path of [project, alias])
    assert.equal(
      execFileSync(process.execPath, [cli, "--project", path, "--okf-path"], { encoding: "utf8" }).trim(),
      expected
    );
  assert.deepEqual(readdirSync(home), []);
});
