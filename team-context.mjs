#!/usr/bin/env node
// Local, explicit access to private Agent Ensemble knowledge and message bodies.
// The ordinary report never loads the message bodies or project notes.
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { exportKnowledge, snapshotIndex } from "./lib/okf.mjs";
import { parseArgs } from "node:util";
import { join, isAbsolute } from "node:path";
import { homedir } from "node:os";

export { exportKnowledge };
const digest = (s) => createHash("sha256").update(JSON.stringify(s)).digest("hex");
const hex = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function knowledge(db, project, today = Date.now()) {
  const root = realpathSync(project);
  const git = (...args) =>
    execFileSync("git", ["--no-optional-locks", "--no-replace-objects", "--literal-pathspecs", ...args], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  if (root !== git("rev-parse", "--show-toplevel")) throw Error("Use the Git project root");
  const base = git("rev-parse", "HEAD^{commit}");
  const row = db
    .prepare("SELECT value_json FROM workflow_store WHERE key=?")
    .get("team-pilot/v12/project/" + digest(root));
  const items = [];
  for (const r of JSON.parse(row?.value_json ?? "[]")) {
    if (!hex.test(r.commit) || !Number.isSafeInteger(r.expires) || r.expires <= today) continue;
    try {
      if (git("merge-base", base, r.commit) !== r.commit) continue;
      const notes = r.notes.filter((n) => {
        if (!hex.test(n.blob) || !n.file || isAbsolute(n.file) || n.file.split("/").includes(".."))
          return false;
        const match = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(git("ls-tree", "-z", base, "--", n.file));
        return match && match[1] === n.blob;
      });
      items.push({ ...r, notes });
    } catch {
      /* A pruned or unrelated commit offers no dependable context. */
    }
  }
  return items;
}

export function messages(db, project, run, filter = "") {
  if (!run) throw Error("Supply a workflow run ID with --messages");
  const row = db
    .prepare(
      "SELECT json_extract(input_json,'$.project') project FROM workflow_runs WHERE workflow IN ('agent-ensemble','team-pilot') AND run_id=?"
    )
    .get(run);
  if (!row?.project || realpathSync(row.project) !== realpathSync(project))
    throw Error("No matching project and run");
  return db
    .prepare(
      "SELECT result_json FROM workflow_steps WHERE run_id=? AND name GLOB 'post.*' AND status='completed' ORDER BY started_at,rowid"
    )
    .all(run)
    .flatMap((x) => JSON.parse(x.result_json ?? "[]"))
    .filter((m) => m.specversion === "1.0" && JSON.stringify(m).toLowerCase().includes(filter.toLowerCase()));
}

if (import.meta.main) {
  const { values: v } = parseArgs({
    options: {
      db: { type: "string" },
      project: { type: "string" },
      messages: { type: "string" },
      search: { type: "string" },
      okf: { type: "string" },
      "okf-path": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (v.help) {
    console.log(
      "node team-context.mjs --project PATH [--okf-path | --okf NEW_PRIVATE_DIR | --messages RUN_ID [--search TEXT]] [--db FILE]"
    );
    process.exit(0);
  }
  if (
    !v.project ||
    !isAbsolute(v.project) ||
    (v.search && !v.messages) ||
    [v.messages, v.okf, v["okf-path"]].filter(Boolean).length > 1
  )
    throw Error("Specify one absolute project root and one operation. See --help.");
  if (v["okf-path"]) {
    if (v.db) throw Error("--okf-path uses the active T3 profile");
    console.log(snapshotIndex(digest(realpathSync(v.project))));
    process.exit(0);
  }
  const db = new DatabaseSync(
    v.db ?? join(process.env.T3CODE_HOME || join(homedir(), ".t3"), "userdata", "statev2.sqlite"),
    { readOnly: true, timeout: 3000 }
  );
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    if (v.messages) console.log(JSON.stringify(messages(db, v.project, v.messages, v.search), null, 2));
    else {
      const data = knowledge(db, v.project);
      if (v.okf) {
        exportKnowledge(data, v.okf);
        console.log("Wrote a private OKF snapshot with " + data.length + " verified records.");
      } else console.log(JSON.stringify(data, null, 2));
    }
  } finally {
    db.close();
  }
}
