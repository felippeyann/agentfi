/**
 * F1 (AV-02, review F2R P1): the transaction receipt behind a not_paid must be one complete answer about the
 * transaction asked for. A faulty RPC (not only a node that is behind) can answer with the receipt of ANOTHER
 * transaction, or with its logs cut short; before this check that was a not_paid (reject) for a real payment.
 *
 * Rules checked here, with the vault read served by a node that is behind (the only way to reach this branch with a
 * genuine receipt) and the transaction answered by an up-to-date node, then degraded:
 *   - an answer that is null, failed, timed out, incomplete, about another transaction, with a gap in its logs, with a
 *     log missing from its own bloom, or whose bloom says the settlement event may be there while its logs do not carry
 *     it, is inconclusive (retry), never not_paid and never settle;
 *   - a proven divergence still rejects: forged receipts that name a real transaction which did not settle the invoice
 *     (another invoice, a reverted transaction, a plain transfer) stay not_paid, on one node and through the balancer.
 *
 * Limits (not promised): an RPC that forges the logs AND the bloom consistently is believed; a bloom false positive (or
 * a forger who saturates the bloom of the transaction it names) turns a not_paid into a retry, never into a settle.
 *
 * Everything is local: one Anvil. Set F1_OUT to a file to record every case's result (the note's before/after table).
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { bytesToHex, createPublicClient, createWalletClient, getAddress, hexToBytes, http, keccak256, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { makeChain, type ChainConfig } from '../src/chain.js';
import { INVOICE_MANDATE_ABI, INVOICE_MANDATE_BYTECODE } from '../src/generated/invoice-mandate.js';
import { LOCAL_TEST_USD8_ABI, LOCAL_TEST_USD8_BYTECODE } from '../src/generated/local-test-usd8.js';
import { Ledger } from '../src/ledger.js';
import type { Mandate } from '../src/mandate.js';
import { InvoicePayer } from '../src/payer.js';
import { vendorKey } from '../src/vault.js';
import { bloomMayContain, keccak256Bytes } from '../verify/bloom.js';
import { buildReceipt, checkReceipt, type ExpectedInvoice, type Receipt } from '../verify/receipt.js';
import { rpcClient, TOPICS, verifyInvoice, type Rpc } from '../verify/verify.js';
import { freePort } from './fixtures/free-port.js';
import { foundryBin } from '../src/local-tools.js';

const PORT = await freePort();
const RPC = `http://127.0.0.1:${PORT}`;
const OPERATOR_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;
const OPERATOR = getAddress(privateKeyToAccount(OPERATOR_KEY).address);
const AGENT_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
const AGENT = getAddress(privateKeyToAccount(AGENT_KEY).address);
const PAYEE = getAddress('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');

let anvil: ChildProcess;
const real = rpcClient(RPC);
const results: Record<string, string> = {};

before(async () => {
  anvil = spawn(foundryBin('anvil'), ['--port', String(PORT), '--chain-id', '31337', '--silent'], { stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    if (await real('eth_chainId').catch(() => undefined)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('anvil did not start');
});
after(() => {
  anvil?.kill();
  if (process.env.F1_OUT) writeFileSync(process.env.F1_OUT, JSON.stringify(results, null, 2));
});

describe('keccak256 and the logs bloom, without dependencies', () => {
  it('keccak256Bytes equals viem keccak256 for lengths around the 136-byte rate', () => {
    for (const n of [0, 1, 20, 32, 135, 136, 137, 271, 272, 400]) {
      const u = new Uint8Array(n).map((_, i) => (i * 31 + n) & 255);
      assert.equal(bytesToHex(keccak256Bytes(u)), keccak256(u), `length ${n}`);
    }
  });
  it('an empty bloom contains nothing; a full bloom "contains" everything (it is only a filter)', () => {
    const empty = '0x' + '0'.repeat(512), full = '0x' + 'f'.repeat(512);
    assert.equal(bloomMayContain(empty, TOPICS.invoiceSettled), false);
    assert.equal(bloomMayContain(full, TOPICS.invoiceSettled), true);
  });
  it('all three bits are needed: a bloom with only the first two of an item\'s bits does not contain it', () => {
    const h = hexToBytes(keccak256(TOPICS.invoiceSettled as Hex));
    const bits = [0, 2, 4].map((i) => ((h[i]! << 8) | h[i + 1]!) & 2047);
    const withBits = (bs: number[]) => {
      const b = new Uint8Array(256);
      for (const bit of bs) b[255 - (bit >> 3)] = b[255 - (bit >> 3)]! | (1 << (bit & 7));
      return bytesToHex(b);
    };
    assert.equal(bloomMayContain(withBits(bits), TOPICS.invoiceSettled), true);
    if (new Set(bits).size === 3) assert.equal(bloomMayContain(withBits(bits.slice(0, 2)), TOPICS.invoiceSettled), false);
  });
});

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
  const ledgerPath = join(mkdtempSync(join(tmpdir(), 'invoice-agent-f1-')), 'ledger.sqlite');
  const beforePayment = (await real('eth_blockNumber')) as string;
  await new InvoicePayer({ ledger: new Ledger(ledgerPath), chain: cfg, mandate, payerKey: AGENT_KEY, receiptTimeoutMs: 3_000 }).submit({ id: invoiceId, vendorId: 'acme', payTo: PAYEE, amount: '2', currency: 'tUSD8' });
  const sent = async (o: Record<string, string>) => {
    const h = (await real('eth_sendTransaction', [{ from: OPERATOR, ...o }])) as string;
    // Anvil mines on its own, but under load the receipt can lag the hash by a moment: wait for it (null otherwise).
    for (let i = 0; i < 100; i++) {
      const r = (await real('eth_getTransactionReceipt', [h])) as { transactionHash: string; blockNumber: string; blockHash: string; status: string } | null;
      if (r) return r;
      await new Promise((ok) => setTimeout(ok, 50));
    }
    throw new Error(`no receipt for ${h}`);
  };
  // A reverted transaction (a token transfer of more than the operator has) and a plain successful one.
  const reverted = await sent({ to: token, data: '0xa9059cbb' + '0'.repeat(24) + PAYEE.slice(2).toLowerCase() + 'f'.repeat(64), gas: '0x30000' });
  assert.equal(reverted.status, '0x0');
  const plain = await sent({ to: PAYEE, value: '0x1' });
  await real('anvil_mine', ['0x50']); // Anvil: finalized = head − 64
  const v = await verifyInvoice({ rpc: real, vault, invoiceId, vendorId: 'acme', chainId: 31337 });
  assert.equal(v.state, 'paid_verified', v.answer);
  const receipt: Receipt = buildReceipt(v, { rpcUrl: RPC });
  const expected = (id = invoiceId): ExpectedInvoice => ({ chainId: 31337, vault, token, invoiceId: id, vendorId: 'acme', payee: PAYEE, amountUnits: '2000000' });
  const pointAt = (t: { transactionHash: string; blockNumber: string; blockHash: string }, id: string) => {
    const f = structuredClone(receipt);
    f.invoice.id = id;
    f.payment.txHash = t.transactionHash;
    f.payment.blockNumber = Number(BigInt(t.blockNumber));
    f.payment.blockHash = t.blockHash;
    return f;
  };
  return { vault, receipt, expected, beforePayment, reverted, plain, pointAt };
}

type Rx = Record<string, unknown> & { logs: Array<Record<string, unknown> & { address: string; topics: string[] }>; logsBloom: string; transactionHash: string; blockHash: string; blockNumber: string };

/** The vault read (eth_call at 'latest') on a node that is behind; everything else up to date; `override` on top. */
function vaultBehind(laggingHead: string, override: Record<string, (params: unknown[]) => unknown> = {}): Rpc {
  return async (method, params = []) => {
    if (override[method]) return override[method]!(params);
    if (method === 'eth_call' && (params as unknown[])[1] === 'latest') return real(method, [(params as unknown[])[0], laggingHead]);
    return real(method, params);
  };
}
/** The bloom of these logs, computed with viem's keccak256 (independent of verify/bloom.js). */
function bloomOf(logs: Array<{ address: unknown; topics: string[] }>): string {
  const b = new Uint8Array(256);
  for (const l of logs) {
    for (const item of [l.address as string, ...l.topics]) {
      const h = hexToBytes(keccak256(item as Hex));
      for (const i of [0, 2, 4]) {
        const bit = ((h[i]! << 8) | h[i + 1]!) & 2047;
        const at = 255 - (bit >> 3);
        b[at] = b[at]! | (1 << (bit & 7));
      }
    }
  }
  return bytesToHex(b);
}
const withoutEvent = (r: Rx) => r.logs.filter((l) => l.topics[0] !== TOPICS.invoiceSettled);
/** The receipt with these logs and THEIR bloom: a truncation (or forgery) that keeps the bloom consistent. */
const consistent = (r: Rx, logs: Rx['logs']) => ({ ...r, logs, logsBloom: bloomOf(logs) });

