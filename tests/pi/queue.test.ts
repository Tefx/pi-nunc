import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fixture, publicSelection, repository } from "../live/fixtures.js";
import { childEnvironment } from "../../bench/live/host.js";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

for (const mode of ["rpc", "tui"] as const) test(`bounded downstream stdin -> actual stock ${mode}: freeze, threshold, queues/editor and cancellation`, { timeout: 115000 }, async () => {
  const input = await fixture(); input.observations = [mode === "rpc" ? "stock_rpc" : "stock_tui"]; input.target.cleanup = "remove";
  const options = { cwd: repository, encoding: "utf8" as const, timeout: 105000, maxBuffer: 64_000_000, env: childEnvironment(repository + "/.scratch") };
  try {
    const preflight = spawnSync(process.execPath, ["scripts/verify-live.mjs", "--preflight"], { ...options, input: JSON.stringify(publicSelection(input)) });
    assert.equal(preflight.status, 0, preflight.stderr); input.receipt = JSON.parse(preflight.stdout).receipt;
    const result = spawnSync(process.execPath, ["scripts/verify-live.mjs", "--observe-stock"], { ...options, input: JSON.stringify(publicSelection(input)) });
    let report;
    try { report = JSON.parse(result.stdout); }
    catch { assert.fail(`Invalid stock observation report (exit ${result.status}): ${result.stderr || result.error || result.stdout.slice(0, 2000)}`); }
    if (result.status !== 0) {
      // The supervisor's receipt only includes a reason code on failure. Read
      // the isolated observer's terminal error before removing fixture state.
      const stock = join(input.target.stateRoot, "stock");
      const dirs = await readdir(stock, { withFileTypes: true }).catch(() => []);
      const details = await Promise.all(dirs.filter(dir => dir.isDirectory()).map(async dir => {
        try { return JSON.parse(await readFile(join(stock, dir.name, "result.json"), "utf8")).error?.message; }
        catch { return undefined; }
      }));
      assert.fail(`Stock ${mode} exited ${result.status}: ${[report.reason, ...details, result.stderr, result.error?.message].filter(Boolean).join(" · ")}`);
    }
    assert.equal(report.stock.length, 1); assert.equal(report.cleanup, "removed");
    assert(report.stock[0].evidence["wire.json"].length > 0); assert(report.stock[0].evidence["result.json"].cleanup.childrenExited);
    console.log(JSON.stringify({ mode, observed: report.stock[0].status, requests: report.stock[0].requests, cleanup: report.cleanup, memoryQuality: "UNPROVEN (controlled service)" }));
  } finally { await rm(input.target.stateRoot, { recursive: true, force: true }); }
});
