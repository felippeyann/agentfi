/**
 * The operator's controls (`npm run ops -- status --vault … | pause | unpause | revoke | restore | withdraw`): they
 * read the vault and PRINT the transaction for the operator to sign with its own key; they never sign. Here, on a
 * local Anvil, the printed `cast send` line is run as printed except for the signer (`--account <name>` becomes
 * Anvil's unlocked operator account), and `ops status --vault` must then show the new on-chain state; the agent's
 * payment is refused while revoked (vault:NotAgent, nothing signed) and paid again once an agent is restored.
 *
 * Run: npm test (in packages/invoice-agent). Needs `anvil` and `cast`, found by `src/local-tools.ts foundryBin` in this
 * order: `ANVIL_PATH` / `CAST_PATH` (an explicit binary), then the first match on PATH, then ~/.foundry/bin.
 */
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { createPublicClient, createWalletClient, getAddress, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { balanceOf, makeChain, type ChainConfig } from '../src/chain.js';
import { INVOICE_MANDATE_ABI, INVOICE_MANDATE_BYTECODE } from '../src/generated/invoice-mandate.js';
import { LOCAL_TEST_USD8_ABI, LOCAL_TEST_USD8_BYTECODE } from '../src/generated/local-test-usd8.js';
import { Ledger } from '../src/ledger.js';
import { foundryBin, anvilCacheArgs } from '../src/local-tools.js';
import type { Mandate } from '../src/mandate.js';
import { describeVault, planOperatorAction, parseAmount, printable, shellQuote, ZERO } from '../src/operator.js';
import { InvoicePayer } from '../src/payer.js';
import { vendorKey, type OnChainMandate } from '../src/vault.js';
import { freePort } from './fixtures/free-port.js';

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHAIN_ID = 31337;
// Anvil's public development keys (worthless anywhere but a local Anvil).
const OPERATOR_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;
const AGENT_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as Hex;
const NEW_AGENT_KEY = '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a' as Hex;
const OPERATOR = getAddress(privateKeyToAccount(OPERATOR_KEY).address);
const AGENT = getAddress(privateKeyToAccount(AGENT_KEY).address);
const NEW_AGENT = getAddress(privateKeyToAccount(NEW_AGENT_KEY).address);
const VENDOR = getAddress('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');
const RESCUE = getAddress('0x00000000000000000000000000000000000ae5c0');

const foundry = foundryBin;

/** A vault as read, for the pure planning tests. */
const sample = (o: Partial<OnChainMandate> = {}): OnChainMandate => ({
  vault: getAddress('0x00000000000000000000000000000000000fa017'), token: getAddress('0x456569838f1d43009A91ebA4263147Afd7233483'), operator: OPERATOR, agent: AGENT,
  expiresAt: 2_000_000_000n, paused: false, payTo: VENDOR, maxPerInvoice: 1_000_000n, maxPerDay: 1_000_000n, vendor: vendorKey('vendor-1'), vendorId: 'vendor-1',
  balance: 1_000_000n, spentToday: 0n, remainingToday: 1_000_000n, blockTime: 1_900_000_000n, ...o,
});
const AEVUM = { chainId: 44005, rpcUrl: 'https://rpc-test.qday.info', account: 'qday-operator' };

describe('ops controls: the plan printed for the operator (no chain)', () => {
  it('pause / unpause / revoke on Aevum: the forge script line (alias aevum, --account) and the cast line; never a key', () => {
    const p = planOperatorAction({ kind: 'pause' }, sample(), AEVUM);
    assert.equal(p.verdict, 'sign');
    assert.equal(p.forge[1], `forge script script/InvoiceMandate.s.sol --sig 'pause(address)' '${sample().vault}' --rpc-url aevum --account 'qday-operator' --broadcast`);
    assert.equal(p.cast, `cast send '${sample().vault}' 'pause()' --rpc-url 'https://rpc-test.qday.info' --chain '44005' --account 'qday-operator'`);
    const r = planOperatorAction({ kind: 'revoke' }, sample(), AEVUM);
    assert.match(r.forge[1]!, /--sig 'revokeAgent\(address\)'/);
    assert.match(r.cast, /'revokeAgent\(\)'/);
    assert.equal(planOperatorAction({ kind: 'unpause' }, sample({ paused: true }), AEVUM).cast.includes("'unpause()'"), true);
    for (const plan of [p, r]) for (const line of [...plan.forge, plan.cast]) assert.doesNotMatch(line, /private-key|PRIVATE_KEY|0x[0-9a-f]{64}/i, 'no key on any printed line');
  });

  it('already in that state → noop (nothing to sign); impossible actions → refused, as the contract would revert', () => {
    assert.equal(planOperatorAction({ kind: 'pause' }, sample({ paused: true }), AEVUM).verdict, 'noop');
    assert.equal(planOperatorAction({ kind: 'unpause' }, sample(), AEVUM).verdict, 'noop');
    assert.equal(planOperatorAction({ kind: 'revoke' }, sample({ agent: ZERO }), AEVUM).verdict, 'noop');
    assert.equal(planOperatorAction({ kind: 'withdraw', amount: 2_000_000n }, sample(), AEVUM).verdict, 'refused');
    assert.equal(planOperatorAction({ kind: 'withdraw', amount: 1n, to: sample().vault }, sample(), AEVUM).verdict, 'refused');
    assert.equal(planOperatorAction({ kind: 'restore', agent: OPERATOR, days: 7 }, sample({ agent: ZERO }), AEVUM).verdict, 'refused');
    assert.equal(planOperatorAction({ kind: 'restore', agent: VENDOR, days: 7 }, sample({ agent: ZERO }), AEVUM).verdict, 'refused');
    assert.equal(planOperatorAction({ kind: 'restore', agent: NEW_AGENT, days: 0 }, sample({ agent: ZERO }), AEVUM).verdict, 'refused');
    assert.throws(() => parseAmount('1e3', 0n));
    assert.equal(parseAmount('0.5', 0n), 500_000n);
    assert.equal(parseAmount('all', 7n), 7n);
  });

  it('restore keeps the vendor, payee and limits; warns that setMandate does not lift a pause; withdraw --to uses withdrawTo', () => {
    const p = planOperatorAction({ kind: 'restore', agent: NEW_AGENT, days: 7 }, sample({ agent: ZERO, paused: true }), AEVUM);
    assert.equal(p.verdict, 'sign');
    assert.match(p.forge[1]!, new RegExp(`'setMandate\\(address,address,string,address,uint48,uint48,uint256\\)' '${sample().vault}' '${NEW_AGENT}' 'vendor-1' '${VENDOR}' '1000000' '1000000' '7' `));
    assert.match(p.cast, new RegExp(`'setMandate\\(address,bytes32,address,uint48,uint48,uint40\\)' '${NEW_AGENT}' '${vendorKey('vendor-1')}' '${VENDOR}' '1000000' '1000000' '${1_900_000_000 + 7 * 86_400}' `));
    assert.ok(p.notes.some((n) => /never lifts a pause/.test(n)));
    const w = planOperatorAction({ kind: 'withdraw', amount: 500_000n, to: VENDOR }, sample(), AEVUM);
    assert.match(w.cast, new RegExp(`'withdrawTo\\(address,uint256\\)' '${VENDOR}' '500000' `));
    assert.match(planOperatorAction({ kind: 'withdraw', amount: 500_000n }, sample(), AEVUM).cast, /'withdraw\(uint256\)' '500000' /);
  });

  it('a vendor id read from the chain that is not plain [A-Za-z0-9._-] is refused: no command is printed for it', () => {
    for (const evil of ['v1;rm -rf ~', 'v$(id)', 'v`id`', "v'x", 'v"x', 'v\nrm', 'v 1', 'v\x07', '']) {
      const p = planOperatorAction({ kind: 'restore', agent: NEW_AGENT, days: 7 }, sample({ agent: ZERO, vendorId: evil }), AEVUM);
      assert.equal(p.verdict, 'refused', JSON.stringify(evil));
      assert.deepEqual([p.forge, p.cast], [[], ''], 'nothing to paste');
      assert.doesNotMatch(p.notes.join(' '), /[\x00-\x1f]/, 'the refusal itself escapes control characters');
    }
    const ok = planOperatorAction({ kind: 'restore', agent: NEW_AGENT, days: 7 }, sample({ agent: ZERO, vendorId: 'Vendor_1.a-b' }), AEVUM);
    assert.equal(ok.verdict, 'sign');
    assert.match(ok.forge[1]!, / 'Vendor_1\.a-b' /);
  });

  it('shell quoting, an unsafe account name or RPC URL refused, and control characters escaped in status', () => {
    assert.equal(shellQuote("a'b"), `'a'\\''b'`);
    assert.equal(planOperatorAction({ kind: 'pause' }, sample(), { ...AEVUM, account: 'op;id' }).verdict, 'refused');
    assert.equal(planOperatorAction({ kind: 'pause' }, sample(), { chainId: 31337, rpcUrl: 'http://x/$(id)', account: 'a' }).verdict, 'refused');
    assert.equal(printable('ok\x1b[2J\nx‮'), 'ok\\x1b[2J\\x0ax\\u{202e}');
    const lines = describeVault(sample({ vendorId: 'ev\x1b[31mil\r\n' }), 44005).join('\n');
    assert.match(lines, /vendor +"ev\\x1b\[31mil\\x0d\\x0a"/);
    assert.doesNotMatch(lines.replace(/\n/g, ''), /[\x00-\x1f\x7f]/);
  });
});

/** The words of a printed command line as bash reads them ('…' and '\'' unquoted), after `npm run ops --`. */
const opsArgs = (line: string) => [...line.matchAll(/(?:'[^']*'|\\'|[^\s'\\]+)+/g)].map((m) => m[0].replace(/'([^']*)'|\\(')/g, '$1$2')).slice(4);

describe('restore → ops mandate: the vendor.signer is never dropped silently (M2)', () => {
  const SIGNER = getAddress('0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc');
  const withSigner = { vendor: { id: 'vendor-1', name: "Acme's Ltd", address: VENDOR, signer: SIGNER }, approvedBy: 'Ops Lead' };

  it('restore prints the complete ops mandate line, with the current file\'s --vendor-signer; without a file it warns', () => {
    const p = planOperatorAction({ kind: 'restore', agent: NEW_AGENT, days: 7 }, sample({ agent: ZERO }), { ...AEVUM, mandate: withSigner });
    const line = p.notes.find((n) => n.trim().startsWith('npm run ops -- mandate'))!.trim();
    assert.ok(line, p.notes.join('\n'));
    for (const part of [`--chain-id '44005'`, `--payer '${NEW_AGENT}'`, `--vendor-id 'vendor-1'`, `--vendor-name 'Acme'\\''s Ltd'`, `--vendor-address '${VENDOR}'`, `--max-per-invoice '1'`, `--max-per-day '1'`, `--vault '${sample().vault}'`, `--vendor-signer '${SIGNER}'`, `--by 'Ops Lead'`]) {
      assert.ok(line.includes(part), `${part} in ${line}`);
    }
    assert.ok(p.notes.some((n) => /keeps --vendor-signer/.test(n)));
    const bare = planOperatorAction({ kind: 'restore', agent: NEW_AGENT, days: 7 }, sample({ agent: ZERO }), AEVUM);
    assert.ok(bare.notes.some((n) => /no mandate file for this vault was read/.test(n) && /--vendor-signer/.test(n)));
    assert.doesNotMatch(bare.notes.find((n) => n.includes('npm run ops -- mandate'))!, /--vendor-signer/);
  });

  it('ops mandate refuses to drop an existing vendor.signer unless --no-vendor-signer; the printed restore line keeps it', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'invoice-agent-m2-')), 'mandate.json');
    const env = { INVOICE_MANDATE: file };
    const base = ['--chain-id', '44005', '--token', sample().token, '--payer', AGENT, '--vendor-id', 'vendor-1', '--vendor-name', "Acme's Ltd", '--vendor-address', VENDOR, '--max-per-invoice', '1', '--max-per-day', '1', '--by', 'test', '--vault', sample().vault];
    assert.equal((await opsWith(env, 'mandate', ...base, '--vendor-signer', SIGNER)).code, 0);
    const read = () => JSON.parse(readFileSync(file, 'utf8')) as Mandate;
    assert.equal(read().vendor.signer, SIGNER);

    const silent = await opsWith(env, 'mandate', ...base);
    assert.equal(silent.code, 1, silent.text);
    assert.match(silent.text, /REFUSED: the mandate at .* requires payment requests signed by 0x9965/);
    assert.match(silent.text, /Nothing was written/);
    assert.equal(read().vendor.signer, SIGNER, 'the file is unchanged');
    assert.match((await opsWith(env, 'mandate', ...base, '--vendor-signer', SIGNER, '--no-vendor-signer')).text, /not both/);

    // The line restore prints (from this file) is accepted as is, and keeps the signer.
    const p = planOperatorAction({ kind: 'restore', agent: NEW_AGENT, days: 7 }, sample({ agent: ZERO }), { ...AEVUM, mandate: read() });
    const line = p.notes.find((n) => n.trim().startsWith('npm run ops -- mandate'))!.trim();
    const restored = await opsWith(env, ...opsArgs(line));
    assert.equal(restored.code, 0, restored.text);
    assert.equal(read().vendor.name, "Acme's Ltd", 'quoted as bash reads it');
    assert.equal(read().payer, NEW_AGENT);
    assert.equal(read().vendor.signer, SIGNER, 'still requires signed requests after the restore');

    const dropped = await opsWith(env, 'mandate', ...base, '--no-vendor-signer');
    assert.equal(dropped.code, 0, dropped.text);
    assert.match(dropped.text, /removed on purpose/);
    assert.equal(read().vendor.signer, undefined);
    assert.equal((await opsWith(env, 'mandate', ...base)).code, 0, 'no signer to keep: written as before');
  });
});

let anvil: ChildProcess;
let RPC = '';
const rpc = async (method: string, params: unknown[] = []) =>
  ((await (await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()) as { result: unknown }).result;

/** `npm run ops -- …` with no INVOICE_* environment: the vault and node come from the flags only. */
function ops(...args: string[]): Promise<{ code: number; text: string }> {
  return opsWith({}, ...args);
}
/** The same, with some INVOICE_* variables set (e.g. INVOICE_MANDATE for `ops mandate`). */
function opsWith(extra: Record<string, string>, ...args: string[]): Promise<{ code: number; text: string }> {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('INVOICE_'))), ...extra };
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['--import', 'tsx', 'src/ops.ts', ...args], { cwd: PKG, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    c.stdout!.on('data', (d) => (text += d));
    c.stderr!.on('data', (d) => (text += d));
    c.on('exit', (code) => resolve({ code: code ?? 1, text }));
  });
}