/** eth_getTransactionReceipt answered by the up-to-date node, then changed by `change`. */
const degraded = (change: (r: Rx) => unknown) => async (params: unknown[]) => {
  const r = (await real('eth_getTransactionReceipt', params)) as Rx | null;
  return r && change(structuredClone(r));
};

describe('a not_paid rests only on one complete answer about the receipt\'s own transaction', () => {
  let W: Awaited<ReturnType<typeof paidInvoice>>;
  before(async () => {
    W = await paidInvoice('INV-F1');
  });

  const check = async (name: string, rpc: Rpc, receipt: Receipt, expected: ExpectedInvoice) => {
    const c = await checkReceipt({ rpc, receipt, expected });
    results[name] = `${c.state}/${c.decision}`;
    return c;
  };

  it('control: the node\'s bloom is the bloom of its logs, and it holds the vault, the topic and the key', async () => {
    const r = (await real('eth_getTransactionReceipt', [W.receipt.payment.txHash])) as Rx;
    assert.equal(bloomOf(r.logs), r.logsBloom.toLowerCase());
    for (const item of [W.vault, TOPICS.invoiceSettled, W.receipt.invoice.invoiceKey]) assert.equal(bloomMayContain(r.logsBloom, item), true, item);
  });

  it('control: the genuine receipt settles on one node; through the balancer it is inconclusive', async () => {
    assert.equal((await check('control genuine, one node', real, W.receipt, W.expected())).state, 'settle');
    assert.equal((await check('control genuine, vault node behind', vaultBehind(W.beforePayment), W.receipt, W.expected())).state, 'inconclusive');
  });

  it('degraded answers about a GENUINE receipt\'s transaction (vault node behind): inconclusive, never not_paid, never settle', async () => {
    const other = async () => (await real('eth_getTransactionReceipt', [W.plain.transactionHash])) as Rx;
    const cases: Array<[string, (params: unknown[]) => unknown]> = [
      ['null', async () => null],
      ['RPC error', async () => { throw new Error('eth_getTransactionReceipt: internal error'); }],
      ['timeout', async () => { await new Promise((r) => setTimeout(r, 50)); throw new Error('eth_getTransactionReceipt: request timed out'); }],
      ['another tx\'s receipt, in its own block', other],
      ['another tx\'s receipt, moved to the declared block', async () => ({ ...(await other()), blockNumber: '0x' + W.receipt.payment.blockNumber.toString(16), blockHash: W.receipt.payment.blockHash })],
      ['no transactionHash', degraded(({ transactionHash: _t, ...r }) => r)],
      ['logs: []', degraded((r) => ({ ...r, logs: [] }))],
      ['logs without InvoiceSettled', degraded((r) => ({ ...r, logs: r.logs.filter((l) => l.topics[0] !== TOPICS.invoiceSettled) }))],
      ['logs: only the first one', degraded((r) => ({ ...r, logs: r.logs.slice(0, 1) }))],
      ['logs: only the last one', degraded((r) => ({ ...r, logs: r.logs.slice(-1) }))],
      // The next four leave the InvoiceSettled log out AND recompute the bloom from what is left (a consistent bloom), so
      // that only the check named decides: without it the answer would be a not_paid.
      ['logs with a gap in logIndex (bloom recomputed)', degraded((r) => consistent(r, withoutEvent(r).flatMap((l) => [l, { ...l, logIndex: '0x' + (Number(BigInt(l.logIndex as string)) + 2).toString(16) }])))],
      ['a log naming another transaction (bloom recomputed)', degraded((r) => consistent(r, withoutEvent(r).map((l) => ({ ...l, transactionHash: W.plain.transactionHash }))))],
      ['a log naming another block (bloom recomputed)', degraded((r) => consistent(r, withoutEvent(r).map((l) => ({ ...l, blockHash: '0x' + 'ab'.repeat(32) }))))],
      ['logs without InvoiceSettled, zero bloom', degraded((r) => ({ ...r, logs: withoutEvent(r), logsBloom: '0x' + '0'.repeat(512) }))],
      ['no logsBloom', degraded(({ logsBloom: _b, ...r }) => r)],
      ['zero bloom with the logs present', degraded((r) => ({ ...r, logsBloom: '0x' + '0'.repeat(512) }))],
      ['logs: [] and zero bloom (forged together)', degraded((r) => ({ ...r, logs: [], logsBloom: '0x' + '0'.repeat(512) }))],
      ['no logs field', degraded(({ logs: _l, ...r }) => r)],
      ['no blockHash', degraded((r) => ({ ...r, blockHash: undefined }))],
      ['unreadable blockNumber', degraded((r) => ({ ...r, blockNumber: 'soon' }))],
      ['status 0x01 (non-standard)', degraded((r) => ({ ...r, status: '0x01' }))],
    ];
    const stillNotPaid = new Set(['logs: [] and zero bloom (forged together)']); // a consistent forgery is believed: documented limit
    const wrong: string[] = []; // every case runs (and is recorded) before the test fails
    for (const [name, fn] of cases) {
      const c = await check(`genuine, vault behind, receipt: ${name}`, vaultBehind(W.beforePayment, { eth_getTransactionReceipt: fn }), W.receipt, W.expected());
      const want = stillNotPaid.has(name) ? 'not_paid' : 'inconclusive';
      if (c.state !== want || c.conclusive !== (want === 'not_paid')) wrong.push(`${name}: ${c.state} (want ${want}): ${c.answer}`);
    }
    assert.deepEqual(wrong, []);
  });

  it('missing block / head: the node has neither the transaction nor the block, or no head: inconclusive', async () => {
    const noBlock = vaultBehind(W.beforePayment, { eth_getTransactionReceipt: async () => null, eth_getBlockByNumber: async () => null });
    assert.equal((await check('genuine, vault behind, receipt null and block null', noBlock, W.receipt, W.expected())).state, 'inconclusive');
    const noHead = vaultBehind(W.beforePayment, { eth_blockNumber: async () => { throw new Error('eth_blockNumber: timeout'); } });
    assert.equal((await check('genuine, vault behind, eth_blockNumber fails', noHead, W.receipt, W.expected())).state, 'inconclusive');
  });

  it('proven divergence still rejects: forged receipts naming a real transaction that did not settle the invoice are not_paid', async () => {
    const forged: Array<[string, Receipt]> = [
      ['the real payment of another invoice', (() => { const f = structuredClone(W.receipt); f.invoice.id = 'INV-F1-NEVER'; return f; })()],
      ['a reverted transaction', W.pointAt(W.reverted, 'INV-F1-NEVER')],
      ['a plain transfer', W.pointAt(W.plain, 'INV-F1-NEVER')],
    ];
    const wrong: string[] = [];
    for (const [name, f] of forged) {
      for (const [route, rpc] of [['one node', real], ['vault node behind', vaultBehind(W.beforePayment)]] as const) {
        const c = await check(`forged (${name}), ${route}`, rpc, f, W.expected('INV-F1-NEVER'));
        if (c.state !== 'not_paid' || c.decision !== 'reject' || c.evidence !== 'transaction') wrong.push(`${name}, ${route}: ${c.state}/${c.evidence}: ${c.answer}`);
      }
    }
    assert.deepEqual(wrong, []);
  });

  it('degraded answers about a FORGED receipt never settle; a saturated bloom turns its not_paid into a retry (documented limit)', async () => {
    const f = structuredClone(W.receipt);
    f.invoice.id = 'INV-F1-NEVER';
    const lies: Array<[string, (params: unknown[]) => unknown, string]> = [
      ['saturated bloom', degraded((r) => ({ ...r, logsBloom: '0x' + 'f'.repeat(512) })), 'inconclusive'],
      ['another tx\'s receipt', async () => real('eth_getTransactionReceipt', [W.plain.transactionHash]), 'inconclusive'],
      ['logs: []', degraded((r) => ({ ...r, logs: [] })), 'not_paid'], // its bloom has the vault and the topic, not this key
    ];
    const wrong: string[] = [];
    for (const [name, fn, want] of lies) {
      const c = await check(`forged (another invoice), vault behind, receipt: ${name}`, vaultBehind(W.beforePayment, { eth_getTransactionReceipt: fn }), f, W.expected('INV-F1-NEVER'));
      if (c.state !== want) wrong.push(`${name}: ${c.state} (want ${want}): ${c.answer}`);
    }
    assert.deepEqual(wrong, []);
  });
});

