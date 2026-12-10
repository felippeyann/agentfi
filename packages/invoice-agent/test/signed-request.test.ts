/**
 * Signed payment requests (src/request.ts) on a local chain: with `vendor.signer` in the mandate, the agent pays only
 * an invoice that comes with an EIP-712 PaymentRequest signed by that key, on the direct path and through the vault,
 * on the first submission and on every resend or recovery; it refuses everything else BEFORE signing (no transaction,
 * no nonce used, no ledger row: the invoice number stays payable). Without `vendor.signer` the unsigned path is kept.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createPublicClient, createWalletClient, getAddress, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { makeChain, nonces, transfersFrom, type ChainConfig } from '../src/chain.js';
import { INVOICE_MANDATE_ABI, INVOICE_MANDATE_BYTECODE } from '../src/generated/invoice-mandate.js';
import { LOCAL_TEST_USD8_ABI, LOCAL_TEST_USD8_BYTECODE } from '../src/generated/local-test-usd8.js';
import type { Invoice } from '../src/invoice.js';
import { Ledger } from '../src/ledger.js';
import type { Mandate } from '../src/mandate.js';
import { FailPointError, InvoicePayer, type FailPoint, type Outcome } from '../src/payer.js';
import { requestDigest, requestDomain, requestMessage, signRequest } from '../src/request.js';
import { vendorKey } from '../src/vault.js';
import { freePort } from './fixtures/free-port.js';
import { foundryBin, anvilCacheArgs } from '../src/local-tools.js';

const PORT = await freePort();
const RPC = `http://127.0.0.1:${PORT}`;
const CHAIN_ID = 31337;
// Anvil's public development keys (local chain only).
const OPERATOR_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;
const AGENT_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
const VENDOR_SIGNER_KEY = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba' as Hex;
const ATTACKER_KEY = '0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e' as Hex;
const AGENT = getAddress(privateKeyToAccount(AGENT_KEY).address);
const OPERATOR = getAddress(privateKeyToAccount(OPERATOR_KEY).address);
const VENDOR_SIGNER = getAddress(privateKeyToAccount(VENDOR_SIGNER_KEY).address);
const VENDOR = getAddress('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');
const OTHER = getAddress('0x90F79bf6EB2c4f870365E785982E1f101E93b906');

let anvil: ChildProcess;
const rpc = async (method: string, params: unknown[] = []) =>
  ((await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as { result: unknown }).result;

before(async () => {
  anvil = spawn(foundryBin('anvil'), ['--port', String(PORT), '--chain-id', String(CHAIN_ID), '--silent', ...anvilCacheArgs()], { stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    if (await rpc('eth_chainId').catch(() => undefined)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('anvil did not start');
});
after(() => anvil?.kill());

const chainDef = makeChain({ rpcUrl: RPC, chainId: CHAIN_ID, token: '0x0000000000000000000000000000000000000000' });
const pub = () => createPublicClient({ chain: chainDef, transport: http(RPC) });
const operator = () => createWalletClient({ account: privateKeyToAccount(OPERATOR_KEY), chain: chainDef, transport: http(RPC) });

/** A fresh world: a token, and either the direct path (the agent holds 100) or a vault holding 100. */
async function world(opts: { vault?: boolean; signer?: boolean } = {}) {
  const p = pub(), op = operator();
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
  const cfg: ChainConfig = { rpcUrl: RPC, chainId: CHAIN_ID, token, ...(vault ? { vault, vaultVendorId: 'acme' } : {}) };
  const base: Mandate = {
    chainId: CHAIN_ID, token, payer: AGENT, vendor: { id: 'acme', name: 'Acme', address: VENDOR }, ...(vault ? { vault } : {}),
    maxPerInvoice: '10', maxPerDay: '50', expiresAt: null, approvedBy: 'test', approvedAt: new Date().toISOString(),
  };
  const signed: Mandate = { ...base, vendor: { ...base.vendor, signer: VENDOR_SIGNER } };
  const ledgerPath = join(mkdtempSync(join(tmpdir(), 'invoice-agent-signed-')), 'ledger.sqlite');
  /**
   * The payers' clock (ms since epoch), for the signed request's expiry. It stands still unless a test moves it
   * (`advance`), so "the request has expired by the resend" never depends on wall-clock seconds or the machine's load.
   */
  let clockMs = Date.now();
  const advance = (ms: number) => { clockMs += ms; };
  /** A payer process on the shared ledger file (a restart each time); `signer: false` = a mandate without vendor.signer. */
  const proc = (o: { failAt?: FailPoint; signer?: boolean } = {}) =>
    new InvoicePayer({ ledger: new Ledger(ledgerPath), chain: cfg, mandate: (o.signer ?? opts.signer ?? true) ? signed : base, payerKey: AGENT_KEY, receiptTimeoutMs: 5_000, now: () => clockMs, ...(o.failAt ? { failAt: o.failAt } : {}) });
  const source = vault ?? AGENT;
  const sent = () => transfersFrom(cfg, source);
  /** The vendor's side: a request for this invoice, signed by `key` (default: the vendor's key), for this mandate's domain. */
  const sign = (inv: Invoice, o: { key?: Hex; expiresIn?: number; domain?: Partial<ReturnType<typeof requestDomain>>; payTo?: string; amount?: string } = {}) =>
    signRequest(o.key ?? VENDOR_SIGNER_KEY, { ...requestDomain(signed), ...o.domain },
      requestMessage({ ...inv, payTo: o.payTo ?? inv.payTo, amount: o.amount ?? inv.amount }, token, Math.floor(clockMs / 1000) + (o.expiresIn ?? 3600)));
  return { cfg, token, vault, ledgerPath, proc, sent, sign, advance, agentNonce: async () => (await nonces(cfg, AGENT)).latest };
}

