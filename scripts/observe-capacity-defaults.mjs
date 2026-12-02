// purpose: Exercise unmodified Codex/Pi budget defaults through the real stock loader, transport and persistence.
// usage: node scripts/observe-capacity-defaults.mjs
// effects: Isolated stock RPC, fictional native authentication and controlled loopback SSE; saves evidence and cleans up.
// requires: Locked local build and stock-driver.mjs; no live model/credentials.
import assert from 'node:assert/strict';
import { StockFixture, records, text } from './stock-driver.mjs';
const f = await new StockFixture().setup({ api: 'openai-codex-responses', config: { extraction: {}, budget: {} }, compaction: { reserveTokens: 16384, keepRecentTokens: 20000 } });
let outcome = { status: 'FAIL' };
f.response = (_row, source) => source ? { text: '{"add":[],"remove":[],"priority":[],"required":[]}', outputTokens: 12000 } : 'Controlled ordinary response.';
try {
  const p = f.start();
  const old = 'Original task evidence: ' + 'a'.repeat(200000);
  const recent = 'Recent task evidence: ' + 'b'.repeat(80000);
  await p.prompt(old); await p.prompt(recent);
  assert.equal(f.requests.length, 2, 'ordinary input above the old byte budget remains usable');
  assert(!f.log.some(e => e.type === 'admission' && e.data.outcome === 'reject'));
  const mains = f.log.filter(e => e.type === 'admission' && e.data.kind === 'main');
  assert.equal(mains.length, 2);
  assert(mains.every(e => e.data.inputLimit === 271984 && e.data.plannedInputLimit === 254592));
  assert(mains.some(e => e.data.estimator === 'pi-usage-backed'));
  await p.command('compact');
  const maintenance = f.log.find(e => e.type === 'maintenance').data.result;
  assert(maintenance.ok, maintenance.message);
  assert.equal(maintenance.observations.requests, 1);
  const accounting = maintenance.observations.accounting;
  assert.equal(accounting.outputReserveTokens, 32768);
  assert.equal(accounting.outputCapTokens, 32768);
  assert.equal(accounting.extractionInputLimit, 238208);
  assert.equal(accounting.outputExceededPlan, false);
  assert.equal(maintenance.observations.usage.output, 12000);
  const extraction = f.requests.find(r => r.kind === 'maintenance');
  assert.equal(extraction.payload.max_output_tokens, accounting.outputCapTokens, 'automatic maintenance reserve is enforced on the wire');
  const source = records(extraction.payload);
  for (const body of [old, recent]) assert(source.some(r => r.messages?.some(m => text(m) === body)));
  assert(f.requests.filter(r => r.kind === 'main').every((r, index) =>
    Number.isSafeInteger(r.payload.max_output_tokens) && r.payload.max_output_tokens >= 16 &&
    r.payload.max_output_tokens === mains[index]?.data.outputCapTokens), 'main observations match the native serialized caps');
  const saved = (await p.command('get_entries')).entries;
  assert.equal(saved.filter(e => e.type === 'compaction').length, 1);
  assert.equal(saved.filter(e => e.type === 'message' && e.message.role === 'user' && text(e.message) === old).length, 1);
  await p.prompt('Continue using retained work.');
  assert.equal(f.requests.at(-1).kind, 'main');
  await p.quit();
  outcome = { status: 'PROVEN_CONTROLLED', mainInputLimit: mains[0].data.inputLimit, plannedMainInputLimit: mains[0].data.plannedInputLimit, extractionInputLimit: accounting.extractionInputLimit, outputReserve: accounting.outputReserveTokens, outputCap: accounting.outputCapTokens, observedExtractionOutput: maintenance.observations.usage.output, persistedCompactions: 1, memoryQuality: 'UNPROVEN: controlled response' };
} catch (error) { outcome.error = { message: error.message, stack: error.stack }; console.error(error); process.exitCode = 1; }
finally { await f.close(outcome); console.log(JSON.stringify({ ...outcome, ...f.artifactReceipt() })); }
