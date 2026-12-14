/**
 * F1 (AV-02, review F2R §7): the operator's independent count of transfers (transfersFrom, behind `ops verify`, the
 * MCP tool and `ops ask`) must not be silently short when a load-balanced RPC answers the log pages from a node that is
 * behind. In the mode without a vault nothing on chain refuses a second payment, so a hidden duplicate let a paid
 * invoice read "paid and verified, the only transfer to this payee".
 *
 * Simulated here with Anvil behind a local proxy whose eth_getLogs comes from a node whose head is L: a range above L is
 * cut at L (no error), and a block asked by its hash that is above L is refused ("unknown block", as EIP-234 asks).
 *   - honest RPC: the count is complete;
 *   - every eth_getLogs from the node that is behind: INCOMPLETE (the head block asked by hash is refused);
 *   - only the ranges from the node that is behind, the head block from the up-to-date one, the duplicate IN the head
 *     block: INCOMPLETE (the two answers for the head block disagree);
 *   - same routing, the duplicate BELOW the head block: still missed. Documented limit, recorded, not asserted as safe.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createPublicClient, createWalletClient, getAddress, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { HEAD_RETRY_DELAY_MAX_MS, HEAD_RETRY_DELAY_MS, headRetryDelay, IncompleteLogScanError, makeChain, transfersFrom, type ChainConfig } from '../src/chain.js';
import { LOCAL_TEST_USD8_ABI, LOCAL_TEST_USD8_BYTECODE } from '../src/generated/local-test-usd8.js';
import { inquireInvoice } from '../src/inquiry.js';
import { Ledger } from '../src/ledger.js';
import type { Mandate } from '../src/mandate.js';
import { InvoicePayer } from '../src/payer.js';
import { freePort } from './fixtures/free-port.js';
import { foundryBin } from '../src/local-tools.js';

const PORT = await freePort();
const ANVIL = `http://127.0.0.1:${PORT}`;
const CHAIN_ID = 31337;
const PAYER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;
const PAYER = getAddress(privateKeyToAccount(PAYER_KEY).address);
const VENDOR = getAddress('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');
const results: Record<string, string> = {};

type Msg = { jsonrpc: '2.0'; id: number; method: string; params?: Array<Record<string, string>> };
let anvil: ChildProcess;
let proxy: Server;
let proxyUrl = '';
/**
 * 'honest' | 'logs': every eth_getLogs from the node at `lagHead` | 'ranges': only range queries from it.
 * Review F1R: 'crash': a query by block hash answers -32000 "method handler crashed" (the Aevum RPC's answer for a hash
 * it does not know) | 'flaky': the same, only for the next `crashes` queries by hash | 'empty': like 'logs', but a
 * non-standard node that answers [] for a hash it does not know | 'reindex': every log's logIndex shifted by one
 * | 'norange': range queries answered from block 0 (a node that ignores fromBlock).
 * Review F2RF: 'swapid': range queries return the head block's logs with another transactionHash (same number of logs:
 * a node on a fork of the head with a different transfer) | 'behind': a query by hash answers -32000 until `caughtUp`
 * (a backend that sees the head block only some time later; the test's sleep sets it, no counter).
 */