// ---- F2R P2: the same rule on the settle path (verify.js), with the vault read up to date ----

describe('the settle path counts Transfer logs only in one complete receipt that carries the event it was found by', () => {
  let W: Awaited<ReturnType<typeof paidInvoice>>;
  before(async () => {
    W = await paidInvoice('INV-F1-P2');
  });
  /** One up-to-date node; only eth_getTransactionReceipt degraded. */
  const upToDate = (fn: (params: unknown[]) => unknown): Rpc => async (m, p = []) => (m === 'eth_getTransactionReceipt' ? fn(p) : real(m, p));
  const run = async (name: string, rpc: Rpc) => {
    const v = await verifyInvoice({ rpc, vault: W.vault, invoiceId: 'INV-F1-P2', vendorId: 'acme', chainId: 31337 });
    const c = await checkReceipt({ rpc, receipt: W.receipt, expected: W.expected() });
    results[`settle path, genuine, receipt: ${name}`] = `${v.state} → ${c.state}/${c.decision}`;
    return { v, c };
  };

  it('degraded receipts of the settling transaction: cannot_verify_now (retry), never mismatch, never settle', async () => {
    const cases: Array<[string, (params: unknown[]) => unknown]> = [
      ['logs: []', degraded((r) => ({ ...r, logs: [] }))],
      ['logs without InvoiceSettled', degraded((r) => ({ ...r, logs: withoutEvent(r) }))],
      ['logs without the Transfer', degraded((r) => ({ ...r, logs: r.logs.filter((l) => l.topics[0] !== TOPICS.transfer) }))],
      ['another tx\'s receipt', async () => real('eth_getTransactionReceipt', [W.plain.transactionHash])],
      ['no status', degraded(({ status: _s, ...r }) => r)],
      ['no logsBloom', degraded(({ logsBloom: _b, ...r }) => r)],
      ['zero bloom with the logs present', degraded((r) => ({ ...r, logsBloom: '0x' + '0'.repeat(512) }))],
      ['logs without InvoiceSettled, bloom recomputed', degraded((r) => consistent(r, withoutEvent(r)))],
      // Review F1R R1: the event is there, but at another log index than the one eth_getLogs returned it at (every
      // index shifted by one: still consecutive, the bloom unchanged). Not the event the node found: the answers disagree.
      ['every logIndex shifted by one (the event at another log index)', degraded((r) => ({ ...r, logs: r.logs.map((l) => ({ ...l, logIndex: '0x' + (Number(BigInt(l.logIndex as string)) + 1).toString(16) })) }))],
      ['RPC error', async () => { throw new Error('eth_getTransactionReceipt: internal error'); }],
      ['null', async () => null],
    ];
    const wrong: string[] = [];
    for (const [name, fn] of cases) {
      const { v, c } = await run(name, upToDate(fn));
      if (v.state !== 'cannot_verify_now' || c.state !== 'inconclusive') wrong.push(`${name}: page ${v.state}, check ${c.state}: ${v.answer}`);
    }
    assert.deepEqual(wrong, []);
  });

  it('control: the honest receipt is paid_verified / settle; a CONSISTENT forgery without the Transfer (bloom recomputed) is still a mismatch (documented limit)', async () => {
    const honest = await run('honest', real);
    assert.equal(honest.v.state, 'paid_verified', honest.v.answer);
    assert.equal(honest.c.state, 'settle', honest.c.answer);
    const forged = await run('logs without the Transfer, bloom recomputed', upToDate(degraded((r) => consistent(r, r.logs.filter((l) => l.topics[0] !== TOPICS.transfer)))));
    assert.equal(forged.v.state, 'mismatch', forged.v.answer);
    assert.equal(forged.c.state, 'mismatch', forged.c.answer);
  });
});

