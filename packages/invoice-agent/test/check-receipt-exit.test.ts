/**
 * scripts/check-receipt.mjs (npm run receipt:check): a caller error (no arguments, an unreadable or malformed input file)
 * exits 1, so an integrator that branches on the exit code never reads it as a decision. 2 stays reserved for a reject,
 * 3 for retry and 4 for a signed request that does not hold. No network: every case stops before reading the chain.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(PKG, 'scripts', 'check-receipt.mjs');
const RECEIPT = join(PKG, 'examples', 'accounts-payable', 'receipts', 'QDAY-2026-12-04-001.json');
const EXPECT = join(PKG, 'examples', 'accounts-payable', 'expected-QDAY-2026-12-04-001.json');
const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', cwd: PKG });

describe('receipt:check exit codes for caller errors', () => {
  it('no arguments: usage on stderr, exit 1, no decision line', () => {
    const r = run();
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /usage: npm run receipt:check/);
    assert.doesNotMatch(r.stdout, /\(decision: /);
  });

  it('a receipt file that does not exist: exit 1, not 2', () => {
    const r = run('--receipt', join(tmpdir(), 'agentfi-no-such-receipt.json'), '--expect', EXPECT, '--rpc', 'http://127.0.0.1:9');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /cannot read receipt/);
    assert.doesNotMatch(r.stdout, /\(decision: /);
  });

  it('an expected record that is not JSON: exit 1, not 2', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentfi-exit-'));
    const bad = join(dir, 'expected.json');
    writeFileSync(bad, 'chainId,vault\n44005,0x');
    const r = run('--receipt', RECEIPT, '--expect', bad, '--rpc', 'http://127.0.0.1:9');
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /cannot read expected/);
  });

  it('a decision is unchanged: a diverging amount still exits 2 with a decision line, before reading the chain', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentfi-exit-'));
    const exp = join(dir, 'expected.json');
    writeFileSync(exp, JSON.stringify({ chainId: 44005, vault: '0xA0BfD474378bB8F7Ee96294313a3832B26f4D7A3', token: '0x456569838f1d43009A91ebA4263147Afd7233483', invoiceId: 'QDAY-2026-12-04-001', vendorId: 'vendor-1', payee: '0x46fbCbbA2b425AdFB958507F5F341FCc4932C530', amountUnits: '1500000' }));
    const r = run('--receipt', RECEIPT, '--expect', exp, '--rpc', 'http://127.0.0.1:9');
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout, /^DIVERGENT \(decision: reject\)/m);
  });
});
