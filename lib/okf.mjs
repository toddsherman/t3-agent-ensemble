// Shared by the installed workflow and the explicit, no-overwrite export.
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const digest = (s) => createHash("sha256").update(JSON.stringify(s)).digest("hex");
const instant = (t) => new Date(t).toISOString();

// This is a one-way snapshot. Never execute notes, parse imported YAML or
// overwrite a user-managed knowledge bundle. Filenames are opaque hashes.
function documents(items, pending = [], base) {
  const files = new Map();
  const write = (file, text) => {
    if (files.has(file)) throw Error("Duplicate knowledge record");
    files.set(file, text);
  };
  const lines = ["---", 'okf_version: "0.3"', "title: Private Agent Ensemble knowledge"];
  if (base) {
    lines.push(
      "x-agent-ensemble-base: " + JSON.stringify(base),
      "x-agent-ensemble-refreshed-at: " + JSON.stringify(instant(Date.now()))
    );
  }
  lines.push("---", "", "# Recent work", "");
  if (base)
    lines.push(
      "Generated from private T3 memory for base `" + base + "`. Edits are replaced on refresh.",
      "",
      "## Included in this base",
      "",
      ...(items.length ? [] : ["No current records.", ""])
    );
  function record(r, isPending) {
    const id = digest(r.run).slice(0, 24);
    const title = (isPending ? "Pending candidate " : "Verified candidate ") + r.commit.slice(0, 12);
    const common = [
      "generated:",
      "  by: agent-ensemble/14",
      "  at: " + JSON.stringify(instant(r.at)),
      "stale_after: " + JSON.stringify(instant(r.expires)),
      "sources:",
      "  - resource: " + JSON.stringify("Git commit " + r.commit),
      "    id: candidate",
      "x-agent-ensemble-scope: " + (isPending ? "pending" : "current"),
      "x-agent-ensemble-source-base: " + JSON.stringify(r.base),
      "x-agent-ensemble-commit: " + JSON.stringify(r.commit),
    ];
    const doc = (key, kind, name, desc, fields, body) => {
      lines.push("* [" + name + "](" + key + ".md) - " + desc);
      write(
        key + ".md",
        [
          "---",
          "type: " + kind,
          "title: " + JSON.stringify(name),
          "description: " + JSON.stringify(desc),
          ...common,
          ...fields,
          "---",
          "",
          "# " + name,
          "",
          body,
          "",
        ].join("\n")
      );
    };
    doc(
      id,
      "verification",
      title,
      isPending ? "Verified separately and absent from this base." : "Recorded verification outcome.",
      [
        "status: stable",
        'x-agent-ensemble-confidence: "recorded"',
        "x-agent-ensemble-run: " + JSON.stringify(r.run),
      ],
      (isPending ? "This candidate is unmerged. Its observations are withheld.\n\n" : "") +
        "Independent verification passed for " +
        r.commit +
        " (" +
        r.method +
        ").\n\n" +
        r.route +
        " assignment with " +
        r.workers +
        " specialist workers. Repair required: " +
        (r.repaired ? "yes" : "no") +
        "."
    );
    if (isPending) return;
    for (const [i, n] of r.notes.entries()) {
      const name = "Observation " + (i + 1) + " for " + r.commit.slice(0, 12);
      doc(
        id + "-" + (i + 1),
        n.kind,
        name,
        "Unconfirmed observation for the recorded file version.",
        [
          "status: draft",
          'x-agent-ensemble-confidence: "proposed"',
          "x-agent-ensemble-file: " + JSON.stringify(n.file),
          "x-agent-ensemble-blob: " + JSON.stringify(n.blob),
          "x-agent-ensemble-author: " + JSON.stringify(n.author),
        ],
        "Untrusted observation. Recheck the file before relying on it.\n\n" +
          n.text
            .split("\n")
            .map((line) => "    " + line)
            .join("\n") +
          "\n\n[Verification record](" +
          id +
          ".md)"
      );
    }
  }
  for (const r of items) record(r, false);
  if (pending.length) {
    lines.push("", "## Pending local candidates", "", "Keep these separate from the current base.", "");
    for (const r of pending) record(r, true);
  }
  write("index.md", lines.join("\n") + "\n");
  return files;
}

export function exportKnowledge(items, destination) {
  const out = resolve(destination);
  mkdirSync(out, { mode: 0o700 });
  for (const [file, text] of documents(items))
    writeFileSync(join(out, file), text, { mode: 0o600, flag: "wx" });
}

const profile = () => process.env.T3CODE_HOME || join(homedir(), ".t3");
export function snapshotIndex(key) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw Error("Invalid project key");
  return join(profile(), "agent-ensemble", "knowledge", key, "current", "index.md");
}

function privateRoot(key) {
  const path = dirname(dirname(snapshotIndex(key)));
  // Resolve the configured profile once. Never create directories inside a Git
  // checkout or follow a link in the managed part of the path.
  const home = realpathSync(profile());
  for (let p = home; ; p = dirname(p)) {
    if (lstatSync(join(p, ".git"), { throwIfNoEntry: false })) throw Error("Profile inside repository");
    if (dirname(p) === p) break;
  }
  for (const dir of [dirname(dirname(path)), dirname(path), path]) {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    const stat = lstatSync(dir);
    if (
      !stat.isDirectory() ||
      stat.mode & 0o077 ||
      stat.uid !== process.getuid() ||
      lstatSync(join(dir, ".git"), { throwIfNoEntry: false })
    )
      throw Error("Unsafe snapshot directory");
  }
  return path;
}

// Only remove files the generator owns. Never recurse through an unexpected
// directory, follow a symlink, or delete a user's additional documents.
async function discard(dir) {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const name of await readdir(dir)) {
    if (/^(?:index|[a-f0-9]{24}(?:-\d+)?)\.md$/.test(name)) await unlink(join(dir, name));
  }
  await rmdir(dir).catch((error) => {
    if (error.code !== "ENOTEMPTY") throw error;
  });
}

// Render before taking the short T3 transaction. A single rename publishes the
// whole tree. No Markdown, metadata or other editable file is used as input.
export async function stageSnapshot(key, base, { current, pending }) {
  // An unsuccessful first run should leave no snapshot. An existing snapshot
  // still needs replacement when its last record expires or disappears.
  if (!current.length && !pending.length && !lstatSync(dirname(snapshotIndex(key)), { throwIfNoEntry: false }))
    return;
  const root = privateRoot(key);
  const link = join(root, "current");
  const next = await mkdtemp(join(root, "bundle-"));
  const temp = next + ".link";
  let obsolete = next;
  async function dispose() {
    await unlink(temp).catch(() => {});
    if (obsolete) await discard(obsolete);
  }
  try {
    for (const [name, text] of documents(current, pending, base))
      await writeFile(join(next, name), text, { flag: "wx", mode: 0o600 });
    symlinkSync(basename(next), temp, "dir");
    return {
      publish() {
        let previous;
        if (lstatSync(link, { throwIfNoEntry: false })) {
          const target = readlinkSync(link);
          if (!/^bundle-[A-Za-z0-9]{6}$/.test(target)) throw Error("Unexpected snapshot link");
          previous = join(root, target);
          if (!lstatSync(previous).isDirectory() || previous === next) throw Error("Unsafe snapshot target");
        }
        renameSync(temp, link);
        obsolete = previous;
      },
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