// ---- F2R P3: a mismatch from one node rests on a block that node holds as final ----

describe('a block that differs from the receipt\'s rejects only where the node holds it as final', () => {
  let W: Awaited<ReturnType<typeof paidInvoice>>;
  let forged: Receipt;
  before(async () => {
    W = await paidInvoice('INV-F1-P3');
    forged = structuredClone(W.receipt);
    forged.invoice.id = 'INV-F1-P3-NEVER';
  });
  const blockNum = async (tag: string) => Number(BigInt(((await real('eth_getBlockByNumber', [tag, false])) as { number: string }).number));
  /** The transaction's receipt as a node on another branch would give it: block n, a hash of its own, logs moved too. */
  const movedTo = (n: number) => degraded((r) => {
    const hash = '0x' + 'ab'.repeat(32);
    const blockNumber = '0x' + n.toString(16);
    return { ...r, blockNumber, blockHash: hash, logs: r.logs.map((l) => ({ ...l, blockNumber, blockHash: hash })) };
  });
  const check = async (name: string, rpc: Rpc, receipt: Receipt, expected: ExpectedInvoice) => {
    const c = await checkReceipt({ rpc, receipt, expected });
    results[`P3 ${name}`] = `${c.state}/${c.decision}`;
    return c;
  };

  it('the node puts the transaction in a block above its finalized one: inconclusive (was mismatch)', async () => {
    const head = await blockNum('latest');
    const c = await check('genuine, vault behind, tx moved above finalized', vaultBehind(W.beforePayment, { eth_getTransactionReceipt: movedTo(head) }), W.receipt, W.expected());
    assert.equal(c.state, 'inconclusive', c.answer);
    assert.equal(c.evidence, 'transaction');
  });

  it('the node puts it in another FINALIZED block: still mismatch (a node on a fork below its own finality is not caught)', async () => {
    const c = await check('genuine, vault behind, tx moved to another finalized block', vaultBehind(W.beforePayment, { eth_getTransactionReceipt: movedTo(W.receipt.payment.blockNumber + 1) }), W.receipt, W.expected());
    assert.equal(c.state, 'mismatch', c.answer);
    // The boundary: the node's finalized block itself is final.
    const fin = await blockNum('finalized');
    const edge = await check('genuine, vault behind, tx moved to exactly the finalized block', vaultBehind(W.beforePayment, { eth_getTransactionReceipt: movedTo(fin) }), W.receipt, W.expected());
    assert.equal(edge.state, 'mismatch', edge.answer);
  });

  it('the node cannot give its finalized block: inconclusive, never a mismatch', async () => {
    const noFinal = (r: unknown[]) => ((r as unknown[])[0] === 'finalized' ? null : real('eth_getBlockByNumber', r));
    const failing = (r: unknown[]) => { if ((r as unknown[])[0] === 'finalized') throw new Error('eth_getBlockByNumber: unknown block tag'); return real('eth_getBlockByNumber', r); };
    for (const [name, fn] of [['null', noFinal], ['error', failing]] as const) {
      const c = await check(`genuine, vault behind, tx moved to another finalized block, finalized ${name}`, vaultBehind(W.beforePayment, { eth_getTransactionReceipt: movedTo(W.receipt.payment.blockNumber + 1), eth_getBlockByNumber: fn }), W.receipt, W.expected());
      assert.equal(c.state, 'inconclusive', `${name}: ${c.answer}`);
    }
  });

  it('a forged receipt naming an unknown transaction in a block with another hash: mismatch if that block is final, inconclusive if not', async () => {
    const unknownTx = (D: number) => { const f = structuredClone(forged); f.payment.txHash = '0x' + 'ef'.repeat(32); f.payment.blockNumber = D; f.payment.blockHash = '0x' + 'cd'.repeat(32); return f; };
    const final = await check('forged, unknown tx, final block with another hash', real, unknownTx(W.receipt.payment.blockNumber), W.expected('INV-F1-P3-NEVER'));
    assert.equal(final.state, 'mismatch', final.answer);
    assert.equal(final.evidence, 'block');
    const head = await blockNum('latest');
    const recent = await check('forged, unknown tx, non-final block with another hash', real, unknownTx(head), W.expected('INV-F1-P3-NEVER'));
    assert.equal(recent.state, 'inconclusive', recent.answer);
    assert.equal(recent.evidence, 'block');
  });
});
