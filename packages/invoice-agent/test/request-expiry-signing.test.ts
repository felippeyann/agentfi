// The signed request's expiry is checked again IMMEDIATELY before a new signature (review P2 on #224): the reconciliation,
// nonce and gas/fee reads between `checkRequest` and the signature can outlast a short-lived request. The payer runs on
// an injected clock (`now`); an RPC proxy moves that clock when eth_estimateGas arrives, so "the request expires while
// the agent waits for the network" happens at an exact instant, independent of the machine's load or scheduling (the
// earlier version waited out a 4-5 s wall-clock deadline and failed under CPU load when that window was used up before
// `checkRequest`). Both sides of the boundary are tested: still valid 1 ms before the expiry, expired AT it.
// Rebroadcasting bytes signed while the request was valid is never blocked by its expiry. Local Anvil only.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createPublicClient, createWalletClient, getAddress, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { makeChain, nonces, RequestExpiredBeforeSigningError, signingStats, signTransfer, transfersFrom, type ChainConfig } from '../src/chain.js';
import { INVOICE_MANDATE_ABI, INVOICE_MANDATE_BYTECODE } from '../src/generated/invoice-mandate.js';
import { LOCAL_TEST_USD8_ABI, LOCAL_TEST_USD8_BYTECODE } from '../src/generated/local-test-usd8.js';
import type { Invoice } from '../src/invoice.js';
import { Ledger } from '../src/ledger.js';
import type { Mandate } from '../src/mandate.js';
import { FailPointError, InvoicePayer, type FailPoint, type Outcome } from '../src/payer.js';
import { requestDomain, requestMessage, signRequest } from '../src/request.js';
import { vendorKey } from '../src/vault.js';
import { freePort } from './fixtures/free-port.js';
import { foundryBin, anvilCacheArgs } from '../src/local-tools.js';

const PORT = await freePort();
const ANVIL = `http://127.0.0.1:${PORT}`;
const CHAIN_ID = 31337;
const OPERATOR_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;
const AGENT_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
const VENDOR_SIGNER_KEY = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba' as Hex;
const AGENT = getAddress(privateKeyToAccount(AGENT_KEY).address);
const VENDOR_SIGNER = getAddress(privateKeyToAccount(VENDOR_SIGNER_KEY).address);
const VENDOR = getAddress('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');

