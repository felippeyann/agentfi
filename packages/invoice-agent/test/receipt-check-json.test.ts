/**
 * receipt:check --json: one JSON document on stdout (schemas/receipt-check.v1.schema.json), the same decision and exit
 * code as the text output, and the text output unchanged without the flag. The settle case runs against a local Anvil
 * (the real vault and agent); the other cases stop before the chain or read a dead RPC, so they need no network.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { createPublicClient, createWalletClient, getAddress, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { makeChain, type ChainConfig } from '../src/chain.js';
import { INVOICE_MANDATE_ABI, INVOICE_MANDATE_BYTECODE } from '../src/generated/invoice-mandate.js';
import { LOCAL_TEST_USD8_ABI, LOCAL_TEST_USD8_BYTECODE } from '../src/generated/local-test-usd8.js';
import { Ledger } from '../src/ledger.js';
import { foundryBin } from '../src/local-tools.js';
import type { Mandate } from '../src/mandate.js';
import { InvoicePayer } from '../src/payer.js';
import { vendorKey } from '../src/vault.js';
import { buildReceipt, settlementId } from '../verify/receipt.js';
import { rpcClient, verifyInvoice } from '../verify/verify.js';
import { CHECK_FORMAT, CHECK_VERSION, decisionJson, errorJson, exitCodeFor } from '../scripts/receipt-check-output.mjs';
import { freePort } from './fixtures/free-port.js';

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(PKG, 'scripts', 'check-receipt.mjs');
const SCHEMA = JSON.parse(readFileSync(join(PKG, 'schemas', 'receipt-check.v1.schema.json'), 'utf8'));
const RECEIPT = join(PKG, 'examples', 'accounts-payable', 'receipts', 'QDAY-2026-12-04-001.json');
const EXPECT = join(PKG, 'examples', 'accounts-payable', 'expected-QDAY-2026-12-04-001.json');
const DEAD_RPC = 'http://127.0.0.1:9';
const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', cwd: PKG });

/** The subset of JSON Schema the schema file uses ($ref, oneOf, type, required, properties, additionalProperties, items, enum, const, pattern). */
function validate(schema: any, v: unknown, path = '$', root = schema): string[] {
  if (schema.$ref) return validate(schema.$ref.replace('#/$defs/', '').split('/').reduce((s: any, k: string) => s[k], root.$defs), v, path, root);
  if (schema.oneOf) {
    const passing = schema.oneOf.filter((s: any) => validate(s, v, path, root).length === 0).length;
    return passing === 1 ? [] : [`${path}: matches ${passing} of oneOf`];
  }
  const errs: string[] = [];
  if ('const' in schema && v !== schema.const) errs.push(`${path}: ${JSON.stringify(v)} is not ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(v)) errs.push(`${path}: ${JSON.stringify(v)} not in enum`);
  const t = schema.type;
  if (t === 'string' && typeof v !== 'string') errs.push(`${path}: not a string`);
  if (t === 'boolean' && typeof v !== 'boolean') errs.push(`${path}: not a boolean`);
  if (t === 'integer' && !Number.isInteger(v)) errs.push(`${path}: not an integer`);
  if (t === 'array') {
    if (!Array.isArray(v)) return [...errs, `${path}: not an array`];
    v.forEach((x, i) => errs.push(...validate(schema.items ?? {}, x, `${path}[${i}]`, root)));
  }
  if (schema.pattern && typeof v === 'string' && !new RegExp(schema.pattern).test(v)) errs.push(`${path}: does not match ${schema.pattern}`);
  if (t === 'object') {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return [...errs, `${path}: not an object`];
    const o = v as Record<string, unknown>;
    for (const k of schema.required ?? []) if (!(k in o)) errs.push(`${path}.${k}: required`);
    for (const [k, x] of Object.entries(o)) {
      if (schema.properties?.[k]) errs.push(...validate(schema.properties[k], x, `${path}.${k}`, root));
      else if (schema.additionalProperties === false) errs.push(`${path}.${k}: not allowed`);
    }
  }
  return errs;
}
const assertValid = (doc: unknown) => assert.deepEqual(validate(SCHEMA, doc), [], JSON.stringify(doc));
const onlyJson = (stdout: string) => {
  const lines = stdout.trim().split('\n');
  assert.equal(lines.length, 1, `exactly one line on stdout: ${stdout}`);
  return JSON.parse(lines[0]!);
};

describe('receipt:check --json: the schema and the mapping', () => {
  it('the schema lists exactly the states of verify/receipt.d.ts', () => {
    const dts = readFileSync(join(PKG, 'verify', 'receipt.d.ts'), 'utf8');
    const union = /export type ReceiptState = ([^;]+);/.exec(dts)![1]!.split('|').map((s) => s.trim().replace(/'/g, ''));
    assert.deepEqual([...SCHEMA.$defs.decision.properties.state.enum].sort(), union.sort());
  });

  it('exit codes: 0 settle, 3 retry, 4 a signed request that does not hold, 2 any other reject', () => {
    const at = (state: string, decision: string) => exitCodeFor({ state, decision });
    assert.deepEqual(
      [at('settle', 'settle'), at('pending', 'retry'), at('inconclusive', 'retry'), at('divergent', 'reject'), at('not_paid', 'reject'), at('mismatch', 'reject'), at('invalid', 'reject'), at('request_invalid', 'reject'), at('request_mismatch', 'reject')],
      [0, 3, 3, 2, 2, 2, 2, 4, 4],
    );
  });

  it('synthetic results of every kind are valid documents; the internal verdict is not carried', () => {
    const base = { answer: 'a', checks: [{ ok: true, what: 'x' }], verdict: { internal: true } };
    const docs = [
      decisionJson({ ...base, state: 'settle', decision: 'settle', conclusive: true, settlementId: `eip155:44005:0x${'a'.repeat(40)}:0x${'b'.repeat(64)}`, proof: { txHash: '0x1', blockNumber: 5, blockHash: '0x2', finalizedBlock: 9 } }, { rpc: 'r', requestChecked: true }),
      decisionJson({ ...base, state: 'inconclusive', decision: 'retry', conclusive: false, evidence: 'unavailable', uncertainty: 'node_behind_or_receipt_invalid' }, { rpc: 'r', requestChecked: false }),
      decisionJson({ ...base, state: 'request_mismatch', decision: 'reject', conclusive: true, field: 'amount' }, { rpc: 'r', requestChecked: true }),
      decisionJson({ ...base, state: 'divergent', decision: 'reject', conclusive: true, source: 'chain', likelyCause: 'units_mismatch', differences: [{ field: 'amount.units', expected: '1', chain: '1000000' }] }, { rpc: 'r', requestChecked: false, warnings: ['vendor_signer_not_checked'] }),
      errorJson('usage', 'usage: …'),
    ];
    for (const d of docs) assertValid(d);
    assert.equal(docs[0].exitCode, 0);
    assert.equal(docs[2].exitCode, 4);
    assert.ok(!('verdict' in docs[0]));
    assert.equal(docs[4].format, CHECK_FORMAT);
    assert.equal(docs[4].version, CHECK_VERSION);
  });
});

describe('receipt:check --json: no network', () => {
  it('caller errors: exit 1, one kind "error" document, never a decision; stderr keeps the message', () => {
    const usage = run('--json');
    assert.equal(usage.status, 1, usage.stdout + usage.stderr);
    const u = onlyJson(usage.stdout);
    assertValid(u);
    assert.equal(u.kind, 'error');
    assert.equal(u.error.code, 'usage');
    assert.ok(!('decision' in u));
    assert.match(usage.stderr, /usage: npm run receipt:check/);

    const missing = run('--receipt', join(tmpdir(), 'agentfi-no-such-receipt.json'), '--expect', EXPECT, '--rpc', DEAD_RPC, '--json');
    assert.equal(missing.status, 1);
    const m = onlyJson(missing.stdout);
    assertValid(m);
    assert.equal(m.error.code, 'unreadable_input');
  });

  it('a diverging amount: exit 2, reject, differences carried, no settlementId; the vendorSigner warning is a code', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentfi-json-'));
    const exp = join(dir, 'expected.json');
    writeFileSync(exp, JSON.stringify({ ...JSON.parse(readFileSync(EXPECT, 'utf8')), amountUnits: '1500000' }));
    const r = run('--receipt', RECEIPT, '--expect', exp, '--rpc', DEAD_RPC, '--json');
    assert.equal(r.status, 2, r.stdout + r.stderr);
    const d = onlyJson(r.stdout);
    assertValid(d);
    assert.equal(d.state, 'divergent');
    assert.equal(d.decision, 'reject');
    assert.equal(d.exitCode, 2);
    assert.equal(d.source, 'receipt');
    assert.deepEqual(d.differences.map((x: { field: string }) => x.field), ['amount.units']);
    assert.ok(!('settlementId' in d));
    assert.deepEqual(d.warnings, ['vendor_signer_not_checked']);
    assert.match(r.stderr, /WARNING: this record names a vendor signer/);
  });

  it('an RPC that does not answer: exit 3, retry, conclusive false (never a reject)', () => {
    const r = run('--receipt', RECEIPT, '--expect', EXPECT, '--rpc', DEAD_RPC, '--json');
    assert.equal(r.status, 3, r.stdout + r.stderr);
    const d = onlyJson(r.stdout);
    assertValid(d);
    assert.equal(d.decision, 'retry');
    assert.equal(d.conclusive, false);
    assert.equal(d.rpc, DEAD_RPC);
  });

  it('without --json the text output is unchanged (first line, no JSON)', () => {
    const r = run('--receipt', RECEIPT, '--expect', EXPECT, '--rpc', DEAD_RPC);
    assert.equal(r.status, 3);
    assert.match(r.stdout, /^INCONCLUSIVE \(decision: retry\) via http:\/\/127\.0\.0\.1:9\n/);
    assert.doesNotMatch(r.stdout, /agentfi\.receipt-check/);
  });
});

describe('receipt:check --json against a local chain', () => {
  let anvil: ChildProcess;
  let RPC = '';
  const raw = async (method: string, params: unknown[] = []) =>
    ((await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as { result: unknown }).result;

  before(async () => {
    const port = await freePort();
    RPC = `http://127.0.0.1:${port}`;
    anvil = spawn(foundryBin('anvil'), ['--port', String(port), '--chain-id', '31337', '--silent'], { stdio: 'ignore' });
    for (let i = 0; i < 300; i++) {
      if (await raw('eth_chainId').catch(() => undefined)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('anvil did not start');
  });
  after(() => anvil?.kill());

  it('settle: exit 0, the settlementId and proof of the text output, valid against the schema', async () => {
    const OPERATOR_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;
    const AGENT_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
    const AGENT = getAddress(privateKeyToAccount(AGENT_KEY).address);
    const PAYEE = getAddress('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');
    const chainDef = makeChain({ rpcUrl: RPC, chainId: 31337, token: '0x0000000000000000000000000000000000000000' });
    const p = createPublicClient({ chain: chainDef, transport: http(RPC) });
    const op = createWalletClient({ account: privateKeyToAccount(OPERATOR_KEY), chain: chainDef, transport: http(RPC) });
    const wait = async (hash: Hex) => p.waitForTransactionReceipt({ hash });
    const token = getAddress((await wait(await op.deployContract({ abi: LOCAL_TEST_USD8_ABI, bytecode: LOCAL_TEST_USD8_BYTECODE }))).contractAddress!);
    const vault = getAddress((await wait(await op.deployContract({ abi: INVOICE_MANDATE_ABI, bytecode: INVOICE_MANDATE_BYTECODE, args: [token] }))).contractAddress!);
    await wait(await op.writeContract({ address: token, abi: LOCAL_TEST_USD8_ABI, functionName: 'mint', args: [vault, 100_000_000n] }));
    const now = BigInt((await p.getBlock()).timestamp);
    await wait(await op.writeContract({ address: vault, abi: INVOICE_MANDATE_ABI, functionName: 'setMandate', args: [AGENT, vendorKey('acme'), PAYEE, 10_000_000, 50_000_000, Number(now + 86_400n)] }));
    const cfg: ChainConfig = { rpcUrl: RPC, chainId: 31337, token, vault, vaultVendorId: 'acme', confirm: { kind: 'finalized' } };
    const mandate: Mandate = { chainId: 31337, token, payer: AGENT, vendor: { id: 'acme', name: 'Acme', address: PAYEE }, vault, maxPerInvoice: '10', maxPerDay: '50', expiresAt: null, approvedBy: 'test', approvedAt: new Date().toISOString() };
    const dir = mkdtempSync(join(tmpdir(), 'agentfi-json-chain-'));
    const pay = (id: string, amount: string) => new InvoicePayer({ ledger: new Ledger(join(dir, 'ledger.sqlite')), chain: cfg, mandate, payerKey: AGENT_KEY, receiptTimeoutMs: 3_000 })
      .submit({ id, vendorId: 'acme', payTo: PAYEE, amount, currency: 'tUSD8' });
    await pay('JSON-1', '2');

    const receiptPath = join(dir, 'receipt.json');
    const expectPath = join(dir, 'expected.json');
    writeFileSync(expectPath, JSON.stringify({ chainId: 31337, vault, token, invoiceId: 'JSON-1', vendorId: 'acme', payee: PAYEE, amountUnits: '2000000' }));

    await raw('anvil_mine', ['0x50']);
    const v = await verifyInvoice({ rpc: rpcClient(RPC), vault, invoiceId: 'JSON-1', vendorId: 'acme', chainId: 31337 });
    assert.equal(v.state, 'paid_verified', v.answer);
    const receipt = buildReceipt(v, { rpcUrl: RPC });
    writeFileSync(receiptPath, JSON.stringify(receipt));

    const j = run('--receipt', receiptPath, '--expect', expectPath, '--rpc', RPC, '--json');
    assert.equal(j.status, 0, j.stdout + j.stderr);
    const d = onlyJson(j.stdout);
    assertValid(d);
    assert.equal(d.decision, 'settle');
    assert.equal(d.settlementId, settlementId(receipt));
    assert.equal(d.proof.txHash.toLowerCase(), receipt.payment.txHash.toLowerCase());

    const t = run('--receipt', receiptPath, '--expect', expectPath, '--rpc', RPC);
    assert.equal(t.status, 0);
    assert.equal(/^  settlement id: (\S+) /m.exec(t.stdout)?.[1], d.settlementId, 'text and JSON name the same settlement');

    // Settled, not finalized yet (Anvil: finalized = head - 64): pending, a retry, never a reject.
    await pay('JSON-2', '1');
    const copy = structuredClone(receipt);
    copy.invoice.id = 'JSON-2';
    copy.amount.units = '1000000';
    writeFileSync(receiptPath, JSON.stringify(copy));
    writeFileSync(expectPath, JSON.stringify({ chainId: 31337, vault, token, invoiceId: 'JSON-2', vendorId: 'acme', payee: PAYEE, amountUnits: '1000000' }));
    const pending = run('--receipt', receiptPath, '--expect', expectPath, '--rpc', RPC, '--json');
    assert.equal(pending.status, 3, pending.stdout + pending.stderr);
    const pd = onlyJson(pending.stdout);
    assertValid(pd);
    assert.equal(pd.state, 'pending');
    assert.equal(pd.conclusive, false);
    assert.ok(!('settlementId' in pd));
  });
});
