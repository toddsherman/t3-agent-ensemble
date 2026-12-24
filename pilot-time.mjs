#!/usr/bin/env node
// Opt-in local stopwatch. No timers run in the background and no T3 data is changed.
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { report } from "./pilot-report.mjs";
import { summary } from "./measurement/summary.mjs";
import { attention } from "./measurement/attention.mjs";
import { fieldPair } from "./measurement/field.mjs";

const help = `node pilot-time.mjs start NAME steering|review
node pilot-time.mjs stop NAME
node pilot-time.mjs discard NAME
node pilot-time.mjs show NAME
node pilot-time.mjs finish NAME RUN_ID
node pilot-time.mjs compare SOLO_NAME TEAM_NAME
node pilot-time.mjs pair PAIR_NAME SOLO_RUN_ID TEAM_RUN_ID [--comparable]
node pilot-time.mjs field PAIR_NAME

Use a fresh short name per assignment. Start only while actively working.
Stop before waiting. Repeat as needed. Discard drops only the open interval.
Finish after review. Pair two real assignments even without timers.
Use --comparable only after checking scope and acceptance criteria.
Compare is the equivalent confirmation for two finished timer labels.`;
const requireValue = (ok, message) => {
  if (!ok) throw new Error(message);
};
const validName = (n) => typeof n === "string" && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(n);
function openStore(root) {
  const dir = join(root, "team-pilot", "attention");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const privatePath = (path, isDir) => {
    const stat = lstatSync(path);
    requireValue(
      (isDir ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
        !(stat.mode & 0o077) &&
        stat.uid === process.getuid(),
      "Expected a private timer store.",
    );
  };
  privatePath(dir, true);
  const path = join(dir, "sessions.sqlite");
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  privatePath(path, false);
  return new DatabaseSync(path, { timeout: 3000 });
}

export function measure(
  args,
  {
    root = process.env.T3CODE_HOME || join(homedir(), ".t3"),
    now = Date.now,
    lookup = (id) => report(join(root, "userdata", "statev2.sqlite"), { run: id })[0],
  } = {},
) {
  const [command, name, arg] = args;
  const arity = { start: 3, stop: 2, discard: 2, show: 2, finish: 3, compare: 3, pair: 4, field: 2 };
  const confirm = command === "pair" && args.length === 5 && args[4] === "--comparable";
  requireValue(validName(name) && Object.hasOwn(arity, command) && (args.length === arity[command] || confirm), help);
  if (command === "pair") requireValue(arg && args[3] && arg !== args[3], help);
  if (command === "compare") requireValue(validName(arg) && arg !== name, help);
  if (command === "finish") requireValue(typeof arg === "string" && !!arg.trim(), help);
  if (command === "start") requireValue(["steering", "review"].includes(arg), help);
  const db = openStore(root);
  try {
    db.exec(`BEGIN IMMEDIATE;
 CREATE TABLE IF NOT EXISTS sessions (name TEXT PRIMARY KEY, run TEXT UNIQUE) STRICT;
 CREATE TABLE IF NOT EXISTS pairs (name TEXT PRIMARY KEY, solo TEXT NOT NULL UNIQUE, team TEXT NOT NULL UNIQUE,
   comparable INTEGER NOT NULL CHECK(comparable IN (0,1)), CHECK(solo <> team)) STRICT;
 CREATE TABLE IF NOT EXISTS spans (name TEXT NOT NULL REFERENCES sessions(name), kind TEXT NOT NULL CHECK(kind IN ('steering','review')), startMs INTEGER NOT NULL CHECK(startMs>=0), endMs INTEGER CHECK(endMs>=startMs)) STRICT;
 CREATE UNIQUE INDEX IF NOT EXISTS active ON spans ((1)) WHERE endMs IS NULL;`);
    const current = () => db.prepare("SELECT name,kind,startMs FROM spans WHERE endMs IS NULL").get();
    const row = (n) => db.prepare("SELECT run FROM sessions WHERE name=?").get(n);
    const spans = (n) => db.prepare("SELECT kind,startMs,endMs FROM spans WHERE name=? AND endMs IS NOT NULL").all(n);
    const getRun = (id) => {
      const run = lookup(id);
      requireValue(
        run?.run === id && ["agent-ensemble", "team-pilot"].includes(run.workflow) && run.ended && run.projectKey,
        "Expected a settled Agent Ensemble run from the local journal.",
      );
      return run;
    };
    const open = current();
    const session = row(name);
    let output;
    if (command === "pair" || command === "field") {
      const saved = db.prepare("SELECT solo,team,comparable FROM pairs WHERE name=?").get(name);
      if (command === "pair") {
        requireValue(!saved || (saved.solo === arg && saved.team === args[3]), "This pair name is already in use.");
        if (!saved) {
          const used = db
            .prepare("SELECT 1 FROM pairs WHERE solo IN (?,?) OR team IN (?,?)")
            .get(arg, args[3], arg, args[3]);
          requireValue(!used, "A run is already enrolled in another pair.");
          db.prepare("INSERT INTO pairs VALUES (?,?,?,?)").run(name, arg, args[3], Number(confirm));
        } else if (confirm) db.prepare("UPDATE pairs SET comparable=1 WHERE name=?").run(name);
      } else requireValue(saved, "Unknown field pair.");
      const pair = db.prepare("SELECT solo,team,comparable FROM pairs WHERE name=?").get(name);
      const a = getRun(pair.solo),
        b = getRun(pair.team);
      const recorded = (id) => {
        const timer = db.prepare("SELECT name FROM sessions WHERE run=?").get(id);
        return timer ? spans(timer.name) : [];
      };
      requireValue(a.route !== "team" && b.route !== "solo", "Select the solo run first and the team run second.");
      output = fieldPair(a, b, {
        soloSpans: recorded(pair.solo),
        teamSpans: recorded(pair.team),
        comparable: !!pair.comparable,
      });
    } else if (command === "compare") {
      const other = row(arg);
      requireValue(session?.run && other?.run, "Finish both timers before comparing.");
      const a = getRun(session.run),
        b = getRun(other.run);
      requireValue(
        a.route === "solo" && b.route === "team" && a.projectKey === b.projectKey,
        "Pair one solo and one team run from the same project, in that order.",
      );
      output = fieldPair(a, b, { soloSpans: spans(name), teamSpans: spans(arg), comparable: true });
    } else {
      if (command !== "start") requireValue(session, "Unknown timer.");
      if (command !== "show") requireValue(!session?.run, "This timer is already finished.");
      if (command === "start") {
        requireValue(!open, "Stop or discard the open interval first.");
        db.prepare("INSERT OR IGNORE INTO sessions(name) VALUES (?)").run(name);
        db.prepare("INSERT INTO spans(name,kind,startMs) VALUES (?,?,?)").run(name, arg, now());
      } else if (command === "stop" || command === "discard") {
        requireValue(open?.name === name, "No open interval for this timer.");
        if (command === "stop") {
          const end = now();
          requireValue(end >= open.startMs, "Clock moved back. Discard this interval.");
          db.prepare("UPDATE spans SET endMs=? WHERE endMs IS NULL AND name=?").run(end, name);
        } else db.prepare("DELETE FROM spans WHERE endMs IS NULL AND name=?").run(name);
      } else if (command === "finish") {
        requireValue(open?.name !== name, "Stop or discard the open interval first.");
        requireValue(
          !db.prepare("SELECT 1 FROM sessions WHERE run=?").get(arg),
          "Run already linked to another timer.",
        );
        db.prepare("UPDATE sessions SET run=? WHERE name=?").run(arg, name);
      }
      const id = row(name).run;
      const active = current();
      output = id
        ? { state: "finished", ...summary(getRun(id), spans(name), null) }
        : { state: active?.name === name ? active.kind : "paused", recorded: attention(spans(name)) };
    }
    db.exec("COMMIT");
    return output;
  } finally {
    db.close();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (!args.length || args[0] === "--help") console.log(help);
  else
    try {
      console.log(JSON.stringify(measure(args), null, 2));
    } catch (e) {
      console.error(e.message);
      process.exitCode = 1;
    }
}