let mode: 'honest' | 'logs' | 'ranges' | 'crash' | 'flaky' | 'empty' | 'reindex' | 'norange' | 'swapid' | 'behind' = 'honest';
let crashes = 0;
let caughtUp = false;
const OTHER_TX = ('0x' + 'ab'.repeat(32)) as Hex;
let lagHead = 0n;
const raw = async (method: string, params: unknown[] = []) => {
  const j = (await (await fetch(ANVIL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
};

/** eth_getLogs as a node whose head is lagHead answers it. */
async function laggingLogs(f: Record<string, string>): Promise<unknown> {
  if (f.blockHash) {
    const b = (await raw('eth_getBlockByHash', [f.blockHash, false])) as { number: string } | null;
    if (!b || BigInt(b.number) > lagHead) {
      if (mode === 'empty') return [];
      throw new Error('unknown block');
    }
    return raw('eth_getLogs', [f]);
  }
  if (BigInt(f.fromBlock!) > lagHead) return [];
  return raw('eth_getLogs', [{ ...f, toBlock: BigInt(f.toBlock!) > lagHead ? '0x' + lagHead.toString(16) : f.toBlock }]);
}

async function answer(m: Msg): Promise<object> {
  try {
    const f = m.method === 'eth_getLogs' ? m.params![0]! : undefined;
    if (f?.blockHash && (mode === 'crash' || (mode === 'flaky' && crashes-- > 0) || (mode === 'behind' && !caughtUp))) throw new Error('method handler crashed');
    if (f && mode === 'swapid' && !f.blockHash) {
      const head = BigInt((await raw('eth_blockNumber')) as string);
      const logs = (await raw('eth_getLogs', [f])) as Array<{ blockNumber: string; transactionHash: string }>;
      return { jsonrpc: '2.0', id: m.id, result: logs.map((l) => (BigInt(l.blockNumber) === head ? { ...l, transactionHash: OTHER_TX } : l)) };
    }
    if (f && mode === 'reindex') {
      const logs = (await raw('eth_getLogs', [f])) as Array<{ logIndex: string }>;
      return { jsonrpc: '2.0', id: m.id, result: logs.map((l) => ({ ...l, logIndex: '0x' + (Number(BigInt(l.logIndex)) + 1).toString(16) })) };
    }
    if (f && mode === 'norange' && !f.blockHash) return { jsonrpc: '2.0', id: m.id, result: await raw('eth_getLogs', [{ ...f, fromBlock: '0x0' }]) };
    const lag = f !== undefined && (mode === 'logs' || mode === 'empty' || (mode === 'ranges' && !f.blockHash));
    return { jsonrpc: '2.0', id: m.id, result: lag ? await laggingLogs(f) : await raw(m.method, m.params ?? []) };
  } catch (e) {
    return { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: (e as Error).message } };
  }
}

before(async () => {
  anvil = spawn(foundryBin('anvil'), ['--port', String(PORT), '--chain-id', String(CHAIN_ID), '--silent'], { stdio: 'ignore' });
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

describe('transfersFrom: the count ends at one head block, pinned by hash', () => {
  it('a duplicate payment hidden by a node that is behind makes the count INCOMPLETE, never "verified"', async () => {
    const chainDef = makeChain({ rpcUrl: ANVIL, chainId: CHAIN_ID, token: '0x0000000000000000000000000000000000000000' });
    const pub = createPublicClient({ chain: chainDef, transport: http(ANVIL) });
    const wallet = createWalletClient({ account: privateKeyToAccount(PAYER_KEY), chain: chainDef, transport: http(ANVIL) });
    const wait = async (hash: Hex) => pub.waitForTransactionReceipt({ hash });
    const token = getAddress((await wait(await wallet.deployContract({ abi: LOCAL_TEST_USD8_ABI, bytecode: LOCAL_TEST_USD8_BYTECODE }))).contractAddress!);
    await wait(await wallet.writeContract({ address: token, abi: LOCAL_TEST_USD8_ABI, functionName: 'mint', args: [PAYER, 10_000_000n] }));
    const start = await pub.getBlockNumber();
    const direct: ChainConfig = { rpcUrl: ANVIL, chainId: CHAIN_ID, token, logsFromBlock: start };
    const viaProxy: ChainConfig = { ...direct, rpcUrl: proxyUrl, headRetryDelayMs: 0 }; // no real wait in the test (review F2RF Q-2)
    const mandate: Mandate = { chainId: CHAIN_ID, token, payer: PAYER, vendor: { id: 'acme', name: 'Acme', address: VENDOR }, maxPerInvoice: '5', maxPerDay: '5', expiresAt: null, approvedBy: 'test', approvedAt: new Date().toISOString() };
    const ledgerPath = join(mkdtempSync(join(tmpdir(), 'invoice-agent-f1-pin-')), 'ledger.sqlite');
    const ledger = new Ledger(ledgerPath);
    const paid = await new InvoicePayer({ ledger, chain: direct, mandate, payerKey: PAYER_KEY, receiptTimeoutMs: 5_000 }).submit({ id: 'INV-T1', vendorId: 'acme', payTo: VENDOR, amount: '1', currency: 'tUSD8' });
    assert.equal(paid.outcome, 'paid');
    ledger.close();
    await raw('anvil_mine', ['0x5']);
    const ask = async (name: string) => {
      const a = await inquireInvoice(viaProxy, mandate, ledgerPath, 'INV-T1');
      let count: string;
      try {
        count = String((await transfersFrom(viaProxy, PAYER, VENDOR)).length);
      } catch (e) {
        count = e instanceof IncompleteLogScanError ? 'INCOMPLETE' : `error ${(e as Error).message}`;
      }
      results[name] = `inquiry ${a.state}; transfersFrom ${count}`;
      return { a, count };
    };

    // Honest, before any duplicate: one transfer, verified.
    mode = 'honest';
    const clean = await ask('honest, no duplicate');
    assert.equal(clean.a.state, 'paid_verified', clean.a.answer);
    assert.equal(clean.count, '1');
    // Ranges from a node that has not even seen the invoice's own payment: the count lacks the receipt's transfer.
    lagHead = start;
    mode = 'ranges';
    const blind = await ask('ranges only from a node behind the payment itself, no duplicate');
    assert.equal(blind.a.state, 'cannot_verify_now', blind.a.answer);
    assert.match(blind.a.error ?? '', /own transfer/);
    // Review F1R R4: a count that has a log of the invoice's own transaction, but at another log index than the
    // receipt's transfer, does not contain the own transfer (pages and head block agree: only that check decides).
    mode = 'reindex';
    const reindexed = await ask('every log at another logIndex (same transaction), no duplicate');
    assert.equal(reindexed.count, '1');
    assert.equal(reindexed.a.state, 'cannot_verify_now', reindexed.a.answer);
    assert.match(reindexed.a.error ?? '', /own transfer/);

    // A duplicate payment to the same vendor (another ledger, a person): IN the head block.
    lagHead = BigInt((await raw('eth_blockNumber')) as string); // not pub.getBlockNumber(): viem caches it
    await wait(await wallet.writeContract({ address: token, abi: LOCAL_TEST_USD8_ABI, functionName: 'transfer', args: [VENDOR, 1_000_000n] }));
    mode = 'honest';
    const seen = await ask('honest, duplicate in the head block');
    assert.equal(seen.a.state, 'mismatch', seen.a.answer);
    assert.equal(seen.count, '2');
    for (const m of ['logs', 'ranges'] as const) {
      mode = m;
      const hidden = await ask(`${m === 'logs' ? 'every eth_getLogs' : 'ranges only'} from a node behind, duplicate in the head block`);
      assert.equal(hidden.count, 'INCOMPLETE', `${m}: ${hidden.count}`);
      assert.equal(hidden.a.state, 'cannot_verify_now', `${m}: ${hidden.a.answer}`);
      assert.match(hidden.a.error ?? '', /INCOMPLETE/);
    }
    // Review F1R P-E: the Aevum RPC's answer for a block hash it does not know (-32000 "method handler crashed"):
    // INCOMPLETE, never a count, and the message gives the node's words, not viem's "Missing or invalid parameters".
    mode = 'crash';
    const crashed = await ask('the query by hash answers -32000 "method handler crashed", duplicate in the head block');
    assert.equal(crashed.count, 'INCOMPLETE');
    assert.equal(crashed.a.state, 'cannot_verify_now', crashed.a.answer);
    assert.match(crashed.a.error ?? '', /refused twice.*method handler crashed/);
    // One refusal (a backend that has not seen the head yet), then an answer: the count is complete.
    mode = 'flaky';
    crashes = 1; // the inquiry's count is refused once, then answered on the second try
    const flaky = await ask('the query by hash refused once, then answered, duplicate in the head block');
    assert.equal(flaky.count, '2');
    assert.equal(flaky.a.state, 'mismatch', flaky.a.answer);
    // Review F2RF Q-3 (mutant X1): the pages and the query by hash return the SAME NUMBER of logs for the head block,
    // with different ids (a node on a fork of the head with another transfer). Only the id comparison sees it:
    // INCOMPLETE / cannot_verify_now (a disagreement between reads is a retry, never a mismatch nor a count).
    mode = 'swapid';
    const swapped = await ask('the pages return the head block\'s log under another transaction hash (same count), duplicate in the head block');
    assert.equal(swapped.count, 'INCOMPLETE');
    assert.equal(swapped.a.state, 'cannot_verify_now', swapped.a.answer);
    assert.match(swapped.a.error ?? '', /disagree \(1 vs 1 logs\)/);
    // Review F2RF Q-4: a non-standard node that answers [] for a hash it does not know hides the duplicate: the pages
    // (cut at the node's head) and the empty answer agree. The guarantee rests on the node refusing (Aevum does). This is
    // the DOCUMENTED LIMIT (chain.ts, PR 2), asserted as it behaves today so that any change shows up here: one transfer
    // counted, the invoice paid_verified although a duplicate exists. Not a safety claim.
    mode = 'empty';
    const empty = await ask('every eth_getLogs from a node behind that answers [] for an unknown hash, duplicate in the head block (documented limit)');
    assert.equal(empty.count, '1', 'documented limit changed: a node answering [] for an unknown hash no longer hides the duplicate');
    assert.equal(empty.a.state, 'paid_verified', `documented limit changed: ${empty.a.answer}`);

    // The duplicate is now BELOW the head block.
    await raw('anvil_mine', ['0x5']);
    mode = 'logs';
    const below = await ask('every eth_getLogs from a node behind, duplicate below the head block');
    assert.equal(below.count, 'INCOMPLETE');
    assert.equal(below.a.state, 'cannot_verify_now', below.a.answer);
    mode = 'ranges';
    await ask('ranges only from a node behind, duplicate below the head block (documented limit)'); // recorded, not asserted
    mode = 'honest';
    const after = await ask('honest, duplicate below the head block');
    assert.equal(after.a.state, 'mismatch', after.a.answer);
    assert.equal(after.count, '2');
  });

  // Review F1R R2: a page that returns a log outside the window (a node that ignores fromBlock) is refused, even when
  // the head block's answers agree.
  it('a log outside the window makes the count INCOMPLETE', async () => {
    const chainDef = makeChain({ rpcUrl: ANVIL, chainId: CHAIN_ID, token: '0x0000000000000000000000000000000000000000' });
    const pub = createPublicClient({ chain: chainDef, transport: http(ANVIL) });
    const wallet = createWalletClient({ account: privateKeyToAccount(PAYER_KEY), chain: chainDef, transport: http(ANVIL) });
    const wait = async (hash: Hex) => pub.waitForTransactionReceipt({ hash });
    const token = getAddress((await wait(await wallet.deployContract({ abi: LOCAL_TEST_USD8_ABI, bytecode: LOCAL_TEST_USD8_BYTECODE }))).contractAddress!);
    await wait(await wallet.writeContract({ address: token, abi: LOCAL_TEST_USD8_ABI, functionName: 'mint', args: [PAYER, 10_000_000n] }));
    await wait(await wallet.writeContract({ address: token, abi: LOCAL_TEST_USD8_ABI, functionName: 'transfer', args: [VENDOR, 1_000_000n] })); // before the window
    const start = BigInt((await raw('eth_blockNumber')) as string) + 1n;
    await wait(await wallet.writeContract({ address: token, abi: LOCAL_TEST_USD8_ABI, functionName: 'transfer', args: [VENDOR, 1_000_000n] }));
    await raw('anvil_mine', ['0x3']);
    const viaProxy: ChainConfig = { rpcUrl: proxyUrl, chainId: CHAIN_ID, token, logsFromBlock: start, headRetryDelayMs: 0 };
    const count = async (name: string) => {
      let c: string;
      try {
        c = String((await transfersFrom(viaProxy, PAYER, VENDOR)).length);
      } catch (e) {
        c = e instanceof IncompleteLogScanError ? `INCOMPLETE: ${e.message.split('could not be read')[1] ?? e.message}` : `error ${(e as Error).message}`;
      }
      results[name] = `transfersFrom ${c}`;
      return c;
    };
    mode = 'honest';
    assert.equal(await count('window from the block after the first transfer, honest'), '1');
    mode = 'norange';
    assert.match(await count('a node that ignores fromBlock'), /^INCOMPLETE.*outside the window/);
    mode = 'honest';
  });

  // Review F2RF Q-2: the second query by hash comes after a short, bounded wait (injected here: no real sleep). The
  // proxy's backend sees the head block only once the wait has happened (`caughtUp`, set by the injected sleep), so
  // the answer is reached because of the wait, not because of a counter.
  it('the second query by hash waits a short, bounded, configurable delay, and only after a refusal', async () => {
    assert.equal(headRetryDelay({}), HEAD_RETRY_DELAY_MS);
    assert.equal(headRetryDelay({ headRetryDelayMs: Number.NaN }), HEAD_RETRY_DELAY_MS);
    assert.equal(headRetryDelay({ headRetryDelayMs: -5 }), 0);
    assert.equal(headRetryDelay({ headRetryDelayMs: 60_000 }), HEAD_RETRY_DELAY_MAX_MS);
    assert.ok(HEAD_RETRY_DELAY_MS > 0 && HEAD_RETRY_DELAY_MS <= HEAD_RETRY_DELAY_MAX_MS && HEAD_RETRY_DELAY_MAX_MS <= 5_000);

    const chainDef = makeChain({ rpcUrl: ANVIL, chainId: CHAIN_ID, token: '0x0000000000000000000000000000000000000000' });
    const pub = createPublicClient({ chain: chainDef, transport: http(ANVIL) });
    const wallet = createWalletClient({ account: privateKeyToAccount(PAYER_KEY), chain: chainDef, transport: http(ANVIL) });
    const wait = async (hash: Hex) => pub.waitForTransactionReceipt({ hash });
    const token = getAddress((await wait(await wallet.deployContract({ abi: LOCAL_TEST_USD8_ABI, bytecode: LOCAL_TEST_USD8_BYTECODE }))).contractAddress!);
    await wait(await wallet.writeContract({ address: token, abi: LOCAL_TEST_USD8_ABI, functionName: 'mint', args: [PAYER, 10_000_000n] }));
    const start = BigInt((await raw('eth_blockNumber')) as string) + 1n;
    await wait(await wallet.writeContract({ address: token, abi: LOCAL_TEST_USD8_ABI, functionName: 'transfer', args: [VENDOR, 1_000_000n] })); // in the head block
    const base: ChainConfig = { rpcUrl: proxyUrl, chainId: CHAIN_ID, token, logsFromBlock: start };
    const run = async (cfg: ChainConfig) => {
      const slept: number[] = [];
      const sleep = async (ms: number) => {
        slept.push(ms);
        caughtUp = true;
      };
      caughtUp = false;
      let c: string;
      try {
        c = String((await transfersFrom(cfg, PAYER, VENDOR, { sleep })).length);
      } catch (e) {
        c = e instanceof IncompleteLogScanError ? `INCOMPLETE ${e.message}` : `error ${(e as Error).message}`;
      }
      return { c, slept };
    };
    try {
      // An answer is never delayed.
      mode = 'honest';
      assert.deepEqual(await run(base), { c: '1', slept: [] });
      // Refused, one wait of the default delay, then answered: the count is complete.
      mode = 'behind';
      assert.deepEqual(await run(base), { c: '1', slept: [HEAD_RETRY_DELAY_MS] });
      // The configured delay, capped.
      assert.deepEqual(await run({ ...base, headRetryDelayMs: 250 }), { c: '1', slept: [250] });
      assert.deepEqual(await run({ ...base, headRetryDelayMs: 60_000 }), { c: '1', slept: [HEAD_RETRY_DELAY_MAX_MS] });
      // Delay 0: no wait, so the backend has not caught up: INCOMPLETE (a refusal never counts as zero logs).
      const noWait = await run({ ...base, headRetryDelayMs: 0 });
      assert.deepEqual(noWait.slept, []);
      assert.match(noWait.c, /^INCOMPLETE .*refused twice: "method handler crashed" \(0 ms apart; head 0x[0-9a-f]{64};/);
      // Refused for good: exactly one wait (between the two tries, none after the second), then INCOMPLETE naming the
      // head block's hash.
      mode = 'crash';
      const headHash = ((await raw('eth_getBlockByNumber', ['latest', false])) as { hash: string }).hash;
      const refused = await run({ ...base, headRetryDelayMs: 250 });
      assert.deepEqual(refused.slept, [250]);
      assert.match(refused.c, /^INCOMPLETE .*refused twice: "method handler crashed" \(250 ms apart; head 0x[0-9a-f]{64};/);
      assert.ok(refused.c.includes(headHash), refused.c); // the head block's hash is back in the message (Q-2)
    } finally {
      mode = 'honest';
      caughtUp = false;
    }
  });
});
