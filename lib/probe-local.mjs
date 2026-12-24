// --record authorizes the identical offline speech fixture to refresh on
// demand. Removing parakeet-probe.json revokes that authorization.
import { probeLocal } from "./capabilities.mjs";

try {
  if (process.argv.length > 3 || (process.argv.length === 3 && process.argv[2] !== "--record"))
    throw Error("Usage: node lib/probe-local.mjs [--record]");
  console.log(JSON.stringify(await probeLocal(process.argv[2] === "--record")));
} catch (e) {
  console.error(e.code ? "Local probe failed (" + e.code + ")." : e.message);
  process.exitCode = 1;
}
