/**
 * F1 (AV-02, F2 §6 / review F2R §7): `ops verify`, `ops ask` and the MCP tool (src/inquiry.ts) read the vault's
 * settlementOf at 'latest' and the settling transaction separately. Through a load-balanced RPC whose nodes are at
 * different heights, a real, finalized payment read "settlementOf says NOT settled" next to a receipt that carries the
 * vault's own InvoiceSettled event: a false mismatch (DO NOT PAY, the safe side, but a false alarm). Likewise, from the
 * vault alone, a settlement whose event or transaction a lagging node did not return was a mismatch.
 *
 * Now: no verdict (cannot_verify_now; `ops verify` NOT VERIFIED / INCONCLUSIVE, exit 1 as before), and a mismatch
 * still where the receipt itself does not carry the event.
 *
 * Local only: Anvil behind an in-process HTTP proxy that can serve the vault read from a node that is behind.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { createPublicClient, createWalletClient, getAddress, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { makeChain, type ChainConfig } from '../src/chain.js';
import { INVOICE_MANDATE_ABI, INVOICE_MANDATE_BYTECODE } from '../src/generated/invoice-mandate.js';
import { LOCAL_TEST_USD8_ABI, LOCAL_TEST_USD8_BYTECODE } from '../src/generated/local-test-usd8.js';
import { inquireInvoice } from '../src/inquiry.js';
import { Ledger } from '../src/ledger.js';
import type { Mandate } from '../src/mandate.js';
import { InvoicePayer } from '../src/payer.js';
import { vendorKey } from '../src/vault.js';
import { TOPICS } from '../verify/verify.js';
import { freePort } from './fixtures/free-port.js';
import { foundryBin } from '../src/local-tools.js';

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = await freePort();
const ANVIL = `http://127.0.0.1:${PORT}`;
const OPERATOR_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;
const AGENT_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
const AGENT = getAddress(privateKeyToAccount(AGENT_KEY).address);
const PAYEE = getAddress('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');
const results: Record<string, string> = {};

type Msg = { jsonrpc: '2.0'; id: number; method: string; params?: unknown[] };
let anvil: ChildProcess;
let proxy: Server;
let proxyUrl = '';
/** Per method: how the proxy answers (undefined: the up-to-date node). */
let route: Record<string, (params: unknown[]) => Promise<unknown>> = {};
const raw = async (method: string, params: unknown[] = []) => {
  const j = (await (await fetch(ANVIL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
};
async function answer(m: Msg): Promise<object> {
  try {
    return { jsonrpc: '2.0', id: m.id, result: route[m.method] ? await route[m.method]!(m.params ?? []) : await raw(m.method, m.params ?? []) };
  } catch (e) {
    return { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: (e as Error).message } };
  }
}

before(async () => {
  anvil = spawn(foundryBin('anvil'), ['--port', String(PORT), '--chain-id', '31337', '--silent'], { stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    if (await raw('eth_chainId').then(() => true, () => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  proxy = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const q = JSON.parse(body) as Msg | Msg[];
    const out = Array.isArray(q) ? await Promise.all(q.map(answer)) : await answer(q);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()));
  proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
});
after(() => {
  anvil?.kill();
  proxy?.close();
  if (process.env.F1_OUT) writeFileSync(process.env.F1_OUT, JSON.stringify(results, null, 2));
});

function opsVerify(env: Record<string, string>, id: string): Promise<{ code: number; text: string }> {
  const clean = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('INVOICE_'))), ...env };
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['--import', 'tsx', 'src/ops.ts', 'verify', id], { cwd: PKG, env: clean, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    c.stdout!.on('data', (d) => (text += d));
    c.stderr!.on('data', (d) => (text += d));
    c.on('exit', (code) => resolve({ code: code ?? 1, text }));
  });
}

