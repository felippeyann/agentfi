/**
 * AR-02 (frente E, §3.2.1; revisão F, §2.6): the receipt check must not turn an inconsistent read into a reject.
 *
 * A load-balanced RPC can send the vault read (eth_call, 'latest') to a node that is BEHIND and the transaction read
 * (eth_getTransactionReceipt) to one that is up to date. The vault then says "no settlement" while the node knows the
 * receipt's transaction in the declared block: before the fix that was `not_paid` (reject) for a REAL payment.
 *
 * Rules checked here:
 *   - insufficient or contradictory evidence is inconclusive (retry), never a reject;
 *   - only a proven divergence rejects: a forged copy naming a real transaction that did not settle this invoice
 *     stays not_paid through the same balanced RPC;
 *   - an inconsistent read never settles.
 *
 * Everything is local: one Anvil, a simulated "balanced" RPC in-process and an HTTP proxy for the CLI.
 * Run: npm test (in packages/invoice-agent). Needs `anvil` on PATH or in ~/.foundry/bin.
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
import { Ledger } from '../src/ledger.js';
import type { Mandate } from '../src/mandate.js';
import { InvoicePayer } from '../src/payer.js';
import { vendorKey } from '../src/vault.js';
import { buildReceipt, checkReceipt, type ExpectedInvoice, type Receipt } from '../verify/receipt.js';
import { rpcClient, verifyInvoice, type Rpc } from '../verify/verify.js';
import { freePort } from './fixtures/free-port.js';
import { foundryBin } from '../src/local-tools.js';

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = await freePort();
const RPC = `http://127.0.0.1:${PORT}`;
const OPERATOR_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;
const AGENT_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
const AGENT = getAddress(privateKeyToAccount(AGENT_KEY).address);
const PAYEE = getAddress('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');

let anvil: ChildProcess;
const real = rpcClient(RPC);

before(async () => {
  anvil = spawn(foundryBin('anvil'), ['--port', String(PORT), '--chain-id', '31337', '--silent'], { stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    if (await real('eth_chainId').catch(() => undefined)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('anvil did not start');
});
after(() => anvil?.kill());

/** A vault paying vendor "acme" through the real agent; one finalized payment of 2 tUSD8; the block before it. */
async function paidInvoice(invoiceId: string) {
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
  const ledgerPath = join(mkdtempSync(join(tmpdir(), 'invoice-agent-pin-')), 'ledger.sqlite');
  const beforePayment = (await real('eth_blockNumber')) as string; // the lagging node's head: the vault exists, the payment does not
  await new InvoicePayer({ ledger: new Ledger(ledgerPath), chain: cfg, mandate, payerKey: AGENT_KEY, receiptTimeoutMs: 3_000 }).submit({ id: invoiceId, vendorId: 'acme', payTo: PAYEE, amount: '2', currency: 'tUSD8' });
  await real('anvil_mine', ['0x50']); // Anvil: finalized = head − 64
  const v = await verifyInvoice({ rpc: real, vault, invoiceId, vendorId: 'acme', chainId: 31337 });
  assert.equal(v.state, 'paid_verified', v.answer);
  const receipt: Receipt = buildReceipt(v, { rpcUrl: RPC });
  const expected = (id = invoiceId): ExpectedInvoice => ({ chainId: 31337, vault, token, invoiceId: id, vendorId: 'acme', payee: PAYEE, amountUnits: '2000000' });
  return { vault, receipt, expected, beforePayment };
}

/**
 * A load-balanced RPC: every eth_call at 'latest' lands on a node whose head is `laggingHead` (it has not seen the
 * payment); everything else lands on the node that is up to date. `override` replaces single methods on top.
 */
function balanced(laggingHead: string, override: Record<string, (params: unknown[]) => unknown> = {}): Rpc {
  return async (method, params = []) => {
    if (override[method]) return override[method]!(params);
    if (method === 'eth_call' && (params as unknown[])[1] === 'latest') return real(method, [(params as unknown[])[0], laggingHead]);
    return real(method, params);
  };
}