/** Runs the printed `cast send` line, with Anvil's unlocked operator account in place of `--account <name>`. */
async function runCast(text: string): Promise<void> {
  const line = /^\s*(cast send .*)$/m.exec(text)?.[1];
  assert.ok(line, `no cast line in:\n${text}`);
  const args = [...line.matchAll(/'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2]!).slice(1);
  const i = args.indexOf('--account');
  assert.equal(args[i + 1], 'test-operator');
  args.splice(i, 2, '--unlocked', '--from', OPERATOR);
  const out = await new Promise<{ code: number | null; text: string }>((resolve) => {
    const c = spawn(foundry('cast'), args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let t = '';
    c.stdout!.on('data', (d) => (t += d));
    c.stderr!.on('data', (d) => (t += d));
    c.on('exit', (code) => resolve({ code, text: t }));
  });
  assert.equal(out.code, 0, `cast failed: ${out.text}`);
}

before(async () => {
  const port = await freePort();
  RPC = `http://127.0.0.1:${port}`;
  anvil = spawn(foundry('anvil'), ['--port', String(port), '--chain-id', String(CHAIN_ID), '--silent', ...anvilCacheArgs()], { stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    if (await rpc('eth_chainId').catch(() => undefined)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('anvil did not start');
});
after(() => anvil?.kill());

describe('ops controls on a local vault: print → the operator signs → ops status confirms', () => {
  it('pause, revoke (the agent is refused: vault:NotAgent, nothing signed), restore a new key, unpause, pay, withdraw', { timeout: 120_000 }, async () => {
    const chain = makeChain({ rpcUrl: RPC, chainId: CHAIN_ID, token: ZERO });
    const pub = createPublicClient({ chain, transport: http(RPC) });
    const op = createWalletClient({ account: privateKeyToAccount(OPERATOR_KEY), chain, transport: http(RPC) });
    const wait = async (hash: Hex) => pub.waitForTransactionReceipt({ hash });
    const token = getAddress((await wait(await op.deployContract({ abi: LOCAL_TEST_USD8_ABI, bytecode: LOCAL_TEST_USD8_BYTECODE }))).contractAddress!);
    const vault = getAddress((await wait(await op.deployContract({ abi: INVOICE_MANDATE_ABI, bytecode: INVOICE_MANDATE_BYTECODE, args: [token] }))).contractAddress!);
    await wait(await op.writeContract({ address: token, abi: LOCAL_TEST_USD8_ABI, functionName: 'mint', args: [vault, 20_000_000n] }));
    const now = BigInt((await pub.getBlock()).timestamp);
    await wait(await op.writeContract({ address: vault, abi: INVOICE_MANDATE_ABI, functionName: 'setMandate', args: [AGENT, vendorKey('acme'), VENDOR, 10_000_000, 50_000_000, Number(now + 30n * 86_400n)] }));
    const cfg: ChainConfig = { rpcUrl: RPC, chainId: CHAIN_ID, token, vault, vaultVendorId: 'acme' };
    const payer = (key: Hex, address: string) => {
      const mandate: Mandate = { chainId: CHAIN_ID, token, payer: address, vendor: { id: 'acme', name: 'Acme', address: VENDOR }, vault, maxPerInvoice: '10', maxPerDay: '50', expiresAt: null, approvedBy: 'test', approvedAt: new Date().toISOString() };
      return new InvoicePayer({ ledger: new Ledger(join(mkdtempSync(join(tmpdir(), 'invoice-agent-ops-')), 'ledger.sqlite')), chain: cfg, mandate, payerKey: key, receiptTimeoutMs: 5_000 });
    };
    const flags = ['--vault', vault, '--rpc', RPC, '--chain-id', String(CHAIN_ID), '--account', 'test-operator'];
    const status = async () => (await ops('status', '--vault', vault, '--rpc', RPC, '--chain-id', String(CHAIN_ID))).text;

    let s = await status();
    assert.match(s, new RegExp(`agent +${AGENT}`));
    assert.match(s, /paused +no/);
    assert.match(s, /balance +20 tUSD8/);
    assert.match(s, /can the agent pay now\? yes/);

    // pause
    const pause = await ops('pause', ...flags);
    assert.equal(pause.code, 0, pause.text);
    assert.match(pause.text, /forge script script\/InvoiceMandate\.s\.sol --sig 'pause\(address\)' .* --account 'test-operator' --broadcast/);
    assert.match(pause.text, /EXPECTED_CHAIN_ID='31337' TUSD8='0x/, 'off Aevum, the script is told which chain and token to accept');
    const stdout = pause.text.split('\n').filter((l) => !/ExperimentalWarning|--trace-warnings/.test(l));
    assert.match(stdout[0]!, /^ON CHAIN 31337: every line below is for this chain only/, 'the chain first, prominently');
    assert.match(pause.text, /cast send .* --chain '31337' --account 'test-operator'/, 'cast signs for the stated chain (EIP-155): a node of another chain rejects the transaction');
    assert.ok(pause.text.includes(`npm run ops -- status --vault ${vault} --rpc '${RPC}' --chain-id 31337`), 'the confirmation carries the same chain anchor');
    await runCast(pause.text);
    s = await status();
    assert.match(s, /paused +YES/);
    assert.match(s, /can the agent pay now\? NO: paused/);
    assert.match((await ops('pause', ...flags)).text, /already paused: nothing to sign/);

    // revoke: one transaction; the agent's next payment is refused by the chain, nothing signed
    const revoke = await ops('revoke', ...flags);
    assert.equal(revoke.code, 0, revoke.text);
    assert.match(revoke.text, new RegExp(`REVOKE the agent ${AGENT}`));
    await runCast(revoke.text);
    s = await status();
    assert.match(s, /agent +NONE \(revoked: no key can pay\)/);
    const again = await ops('revoke', ...flags);
    assert.equal(again.code, 0);
    assert.match(again.text, /already revoked\): nothing to sign/);
    await runCast((await ops('unpause', ...flags)).text);
    assert.match(await status(), /can the agent pay now\? NO: no agent \(revoked\)/, 'unpausing does not bring a revoked agent back');
    const nonceBefore = await pub.getTransactionCount({ address: AGENT });
    const refused = await payer(AGENT_KEY, AGENT).submit({ id: 'INV-1', vendorId: 'acme', payTo: VENDOR, amount: '1', currency: 'tUSD8' });
    assert.equal(refused.outcome, 'refused');
    assert.equal((refused as { rule: string }).rule, 'vault:NotAgent');
    assert.match((refused as { reason: string }).reason, /revoked this agent's key/);
    assert.equal(await pub.getTransactionCount({ address: AGENT }), nonceBefore, 'the revoked key signed nothing');

    // restore: a NEW key (the revoked one stays revoked)
    const bad = await ops('restore', '--agent', OPERATOR, ...flags);
    assert.equal(bad.code, 1);
    assert.match(bad.text, /REFUSED/);
    const restore = await ops('restore', '--agent', NEW_AGENT, '--days', '7', ...flags);
    assert.equal(restore.code, 0, restore.text);
    await runCast(restore.text);
    s = await status();
    assert.match(s, new RegExp(`agent +${NEW_AGENT}`));
    assert.match(s, /vendor +"acme"/);
    assert.match(s, /can the agent pay now\? yes/);
    const old = await payer(AGENT_KEY, AGENT).submit({ id: 'INV-1', vendorId: 'acme', payTo: VENDOR, amount: '1', currency: 'tUSD8' });
    assert.equal((old as { rule?: string }).rule, 'vault:NotAgent', 'the revoked key is still refused');
    const paid = await payer(NEW_AGENT_KEY, NEW_AGENT).submit({ id: 'INV-1', vendorId: 'acme', payTo: VENDOR, amount: '1', currency: 'tUSD8' });
    assert.equal(paid.outcome, 'paid', JSON.stringify(paid));
    assert.match(await status(), /spent 1 tUSD8, remaining 49/);

    // withdraw: above the balance refused; all of it to another address
    const tooMuch = await ops('withdraw', '20', ...flags);
    assert.equal(tooMuch.code, 1);
    assert.match(tooMuch.text, /REFUSED: the vault holds 19 tUSD8/);
    const out = await ops('withdraw', 'all', '--to', RESCUE, ...flags);
    assert.equal(out.code, 0, out.text);
    assert.match(out.text, /'withdrawTo\(address,uint256\)'/);
    await runCast(out.text);
    assert.equal(await balanceOf(cfg, RESCUE), 19_000_000n);
    assert.match(await status(), /can the agent pay now\? NO: vault empty/);
  });

  it('refuses without a vault, and on an address with no contract', async () => {
    const none = await ops('pause', '--rpc', RPC, '--chain-id', String(CHAIN_ID));
    assert.equal(none.code, 1);
    assert.match(none.text, /no vault/);
    const empty = await ops('status', '--vault', VENDOR, '--rpc', RPC, '--chain-id', String(CHAIN_ID));
    assert.equal(empty.code, 1);
    assert.match(empty.text, /no contract at/);
  });

  it('the chain is the operator\'s word, never the node\'s: no --chain-id expects 44005; a mismatch, --network aevum on another node, or an unsafe URL refuse before printing', async () => {
    const plain = await ops('pause', '--vault', VENDOR, '--rpc', RPC, '--account', 'test-operator');
    assert.equal(plain.code, 1);
    assert.match(plain.text, /REFUSED: the node at .* serves chain 31337, but this command expects chain 44005 \(QDay Aevum testnet\) \(from the default/);
    assert.doesNotMatch(plain.text, /cast send|forge script/, 'nothing to sign is printed');
    const wrong = await ops('status', '--vault', VENDOR, '--rpc', RPC, '--chain-id', '1');
    assert.equal(wrong.code, 1);
    assert.match(wrong.text, /serves chain 31337, but this command expects chain 1 \(from --chain-id 1\)/);
    const aevum = await ops('revoke', '--vault', VENDOR, '--rpc', RPC, '--network', 'aevum', '--account', 'test-operator');
    assert.equal(aevum.code, 1);
    assert.match(aevum.text, /expects chain 44005 .*from --network aevum/);
    const both = await ops('status', '--vault', VENDOR, '--rpc', RPC, '--network', 'aevum', '--chain-id', '31337');
    assert.equal(both.code, 1);
    assert.match(both.text, /pass one of them/);
    const bad = await ops('status', '--vault', VENDOR, '--rpc', `${RPC}/$(id)`, '--chain-id', String(CHAIN_ID));
    assert.equal(bad.code, 1);
    assert.match(bad.text, /has characters that are not printed into a command/);
    const junk = await ops('status', '--vault', VENDOR, '--rpc', RPC, '--chain-id', '0x7a69');
    assert.equal(junk.code, 1);
    assert.match(junk.text, /--chain-id must be a whole number/);
  });
});