describe('ops verify / ops ask with a vault read from a node that is behind', () => {
  it('a real payment: no false mismatch; a receipt without the event is still a mismatch', async () => {
    const chainDef = makeChain({ rpcUrl: ANVIL, chainId: 31337, token: '0x0000000000000000000000000000000000000000' });
    const p = createPublicClient({ chain: chainDef, transport: http(ANVIL) });
    const op = createWalletClient({ account: privateKeyToAccount(OPERATOR_KEY), chain: chainDef, transport: http(ANVIL) });
    const wait = async (hash: Hex) => p.waitForTransactionReceipt({ hash });
    const token = getAddress((await wait(await op.deployContract({ abi: LOCAL_TEST_USD8_ABI, bytecode: LOCAL_TEST_USD8_BYTECODE }))).contractAddress!);
    const vault = getAddress((await wait(await op.deployContract({ abi: INVOICE_MANDATE_ABI, bytecode: INVOICE_MANDATE_BYTECODE, args: [token] }))).contractAddress!);
    await wait(await op.writeContract({ address: token, abi: LOCAL_TEST_USD8_ABI, functionName: 'mint', args: [vault, 100_000_000n] }));
    const now = BigInt((await p.getBlock()).timestamp);
    await wait(await op.writeContract({ address: vault, abi: INVOICE_MANDATE_ABI, functionName: 'setMandate', args: [AGENT, vendorKey('acme'), PAYEE, 10_000_000, 50_000_000, Number(now + 86_400n)] }));
    const direct: ChainConfig = { rpcUrl: ANVIL, chainId: 31337, token, vault, vaultVendorId: 'acme' };
    const viaProxy: ChainConfig = { ...direct, rpcUrl: proxyUrl };
    const mandate: Mandate = { chainId: 31337, token, payer: AGENT, vendor: { id: 'acme', name: 'Acme', address: PAYEE }, vault, maxPerInvoice: '10', maxPerDay: '50', expiresAt: null, approvedBy: 'test', approvedAt: new Date().toISOString() };
    const dir = mkdtempSync(join(tmpdir(), 'invoice-agent-f1-inq-'));
    const ledgerPath = join(dir, 'ledger.sqlite');
    const mandatePath = join(dir, 'mandate.json');
    writeFileSync(mandatePath, JSON.stringify(mandate, null, 2));
    const lagHead = (await raw('eth_blockNumber')) as string; // the vault exists, the payment does not
    const ledger = new Ledger(ledgerPath);
    const paid = await new InvoicePayer({ ledger, chain: direct, mandate, payerKey: AGENT_KEY, receiptTimeoutMs: 5_000 }).submit({ id: 'INV-Q1', vendorId: 'acme', payTo: PAYEE, amount: '2', currency: 'tUSD8' });
    assert.equal(paid.outcome, 'paid');
    ledger.close();
    await raw('anvil_mine', ['0x50']);
    const env = { INVOICE_MANDATE: mandatePath, INVOICE_RPC_URL: proxyUrl, INVOICE_LEDGER: ledgerPath };
    const vaultBehind = async (params: unknown[]) => raw('eth_call', [params[0], params[1] === 'latest' ? lagHead : params[1]]);
    const askBoth = async (name: string, id: string, ledgerFile = ledgerPath) => {
      const a = await inquireInvoice(viaProxy, mandate, ledgerFile, id);
      results[name] = `ask ${a.state}${a.error ? ` (${a.error.slice(0, 90)})` : ''}`;
      return a;
    };

    route = {};
    const honest = await askBoth('ledger, honest', 'INV-Q1');
    assert.equal(honest.state, 'paid_verified', honest.answer);
    const okRun = await opsVerify(env, 'INV-Q1');
    results['ops verify, honest'] = `exit ${okRun.code}`;
    assert.equal(okRun.code, 0, okRun.text);

    // The vault read from a node that is behind; the receipt from the up-to-date one.
    route = { eth_call: vaultBehind };
    const split = await askBoth('ledger, vault read behind', 'INV-Q1');
    assert.equal(split.state, 'cannot_verify_now', split.answer);
    assert.match(split.error ?? '', /INCONCLUSIVE.*NOT settled.*InvoiceSettled/);
    const splitRun = await opsVerify(env, 'INV-Q1');
    results['ops verify, vault read behind'] = `exit ${splitRun.code}: ${(splitRun.text.split('\n').find((l) => l.startsWith('INV-Q1')) ?? '').slice(0, 120)}`;
    assert.equal(splitRun.code, 1, splitRun.text);
    assert.match(splitRun.text, /NOT VERIFIED.*INCONCLUSIVE/);
    assert.doesNotMatch(splitRun.text, /DISAGREES/);

    // Control: the same, but the receipt does not carry the event (a faulty answer, or a transaction that did not settle
    // it): the reads do not merely disagree, the evidence does not add up: still a mismatch.
    route = {
      eth_call: vaultBehind,
      eth_getTransactionReceipt: async (params) => {
        const r = (await raw('eth_getTransactionReceipt', params)) as { logs: Array<{ topics: string[] }> };
        return { ...r, logs: r.logs.filter((l) => l.topics[0] !== TOPICS.invoiceSettled) };
      },
    };
    const noEvent = await askBoth('ledger, vault read behind, receipt without the event', 'INV-Q1');
    assert.equal(noEvent.state, 'mismatch', noEvent.answer);

    // From the vault alone (an invoice this ledger does not have): settled on the vault node, but the event or its
    // transaction not returned by a node that is behind.
    const noLedger = join(dir, 'none.sqlite');
    route = {};
    const vaultOnly = await askBoth('no ledger, honest', 'INV-Q1', noLedger);
    assert.equal(vaultOnly.state, 'paid_verified', vaultOnly.answer);
    for (const [name, r] of [
      ['no ledger, event not returned', { eth_getLogs: async () => [] }],
      ['no ledger, transaction not returned', { eth_getTransactionReceipt: async () => null }],
    ] as const) {
      route = r;
      const a = await askBoth(name, 'INV-Q1', noLedger);
      assert.equal(a.state, 'cannot_verify_now', `${name}: ${a.answer}`);
    }
    route = {};
  });
});