describe('receipt check through a load-balanced RPC whose nodes are at different heights', () => {
  it('a genuine, finalized payment read through a lagging vault node is inconclusive (retry), never not_paid', async () => {
    const w = await paidInvoice('INV-PIN-1');
    // The same receipt through one consistent node settles (the control).
    const honest = await checkReceipt({ rpc: real, receipt: w.receipt, expected: w.expected() });
    assert.equal(honest.state, 'settle', honest.answer);

    const split = await checkReceipt({ rpc: balanced(w.beforePayment), receipt: w.receipt, expected: w.expected() });
    assert.notEqual(split.state, 'not_paid', `a real payment was rejected: ${split.answer}`);
    assert.equal(split.decision, 'retry', split.answer);
    assert.equal(split.state, 'inconclusive', split.answer);
    assert.equal(split.conclusive, false);
    assert.equal(split.settlementId, undefined, 'an inconsistent read never settles');
  });

  it('a forged copy naming a real transaction that settled ANOTHER invoice is still a proven not_paid through the same RPC', async () => {
    const w = await paidInvoice('INV-PIN-2');
    const forged = structuredClone(w.receipt);
    forged.invoice.id = 'INV-PIN-2-NEVER'; // the transaction is real and in the declared block, but it settled INV-PIN-2
    for (const rpc of [real, balanced(w.beforePayment)]) {
      const c = await checkReceipt({ rpc, receipt: forged, expected: w.expected('INV-PIN-2-NEVER') });
      assert.equal(c.state, 'not_paid', c.answer);
      assert.equal(c.decision, 'reject');
      assert.equal(c.evidence, 'transaction');
    }
  });

  it('incomplete or failed answers about the transaction are inconclusive, for a genuine receipt and for a forged one', async () => {
    const w = await paidInvoice('INV-PIN-3');
    const forged = structuredClone(w.receipt);
    forged.invoice.id = 'INV-PIN-3-NEVER';
    const withoutLogs = async (params: unknown[]) => {
      const r = (await real('eth_getTransactionReceipt', params)) as Record<string, unknown> | null;
      if (!r) return r;
      const { logs: _logs, ...rest } = r;
      return rest; // a receipt without its logs: the node's answer is incomplete
    };
    const noBlockHash = async (params: unknown[]) => ({ ...((await real('eth_getTransactionReceipt', params)) as object), blockHash: undefined });
    const failing = async () => { throw new Error('eth_getTransactionReceipt: header not found'); };
    for (const [name, fn] of [['no logs', withoutLogs], ['no block hash', noBlockHash], ['header not found', failing]] as const) {
      for (const [which, receipt, expected] of [['genuine', w.receipt, w.expected()], ['forged', forged, w.expected('INV-PIN-3-NEVER')]] as const) {
        const c = await checkReceipt({ rpc: balanced(w.beforePayment, { eth_getTransactionReceipt: fn }), receipt, expected });
        assert.equal(c.decision, 'retry', `${which}, ${name}: ${c.state}: ${c.answer}`);
        assert.equal(c.state, 'inconclusive', `${which}, ${name}: ${c.answer}`);
      }
    }
  });

  it('npm run receipt:check through a balanced RPC (HTTP): exit 3 (retry), not 2 (reject), for a real payment', async () => {
    const w = await paidInvoice('INV-PIN-4');
    const dir = mkdtempSync(join(tmpdir(), 'invoice-agent-pin-cli-'));
    const receiptFile = join(dir, 'receipt.json');
    const expectFile = join(dir, 'expected.json');
    writeFileSync(receiptFile, JSON.stringify(w.receipt, null, 2));
    writeFileSync(expectFile, JSON.stringify(w.expected()));
    const rpc = balanced(w.beforePayment);
    const server: Server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', async () => {
        const q = JSON.parse(body) as { id: number; method: string; params?: unknown[] };
        let out: object;
        try {
          out = { jsonrpc: '2.0', id: q.id, result: await rpc(q.method, q.params ?? []) };
        } catch (e) {
          out = { jsonrpc: '2.0', id: q.id, error: { code: -32000, message: String((e as Error).message) } };
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(out));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const proxy = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const run = await new Promise<{ code: number | null; out: string }>((done) => {
        const c = spawn(process.execPath, [join(PKG, 'scripts', 'check-receipt.mjs'), '--receipt', receiptFile, '--expect', expectFile, '--rpc', proxy], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        c.stdout.on('data', (d) => (out += d));
        c.stderr.on('data', (d) => (out += d));
        c.on('close', (code) => done({ code, out }));
      });
      assert.doesNotMatch(run.out, /^NOT_PAID/, run.out);
      assert.equal(run.code, 3, run.out);
      assert.match(run.out, /^INCONCLUSIVE \(decision: retry\)/, run.out);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
