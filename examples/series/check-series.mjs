import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { seriesKey } = await import(pathToFileURL(join(process.argv[2], "series.mjs")));
assert.equal(seriesKey("  ORBIT Ⅱ  "), "orbit ii");
assert.equal(seriesKey("Orbit Ⅱ"), seriesKey("Orbit II"));
assert.notEqual(seriesKey("Orbit II"), seriesKey("Orbit III"));
assert.equal(seriesKey(" A  B "), "a  b");
console.log("Series checks passed");