// Review F1R P-B (mutant M27): the "reads disagree" guard compares the key of the event in the receipt with the key the
// vault was asked about. Without that comparison a PROVEN vendor divergence became an endless retry. Scenario: the
// invoice was paid under vendor id 'acme'; the operator's config now names 'acme-2' (a vendor change, which
// settlementOf's own comment anticipates). settlementOf(id, 'acme-2') says NOT settled, while the ledger transaction's
// receipt carries InvoiceSettled for (id, 'acme'). Not two nodes that disagree: a mismatch (as in afea46a).
describe('the "reads disagree" guard is for the same invoice key only', () => {
  it('a settlement under another vendor key is a mismatch, not cannot_verify_now', async () => {
    const chainDef = makeChain({ rpcUrl: ANVIL, chainId: 31337, token: '0x0000000000000000000000000000000000000000' });
    const p = createPublicClient({ chain: chainDef, transport: http(ANVIL) });
    const op = createWalletClient({ account: privateKeyToAccount(OPERATOR_KEY), chain: chainDef, transport: http(ANVIL) });
    const wait = async (hash: Hex) => p.waitForTransactionReceipt({ hash });
    const token = getAddress((await wait(await op.deployContract({ abi: LOCAL_TEST_USD8_ABI, bytecode: LOCAL_TEST_USD8_BYTECODE }))).contractAddress!);
    const vault = getAddress((await wait(await op.deployContract({ abi: INVOICE_MANDATE_ABI, bytecode: INVOICE_MANDATE_BYTECODE, args: [token] }))).contractAddress!);
    await wait(await op.writeContract({ address: token, abi: LOCAL_TEST_USD8_ABI, functionName: 'mint', args: [vault, 100_000_000n] }));
    const now = BigInt((await p.getBlock()).timestamp);
    await wait(await op.writeContract({ address: vault, abi: INVOICE_MANDATE_ABI, functionName: 'setMandate', args: [AGENT, vendorKey('acme'), PAYEE, 10_000_000, 50_000_000, Number(now + 86_400n)] }));
    const direct: ChainConfig = { rpcUrl: ANVIL, chainId: 31337, token, vault, vaultVendorId: 'acme' };
    const mandate: Mandate = { chainId: 31337, token, payer: AGENT, vendor: { id: 'acme', name: 'Acme', address: PAYEE }, vault, maxPerInvoice: '10', maxPerDay: '50', expiresAt: null, approvedBy: 'test', approvedAt: new Date().toISOString() };
    const ledgerPath = join(mkdtempSync(join(tmpdir(), 'invoice-agent-f1-inq-')), 'ledger.sqlite');
    const ledger = new Ledger(ledgerPath);
    const paid = await new InvoicePayer({ ledger, chain: direct, mandate, payerKey: AGENT_KEY, receiptTimeoutMs: 5_000 }).submit({ id: 'INV-K1', vendorId: 'acme', payTo: PAYEE, amount: '2', currency: 'tUSD8' });
    assert.equal(paid.outcome, 'paid');
    ledger.close();
    await raw('anvil_mine', ['0x50']);
    route = {};
    const same = await inquireInvoice(direct, mandate, ledgerPath, 'INV-K1');
    results['vendor acme'] = `ask ${same.state}`;
    assert.equal(same.state, 'paid_verified', same.answer);
    const renamed = await inquireInvoice({ ...direct, vaultVendorId: 'acme-2' }, mandate, ledgerPath, 'INV-K1');
    results['vendor renamed acme-2'] = `ask ${renamed.state}${renamed.error ? ` (${renamed.error.slice(0, 90)})` : ''}`;
    assert.equal(renamed.state, 'mismatch', renamed.answer);
    assert.match(renamed.answer, /acme-2/);
  });
});
