/**
 * Receipt version 2: the portable receipt carries the vendor's signed payment request, and checkReceipt (with
 * `eip712`) / `receipt:check --request` settles only when the request is signed by the vendor key in the consumer's
 * record and every signed field equals the payment on chain. Version 1 receipts stay verifiable. Anvil, local only.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { createPublicClient, createWalletClient, getAddress, hashTypedData, http, recoverTypedDataAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { makeChain, type ChainConfig } from '../src/chain.js';
import { INVOICE_MANDATE_ABI, INVOICE_MANDATE_BYTECODE } from '../src/generated/invoice-mandate.js';
import { LOCAL_TEST_USD8_ABI, LOCAL_TEST_USD8_BYTECODE } from '../src/generated/local-test-usd8.js';
import type { Invoice } from '../src/invoice.js';
import { Ledger } from '../src/ledger.js';
import type { Mandate } from '../src/mandate.js';
import { InvoicePayer, type Outcome } from '../src/payer.js';
import * as agentSide from '../src/request.js';
import { vendorKey } from '../src/vault.js';
import { buildReceipt, checkReceipt, type ExpectedInvoice, type Receipt } from '../verify/receipt.js';
import * as pageSide from '../verify/request.js';
import { rpcClient, verifyInvoice } from '../verify/verify.js';
import { freePort } from './fixtures/free-port.js';
import { foundryBin, anvilCacheArgs } from '../src/local-tools.js';

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = await freePort();
const RPC = `http://127.0.0.1:${PORT}`;
const OPERATOR_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;
const AGENT_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
const VENDOR_SIGNER_KEY = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba' as Hex;
const AGENT = getAddress(privateKeyToAccount(AGENT_KEY).address);
const VENDOR_SIGNER = getAddress(privateKeyToAccount(VENDOR_SIGNER_KEY).address);
const PAYEE = getAddress('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');
const OTHER = getAddress('0x90F79bf6EB2c4f870365E785982E1f101E93b906');
const eip712 = { hashTypedData, recoverTypedDataAddress };

let anvil: ChildProcess;
const raw = async (method: string, params: unknown[] = []) =>
  ((await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as { result: unknown }).result;

before(async () => {
  anvil = spawn(foundryBin('anvil'), ['--port', String(PORT), '--chain-id', '31337', '--silent', ...anvilCacheArgs()], { stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    if (await raw('eth_chainId').catch(() => undefined)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('anvil did not start');
});
after(() => anvil?.kill());

/** One vault, two invoices paid with signed requests, finalized (Anvil: finalized = head − 64), their receipts. */
async function world() {
  const chainDef = makeChain({ rpcUrl: RPC, chainId: 31337, token: '0x0000000000000000000000000000000000000000' });
  const p = createPublicClient({ chain: chainDef, transport: http(RPC) });
  const op = createWalletClient({ account: privateKeyToAccount(OPERATOR_KEY), chain: chainDef, transport: http(RPC) });
  const wait = async (hash: Hex) => p.waitForTransactionReceipt({ hash });
  const token = getAddress((await wait(await op.deployContract({ abi: LOCAL_TEST_USD8_ABI, bytecode: LOCAL_TEST_USD8_BYTECODE }))).contractAddress!);
  const vault = getAddress((await wait(await op.deployContract({ abi: INVOICE_MANDATE_ABI, bytecode: INVOICE_MANDATE_BYTECODE, args: [token] }))).contractAddress!);
  await wait(await op.writeContract({ address: token, abi: LOCAL_TEST_USD8_ABI, functionName: 'mint', args: [vault, 100_000_000n] }));
  const now = BigInt((await p.getBlock()).timestamp);
  await wait(await op.writeContract({ address: vault, abi: INVOICE_MANDATE_ABI, functionName: 'setMandate', args: [AGENT, vendorKey('acme'), PAYEE, 10_000_000, 50_000_000, Number(now + 86_400n)] }));
  const cfg: ChainConfig = { rpcUrl: RPC, chainId: 31337, token, vault, vaultVendorId: 'acme' };
  const mandate: Mandate = { chainId: 31337, token, payer: AGENT, vendor: { id: 'acme', name: 'Acme', address: PAYEE, signer: VENDOR_SIGNER }, vault, maxPerInvoice: '10', maxPerDay: '50', expiresAt: null, approvedBy: 'test', approvedAt: new Date().toISOString() };
  const agent = new InvoicePayer({ ledger: new Ledger(join(mkdtempSync(join(tmpdir(), 'invoice-agent-rr-')), 'ledger.sqlite')), chain: cfg, mandate, payerKey: AGENT_KEY, receiptTimeoutMs: 3_000 });
  const pay = async (inv: Invoice) => {
    const req = await agentSide.signRequest(VENDOR_SIGNER_KEY, agentSide.requestDomain(mandate), agentSide.requestMessage(inv, token, Math.floor(Date.now() / 1000) + 3600));
    const r = await agent.submit(inv, req);
    assert.equal(r.outcome, 'paid', JSON.stringify(r));
    return (r as Extract<Outcome, { outcome: 'paid' }>).receipt.request!;
  };
  const a = await pay({ id: 'INV-A', vendorId: 'acme', payTo: PAYEE, amount: '2', currency: 'tUSD8' });
  const b = await pay({ id: 'INV-B', vendorId: 'acme', payTo: PAYEE, amount: '3', currency: 'tUSD8' });
  await raw('anvil_mine', ['0x50']);
  const receiptFor = async (invoiceId: string, request?: typeof a): Promise<Receipt> => {
    const v = await verifyInvoice({ rpc: rpcClient(RPC), vault, invoiceId, vendorId: 'acme', chainId: 31337 });
    assert.equal(v.state, 'paid_verified', v.answer);
    return buildReceipt(v, { rpcUrl: RPC, ...(request ? { request } : {}) });
  };
  const expected = (invoiceId: string, amountUnits: string, over: Partial<ExpectedInvoice> = {}): ExpectedInvoice =>
    ({ chainId: 31337, vault, token, invoiceId, vendorId: 'acme', payee: PAYEE, amountUnits, vendorSigner: VENDOR_SIGNER, ...over });
  return { a, b, receiptFor, expected };
}

