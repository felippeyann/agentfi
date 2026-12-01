/**
 * The mandate's own check (src/mandate.ts judgeInvoice), without a chain: the order of the rules and the exact
 * boundaries in base units. Written in this package; it imports nothing from the rest of AgentFi (checked below).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { Invoice } from '../src/invoice.js';
import { judgeInvoice, validateMandate, type Mandate } from '../src/mandate.js';

const VENDOR = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const OTHER = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const mandate = (over: Partial<Mandate> = {}): Mandate => validateMandate({
  chainId: 31337, token: '0x5FbDB2315678afecb367f032d93F642f64180aa3', payer: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  vendor: { id: 'acme', name: 'Acme', address: VENDOR }, maxPerInvoice: '10', maxPerDay: '50', expiresAt: null,
  approvedBy: 'test', approvedAt: '2026-12-01T00:00:00.000Z', ...over,
});
const inv = (amount: string, payTo = VENDOR, vendorId = 'acme'): Invoice => ({ id: 'INV-1', vendorId, payTo, amount, currency: 'tUSD8' });
const rule = (v: ReturnType<typeof judgeInvoice>) => (v.allowed ? 'allowed' : v.rule);

describe('the mandate check (judgeInvoice), written in this package', () => {
  it('imports no code from outside the package', () => {
    const src = readFileSync(new URL('../src/mandate.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(src, /from '\.\.\/\.\.\//, 'no import that leaves packages/invoice-agent');
  });

  it('per-invoice cap and daily limit: exact in base units, at the boundary allowed, one unit above refused', () => {
    const m = mandate();
    assert.equal(rule(judgeInvoice(m, inv('10'), 0n)), 'allowed');
    assert.equal(rule(judgeInvoice(m, inv('10.000001'), 0n)), 'maxPerInvoice');
    assert.equal(rule(judgeInvoice(m, inv('10'), 40_000_000n)), 'allowed', '40 + 10 = 50, the limit itself');
    assert.equal(rule(judgeInvoice(m, inv('10'), 40_000_001n)), 'maxPerDay');
    assert.equal(rule(judgeInvoice(mandate({ maxPerInvoice: '2.5' }), inv('2.500001'), 0n)), 'maxPerInvoice');
  });

  it('the order of the rules: vendor, expiry, payee, per-invoice cap, daily limit', () => {
    const expired = mandate({ expiresAt: '2026-01-01T00:00:00.000Z' });
    const now = new Date('2026-12-01T00:00:00.000Z');
    assert.equal(rule(judgeInvoice(expired, inv('99', OTHER, 'evil'), 99_000_000n, now)), 'vendor');
    assert.equal(rule(judgeInvoice(expired, inv('99', OTHER), 99_000_000n, now)), 'expired');
    assert.equal(rule(judgeInvoice(mandate(), inv('99', OTHER), 99_000_000n, now)), 'payTo');
    assert.equal(rule(judgeInvoice(mandate(), inv('99'), 99_000_000n, now)), 'maxPerInvoice');
    assert.equal(rule(judgeInvoice(mandate(), inv('9'), 49_000_000n, now)), 'maxPerDay');
  });

  it('the payee is compared case-insensitively; the expiry is exclusive (at the instant itself still valid)', () => {
    assert.equal(rule(judgeInvoice(mandate(), inv('1', VENDOR.toLowerCase()), 0n)), 'allowed');
    const at = '2026-12-01T12:00:00.000Z';
    assert.equal(rule(judgeInvoice(mandate({ expiresAt: at }), inv('1'), 0n, new Date(at))), 'allowed');
    assert.equal(rule(judgeInvoice(mandate({ expiresAt: at }), inv('1'), 0n, new Date(Date.parse(at) + 1))), 'expired');
  });

  it('vendor.signer, when present, must be an address and is checksummed', () => {
    const m = mandate({ vendor: { id: 'acme', name: 'Acme', address: VENDOR, signer: OTHER.toLowerCase() } });
    assert.equal(m.vendor.signer, OTHER);
    assert.throws(() => mandate({ vendor: { id: 'acme', name: 'Acme', address: VENDOR, signer: 'nope' } }), /vendor\.signer/);
    assert.equal(mandate().vendor.signer, undefined, 'absent stays absent (the unsigned path)');
  });

  it('vendor.signer cannot be the agent\'s own paying key (payer), in any letter case', () => {
    const payer = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
    assert.throws(() => mandate({ vendor: { id: 'acme', name: 'Acme', address: VENDOR, signer: payer.toLowerCase() } }), /vendor\.signer .* is the agent's own paying key/);
  });
});
