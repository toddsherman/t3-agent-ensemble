// Even when run individually, simulations must never write knowledge into a live profile.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

const home = mkdtempSync(join(tmpdir(), "ensemble-profile-"));
process.env.T3CODE_HOME = home;
process.env.TEAM_PILOT_TEST = "1";
after(() => rmSync(home, { recursive: true, force: true }));