let anvil: ChildProcess;
let proxy: Server;
let proxyUrl = '';
/** The payer's clock (ms since epoch). Moves only when a test moves it. */
let clockMs = Date.now();
const clock = () => clockMs;
const clockSec = () => Math.floor(clockMs / 1000);
/** When set, runs as eth_estimateGas reaches the proxy: time that passes while the agent waits for the network. */
let onEstimate: (() => void) | undefined;
let broadcasts = 0;
const rpc = async (method: string, params: unknown[] = []) =>
  ((await (await fetch(ANVIL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as { result: unknown }).result;

before(async () => {
  anvil = spawn(foundryBin('anvil'), ['--port', String(PORT), '--chain-id', String(CHAIN_ID), '--silent', ...anvilCacheArgs()], { stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    if (await rpc('eth_chainId').then(() => true, () => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  proxy = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const msg = JSON.parse(body) as { method?: string };
    if (msg.method === 'eth_sendRawTransaction') broadcasts++;
    if (msg.method === 'eth_estimateGas') onEstimate?.();
    const upstream = await fetch(ANVIL, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(await upstream.text());
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', () => r()));
  proxyUrl = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
});
after(() => {
  anvil?.kill();
  proxy?.close();
});

const chainDef = makeChain({ rpcUrl: ANVIL, chainId: CHAIN_ID, token: '0x0000000000000000000000000000000000000000' });

async function world(opts: { vault?: boolean } = {}) {
  const p = createPublicClient({ chain: chainDef, transport: http(ANVIL) });
  const op = createWalletClient({ account: privateKeyToAccount(OPERATOR_KEY), chain: chainDef, transport: http(ANVIL) });
  const wait = async (hash: Hex) => p.waitForTransactionReceipt({ hash });
  const token = getAddress((await wait(await op.deployContract({ abi: LOCAL_TEST_USD8_ABI, bytecode: LOCAL_TEST_USD8_BYTECODE }))).contractAddress!);
  let vault: string | undefined;
  if (opts.vault) {
    vault = getAddress((await wait(await op.deployContract({ abi: INVOICE_MANDATE_ABI, bytecode: INVOICE_MANDATE_BYTECODE, args: [token] }))).contractAddress!);
    await wait(await op.writeContract({ address: token, abi: LOCAL_TEST_USD8_ABI, functionName: 'mint', args: [vault as Hex, 100_000_000n] }));
    const now = BigInt((await p.getBlock()).timestamp);
    await wait(await op.writeContract({ address: vault as Hex, abi: INVOICE_MANDATE_ABI, functionName: 'setMandate', args: [AGENT, vendorKey('acme'), VENDOR, 10_000_000, 50_000_000, Number(now + 30n * 86400n)] }));
  } else {
    await wait(await op.writeContract({ address: token, abi: LOCAL_TEST_USD8_ABI, functionName: 'mint', args: [AGENT, 100_000_000n] }));
  }
  const cfg: ChainConfig = { rpcUrl: proxyUrl, chainId: CHAIN_ID, token, ...(vault ? { vault, vaultVendorId: 'acme' } : {}) };
  const mandate: Mandate = {
    chainId: CHAIN_ID, token, payer: AGENT, vendor: { id: 'acme', name: 'Acme', address: VENDOR, signer: VENDOR_SIGNER }, ...(vault ? { vault } : {}),
    maxPerInvoice: '10', maxPerDay: '50', expiresAt: null, approvedBy: 'test', approvedAt: new Date().toISOString(),
  };
  const ledgerPath = join(mkdtempSync(join(tmpdir(), 'invoice-agent-expiry-')), 'ledger.sqlite');
  const proc = (o: { failAt?: FailPoint } = {}) =>
    new InvoicePayer({ ledger: new Ledger(ledgerPath), chain: cfg, mandate, payerKey: AGENT_KEY, receiptTimeoutMs: 5_000, now: clock, ...(o.failAt ? { failAt: o.failAt } : {}) });
  /** A request for this invoice expiring at `expiresAt` (unix seconds on the payer's clock; default: in an hour). */
  const sign = (inv: Invoice, expiresAt = clockSec() + 3600) =>
    signRequest(VENDOR_SIGNER_KEY, requestDomain(mandate), requestMessage(inv, token, expiresAt));
  return { cfg, ledgerPath, proc, sign, sent: () => transfersFrom(cfg, vault ?? AGENT), nonce: async () => (await nonces(cfg, AGENT)).pending };
}

const invoice = (id: string): Invoice => ({ id, vendorId: 'acme', payTo: VENDOR, amount: '2', currency: 'tUSD8' });
/** A deadline a minute ahead on the payer's clock: the tests, not wall-clock time, decide when it passes. */
const deadlineAhead = () => clockSec() + 60;

describe('signTransfer: the request deadline is checked immediately before the signature', () => {
  it('the boundary: 1 ms before the deadline signs; AT the deadline (and after) RequestExpiredBeforeSigningError, no signature, nothing sent, nonce unchanged', async () => {
    const w = await world();
    const sig = signingStats.signatures, bc = broadcasts, nonce = await w.nonce();
    const deadline = deadlineAhead();
    for (const at of [deadline * 1000, deadline * 1000 + 1, deadline * 1000 + 3_600_000]) {
      await assert.rejects(signTransfer(w.cfg, AGENT_KEY, VENDOR, 2_000_000n, nonce, 'ST-1', { signBefore: deadline, now: () => at }), (e: unknown) => {
        assert.ok(e instanceof RequestExpiredBeforeSigningError, String(e));
        assert.equal(e.expiresAt, deadline);
        return true;
      });
    }
    assert.equal(signingStats.signatures, sig, 'no signature');
    assert.equal(broadcasts, bc, 'nothing sent');
    assert.equal(await w.nonce(), nonce);
    // 1 ms before the deadline, without a deadline (no vendor.signer), and with the default clock and a future deadline: it signs.
    await signTransfer(w.cfg, AGENT_KEY, VENDOR, 2_000_000n, nonce, 'ST-1', { signBefore: deadline, now: () => deadline * 1000 - 1 });
    await signTransfer(w.cfg, AGENT_KEY, VENDOR, 2_000_000n, nonce, 'ST-1');
    await signTransfer(w.cfg, AGENT_KEY, VENDOR, 2_000_000n, nonce, 'ST-1', { signBefore: Math.floor(Date.now() / 1000) + 60 });
    assert.equal(signingStats.signatures, sig + 3);
    // The default clock is the wall clock: a deadline already past is refused without an injected `now`.
    await assert.rejects(signTransfer(w.cfg, AGENT_KEY, VENDOR, 2_000_000n, nonce, 'ST-1', { signBefore: Math.floor(Date.now() / 1000) - 1 }), RequestExpiredBeforeSigningError);
  });
});

for (const path of ['direct', 'vault'] as const) {
  describe(`a request that expires while the payment is prepared, ${path} path`, () => {
    it('valid at receipt, expired AT the deadline while the agent waits for the network: refused request:expired, nothing signed or sent, no nonce, no ledger row; a fresh request then pays exactly once', async () => {
      const w = await world({ vault: path === 'vault' });
      const inv = invoice(`INV-LATE-${path}`);
      const deadline = deadlineAhead();
      clockMs = deadline * 1000 - 1_000; // valid at receipt
      const stale = await w.sign(inv, deadline);
      const sig = signingStats.signatures, bc = broadcasts, nonce = await w.nonce();
      onEstimate = () => { clockMs = Math.max(clockMs, deadline * 1000); }; // the network wait reaches the deadline itself
      let r: Outcome;
      try {
        r = await w.proc().submit(inv, stale);
      } finally {
        onEstimate = undefined;
      }
      assert.equal(r.outcome, 'refused', JSON.stringify(r));
      const ref = r as Extract<Outcome, { outcome: 'refused' }>;
      assert.equal(ref.rule, 'request:expired');
      assert.match(ref.reason, /expired at .* while the agent was preparing the payment; nothing was signed or sent/);
      assert.equal(signingStats.signatures, sig, 'no signature');
      assert.equal(broadcasts, bc, 'nothing sent');
      assert.equal(await w.nonce(), nonce, 'no nonce used');
      assert.equal((await w.sent()).length, 0);
      const ledger = new Ledger(w.ledgerPath);
      assert.equal(ledger.get(inv.id), undefined, 'no ledger row: the invoice number stays payable');
      const events = ledger.events(inv.id).map((e) => e.event);
      assert.deepEqual(events, ['request-accepted', 'request-refused']);

      // The same stale request again is refused at receipt (nothing is treated as already signed).
      const again = await w.proc().submit(inv, stale);
      assert.equal(again.outcome, 'refused');
      assert.equal((again as Extract<Outcome, { outcome: 'refused' }>).rule, 'request:expired');
      assert.doesNotMatch((again as Extract<Outcome, { outcome: 'refused' }>).reason, /while the agent was preparing/, 'refused at receipt this time');

      // A fresh request: paid once; the receipt carries the FRESH request, not the expired one.
      const fresh = await w.sign(inv);
      const paid = await w.proc().submit(inv, fresh);
      assert.equal(paid.outcome, 'paid', JSON.stringify(paid));
      const receipt = (paid as Extract<Outcome, { outcome: 'paid' }>).receipt;
      assert.equal(receipt.request?.signature, fresh.signature);
      assert.equal(signingStats.signatures, sig + 1, 'exactly one signature');
      const replay = await w.proc().submit(inv, fresh);
      assert.equal(replay.outcome, 'replayed');
      assert.equal((await w.sent()).length, 1, 'exactly one transfer');
    });

    it('the other side of the boundary: the network wait ends 1 ms before the deadline, so the request is still valid at the signature and is paid once', async () => {
      const w = await world({ vault: path === 'vault' });
      const inv = invoice(`INV-EDGE-${path}`);
      const deadline = deadlineAhead();
      clockMs = deadline * 1000 - 1_000;
      const req = await w.sign(inv, deadline);
      const sig = signingStats.signatures;
      onEstimate = () => { clockMs = Math.max(clockMs, deadline * 1000 - 1); };
      let r: Outcome;
      try {
        r = await w.proc().submit(inv, req);
      } finally {
        onEstimate = undefined;
      }
      assert.equal(r.outcome, 'paid', JSON.stringify(r));
      assert.equal(clockMs, deadline * 1000 - 1, 'the clock did reach the last valid millisecond before the signature');
      assert.equal(signingStats.signatures, sig + 1);
      assert.equal((await w.sent()).length, 1);
    });

    it('signed before the request expired, crashed before broadcast: the resend after expiry rebroadcasts the SAME bytes (expiry never blocks them)', async () => {
      const w = await world({ vault: path === 'vault' });
      const inv = invoice(`INV-RB-${path}`);
      const deadline = deadlineAhead();
      clockMs = deadline * 1000 - 1_000;
      const req = await w.sign(inv, deadline);
      await assert.rejects(w.proc({ failAt: 'after-sign' }).submit(inv, req), FailPointError);
      const signedHash = new Ledger(w.ledgerPath).get(inv.id)!.tx_hash;
      const sig = signingStats.signatures;
      clockMs = deadline * 1000 + 1; // the request has expired
      const r = await w.proc().submit(inv, req);
      assert.equal(r.outcome, 'recovered', JSON.stringify(r));
      assert.equal((r as Extract<Outcome, { outcome: 'recovered' }>).receipt.txHash, signedHash, 'the same signed transaction');
      assert.equal(signingStats.signatures, sig, 'nothing new signed');
      assert.equal((await w.sent()).length, 1);
    });
  });
}