const invoice = (id: string, amount: string, payTo: string = VENDOR): Invoice => ({ id, vendorId: 'acme', payTo, amount, currency: 'tUSD8' });
const tx = (o: Outcome) => ('receipt' in o ? o.receipt.txHash : 'txHash' in o ? o.txHash : null);
const refusal = (o: Outcome) => {
  assert.equal(o.outcome, 'refused', JSON.stringify(o));
  return o as Extract<Outcome, { outcome: 'refused' }>;
};

for (const path of ['direct', 'vault'] as const) {
  describe(`signed payment requests, ${path} path`, () => {
    it('a valid signed request is paid; the receipt carries its digest and signature; the resend returns the original receipt', async () => {
      const w = await world({ vault: path === 'vault' });
      const inv = invoice('INV-S1', '8');
      const req = await w.sign(inv);
      const p = w.proc();
      const r = await p.submit(inv, req);
      assert.equal(r.outcome, 'paid', JSON.stringify(r));
      const receipt = (r as Extract<Outcome, { outcome: 'paid' }>).receipt;
      assert.equal(receipt.request?.digest, requestDigest(req));
      assert.equal(receipt.request?.signature, req.signature);
      assert.equal(receipt.request?.signer, VENDOR_SIGNER);
      const again = await w.proc().submit(inv, req);
      assert.equal(again.outcome, 'replayed');
      assert.deepEqual((again as Extract<Outcome, { outcome: 'replayed' }>).receipt, receipt, 'the same receipt, request included');
      assert.equal((await w.sent()).length, 1);
    });

    it('unsigned, forged, expired, wrong chain, wrong vault, tampered field: refused before signing, no tx, no nonce, the id stays payable', async () => {
      const w = await world({ vault: path === 'vault' });
      const inv = invoice('INV-S2', '5');
      const p = w.proc();
      const nonce0 = await w.agentNonce();
      const cases: [string, unknown, string, RegExp][] = [
        ['unsigned', undefined, 'request:unsigned', /without a payment request signed by Acme/],
        ['forged (another key)', await w.sign(inv, { key: ATTACKER_KEY }), 'request:wrongSigner', /not by Acme's signing key/],
        ['expired', await w.sign(inv, { expiresIn: -60 }), 'request:expired', /expired at/],
        ['another chain', await w.sign(inv, { domain: { chainId: 44005 } }), 'request:wrongChain', /chain 44005/],
        ['another vault / payer', await w.sign(inv, { domain: { verifyingContract: OTHER } }), 'request:wrongVault', /signed for/],
        ['malformed', { format: 'agentfi.payment-request', version: 1 }, 'request:malformed', /malformed/],
      ];
      for (const [what, req, rule, reason] of cases) {
        const r = refusal(await p.submit(inv, req));
        assert.equal(r.rule, rule, what);
        assert.match(r.reason, reason, what);
        assert.match(r.reason, /Nothing was signed or sent, and the invoice number stays payable/, what);
      }
      // A field changed after signing: the signature no longer recovers to the vendor (the payee swapped in the request).
      const genuine = await w.sign(inv);
      const swapped = { ...genuine, message: { ...genuine.message, payTo: OTHER } };
      assert.equal(refusal(await p.submit(invoice('INV-S2', '5', OTHER), swapped)).rule, 'request:wrongSigner');
      // A genuine request for other content than the invoice: the field is named.
      const r = refusal(await p.submit(invoice('INV-S2', '6'), genuine));
      assert.equal(r.rule, 'request:mismatch');
      assert.match(r.reason, /The invoice's amount is 6000000, but Acme signed amount 5000000/);
      const injected = refusal(await p.submit(invoice('INV-S2', '5', OTHER), genuine));
      assert.equal(injected.rule, 'request:mismatch', 'an injected invoice with a swapped payee is not covered by the genuine signature');
      assert.match(injected.reason, /payTo/);

      assert.equal((await w.sent()).length, 0, 'no transfer');
      assert.equal(await w.agentNonce(), nonce0, 'nothing signed by the agent: its nonce did not move');
      assert.equal(new Ledger(w.ledgerPath).get('INV-S2'), undefined, 'no ledger row: the invoice number stays payable');
      assert.equal((await p.submit(inv, genuine)).outcome, 'paid', 'the genuine request is then paid under the same id');
      assert.equal((await w.sent()).length, 1);
    });

    it('crash after broadcast and after sign: the resend WITH the request recovers the one payment; WITHOUT it, refused, nothing new', async () => {
      for (const point of ['after-broadcast', 'after-sign'] as const) {
        const w = await world({ vault: path === 'vault' });
        const inv = invoice(`INV-C-${point}`, '3');
        const req = await w.sign(inv);
        await assert.rejects(w.proc({ failAt: point }).submit(inv, req), FailPointError);
        const restarted = w.proc();
        const unsigned = refusal(await restarted.submit(inv));
        assert.equal(unsigned.rule, 'request:unsigned');
        assert.match(unsigned.reason, /already recorded by this agent/);
        assert.equal(refusal(await restarted.submit(inv, await w.sign(inv, { key: ATTACKER_KEY }))).rule, 'request:wrongSigner');
        const r = await restarted.submit(inv, req);
        assert.equal(r.outcome, 'recovered', `${point}: ${JSON.stringify(r)}`);
        assert.equal((r as Extract<Outcome, { outcome: 'recovered' }>).receipt.request?.digest, requestDigest(req));
        const onChain = await w.sent();
        assert.equal(onChain.length, 1, `${point}: exactly one transfer`);
        assert.equal(tx(r), onChain[0]!.txHash);
      }
    });

    it('a resend after the request expired still gets the original receipt (nothing new is signed); a new invoice with an expired request does not', async () => {
      const w = await world({ vault: path === 'vault' });
      const inv = invoice('INV-E', '2');
      const req = await w.sign(inv, { expiresIn: 2 });
      assert.equal((await w.proc().submit(inv, req)).outcome, 'paid');
      w.advance(2_500); // the request has expired (it was signed for 1-2 s on the payers' clock)
      const again = await w.proc().submit(inv, req);
      assert.equal(again.outcome, 'replayed');
      assert.equal((await w.sent()).length, 1);
      const late = invoice('INV-E2', '2');
      assert.equal(refusal(await w.proc().submit(late, await w.sign(late, { expiresIn: -1 }))).rule, 'request:expired');
    });

    it('the resend exception is only for a request of THAT invoice: an expired request of INV-1 with INV-2 (already paid) is refused as a mismatch', async () => {
      const w = await world({ vault: path === 'vault' });
      const one = invoice('INV-X1', '2'), two = invoice('INV-X2', '2');
      const reqOne = await w.sign(one, { expiresIn: 2 });
      assert.equal((await w.proc().submit(one, reqOne)).outcome, 'paid');
      assert.equal((await w.proc().submit(two, await w.sign(two))).outcome, 'paid');
      w.advance(2_500);
      const r = refusal(await w.proc().submit(two, reqOne));
      assert.equal(r.rule, 'request:mismatch', 'not request:expired: the expired request was signed for INV-X1');
      assert.match(r.reason, /invoiceId/);
      assert.equal((await w.sent()).length, 2, 'nothing new');
    });
  });
}

describe('signed payment requests: mandate changes and the unsigned path', () => {
  it('a mandate that adds vendor.signer between a crash and the resend: the unsigned resend is refused, nothing new; with a request it recovers', async () => {
    const w = await world({ signer: false });
    const inv = invoice('INV-M', '4');
    await assert.rejects(w.proc({ failAt: 'after-sign', signer: false }).submit(inv), FailPointError);
    assert.equal((await w.sent()).length, 0);
    const withSigner = w.proc({ signer: true });
    assert.equal(refusal(await withSigner.submit(inv)).rule, 'request:unsigned');
    assert.equal((await w.sent()).length, 0, 'the refused resend broadcast nothing');
    const r = await withSigner.submit(inv, await w.sign(inv));
    assert.equal(r.outcome, 'recovered', JSON.stringify(r));
    assert.equal((await w.sent()).length, 1);
  });

  it('a refused (over-limit) invoice under an unsigned mandate is re-judged after the signer is added only with a valid request', async () => {
    const w = await world({ signer: false });
    const inv = invoice('INV-R', '12');
    assert.equal(refusal(await w.proc({ signer: false }).submit(inv)).rule, 'maxPerInvoice');
    assert.equal(refusal(await w.proc({ signer: true }).submit(inv)).rule, 'request:unsigned');
    assert.equal(refusal(await w.proc({ signer: true }).submit(inv, await w.sign(inv))).rule, 'maxPerInvoice', 'signed, then judged against the limits');
  });

  it('without vendor.signer the unsigned path keeps working (backward compatible); a request sent anyway is ignored', async () => {
    const w = await world({ signer: false });
    const p = w.proc();
    const r = await p.submit(invoice('INV-U', '1'));
    assert.equal(r.outcome, 'paid');
    assert.equal((r as Extract<Outcome, { outcome: 'paid' }>).receipt.request, undefined);
    assert.equal((await p.submit(invoice('INV-U2', '1'), { junk: true })).outcome, 'paid');
  });
});