const check = (receipt: unknown, expected: ExpectedInvoice, withRequest = true) =>
  checkReceipt({ rpc: rpcClient(RPC), receipt, expected, ...(withRequest ? { eip712 } : {}) });

describe('receipt v2: the signed payment request', () => {
  it('the page-side types and domain equal the agent side (src/request.ts)', () => {
    assert.deepEqual(pageSide.PAYMENT_REQUEST_TYPES, agentSide.PAYMENT_REQUEST_TYPES);
    assert.equal(pageSide.REQUEST_DOMAIN_NAME, agentSide.REQUEST_DOMAIN_NAME);
    assert.equal(pageSide.REQUEST_DOMAIN_VERSION, agentSide.REQUEST_DOMAIN_VERSION);
    assert.equal(pageSide.REQUEST_FORMAT, agentSide.REQUEST_FORMAT);
  });

  it('a v2 receipt settles with --request; a v1 receipt still settles without it, and is request_invalid with it', async () => {
    const w = await world();
    const v2 = await w.receiptFor('INV-A', w.a);
    assert.equal(v2.version, 2);
    assert.equal(v2.request?.digest, w.a.digest);
    assert.equal(v2.request?.signature, w.a.signature);
    const ok = await check(v2, w.expected('INV-A', '2000000'));
    assert.equal(ok.state, 'settle', ok.answer);
    assert.ok(ok.checks.some((c) => c.ok && /signed by the vendor key/.test(c.what)));
    assert.equal((await check(v2, w.expected('INV-A', '2000000'), false)).state, 'settle', 'without --request a v2 receipt checks like v1');

    const v1 = await w.receiptFor('INV-A');
    assert.equal(v1.version, 1);
    assert.equal((await check(v1, w.expected('INV-A', '2000000'), false)).state, 'settle', 'v1 stays verifiable');
    const noReq = await check(v1, w.expected('INV-A', '2000000'));
    assert.equal(noReq.state, 'request_invalid');
    assert.equal(noReq.decision, 'reject');
    assert.equal(noReq.field, 'request');
  });

  it('rejects, naming the field: a tampered signed field, another vendor key, a request for another payment, no vendorSigner', async () => {
    const w = await world();
    const v2 = await w.receiptFor('INV-A', w.a);
    const x = w.expected('INV-A', '2000000');

    // A field of the signed request edited in the file: the signature no longer recovers to the vendor key.
    const tampered = structuredClone(v2);
    tampered.request!.message.payTo = OTHER;
    const t = await check(tampered, x);
    assert.equal(t.state, 'request_invalid');
    assert.equal(t.field, 'signer');

    // The digest edited alone.
    const badDigest = structuredClone(v2);
    badDigest.request!.digest = `0x${'11'.repeat(32)}`;
    assert.equal((await check(badDigest, x)).field, 'digest');

    // Your record names another vendor key.
    const other = await check(v2, { ...x, vendorSigner: OTHER });
    assert.equal(other.state, 'request_invalid');
    assert.match(other.answer, /not by the vendor key in your record/);

    // A genuine request of INV-B attached to INV-A's receipt: signed by the vendor, but for another payment.
    const swapped = { ...v2, request: (await w.receiptFor('INV-B', w.b)).request };
    const m = await check(swapped, x);
    assert.equal(m.state, 'request_mismatch');
    assert.equal(m.field, 'invoiceId');
    assert.equal(m.decision, 'reject');

    const noSigner = await check(v2, { ...x, vendorSigner: undefined });
    assert.equal(noSigner.state, 'invalid');
    assert.match(noSigner.answer, /vendorSigner/);
  });

  it('the CLI: receipt:check --request exits 0 on the genuine receipt, 4 on a tampered request field; without --request the file checks as before', async () => {
    const w = await world();
    const dir = mkdtempSync(join(tmpdir(), 'invoice-agent-rr-cli-'));
    const v2 = await w.receiptFor('INV-A', w.a);
    const tampered = structuredClone(v2);
    tampered.request!.message.amount = '9000000';
    writeFileSync(join(dir, 'r.json'), JSON.stringify(v2));
    writeFileSync(join(dir, 't.json'), JSON.stringify(tampered));
    writeFileSync(join(dir, 'x.json'), JSON.stringify(w.expected('INV-A', '2000000')));
    const run = (receipt: string, ...extra: string[]) =>
      spawnSync(process.execPath, [join(PKG, 'scripts', 'check-receipt.mjs'), '--receipt', join(dir, receipt), '--expect', join(dir, 'x.json'), '--rpc', RPC, ...extra], { encoding: 'utf8', cwd: PKG });
    const good = run('r.json', '--request');
    assert.equal(good.status, 0, good.stdout + good.stderr);
    assert.match(good.stdout, /^SETTLE/);
    const bad = run('t.json', '--request');
    assert.equal(bad.status, 4, bad.stdout + bad.stderr);
    assert.match(bad.stdout, /REQUEST_INVALID/);
    assert.match(bad.stdout, /field: signer/);
    const v1style = run('r.json');
    assert.equal(v1style.status, 0, 'without --request the same file settles as before');
  });

  it('the CLI: a record naming vendorSigner checked without --request warns on stderr (exit code unchanged); no warning with --request or without vendorSigner (B3)', async () => {
    const w = await world();
    const dir = mkdtempSync(join(tmpdir(), 'invoice-agent-rr-warn-'));
    writeFileSync(join(dir, 'r.json'), JSON.stringify(await w.receiptFor('INV-A', w.a)));
    writeFileSync(join(dir, 'x.json'), JSON.stringify(w.expected('INV-A', '2000000')));
    writeFileSync(join(dir, 'plain.json'), JSON.stringify({ ...w.expected('INV-A', '2000000'), vendorSigner: undefined }));
    const run = (expect: string, ...extra: string[]) =>
      spawnSync(process.execPath, [join(PKG, 'scripts', 'check-receipt.mjs'), '--receipt', join(dir, 'r.json'), '--expect', join(dir, expect), '--rpc', RPC, ...extra], { encoding: 'utf8', cwd: PKG });
    const WARNING = /this record names a vendor signer; run with --request to check the signed request/;
    const silent = run('x.json');
    assert.equal(silent.status, 0, 'the exit code is unchanged: existing consumers keep working');
    assert.match(silent.stdout, /^SETTLE/);
    assert.match(silent.stderr, WARNING);
    assert.doesNotMatch(silent.stdout, WARNING, 'the warning goes to stderr only');
    const checked = run('x.json', '--request');
    assert.equal(checked.status, 0, checked.stdout + checked.stderr);
    assert.doesNotMatch(checked.stderr, WARNING);
    const plain = run('plain.json');
    assert.equal(plain.status, 0, plain.stdout + plain.stderr);
    assert.doesNotMatch(plain.stderr, WARNING, 'a record without vendorSigner: nothing to warn about');
  });
});
