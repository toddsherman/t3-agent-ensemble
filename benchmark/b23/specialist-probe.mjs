// Follow-up suggested during the fourth trial. Independent from the frozen holdout.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
const { attention } = await import(pathToFileURL(resolve(process.argv[2], "attention.mjs")));
const span = { kind: "review", startMs: 0, endMs: 5 };
assert.equal(attention([span]).activeMs, 5);
let message;
for (const kind of [["review"], "idle", ["steering"]]) {
  assert.throws(
    () => attention([{ ...span, kind }]),
    (error) => {
      message ??= error.message;
      return error instanceof TypeError && error.message === message && !/review|steering|idle/.test(error.message);
    },
  );
}
