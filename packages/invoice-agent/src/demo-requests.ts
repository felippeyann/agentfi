/**
 * `npm run demo:requests` (in packages/invoice-agent): signed payment requests end to end, on a LOCAL Anvil chain with
 * a LOCAL TEST token and an InvoiceMandate vault. Starts and stops everything it needs; touches no public network.
 *
 *   1. The operator's mandate names the vendor's SIGNING key (vendor.signer): only signed requests are paid.
 *   2. The vendor signs INV-101 with `npm run request:sign`; the agent pays it; the receipt carries the request digest.
 *   3. Refused BEFORE signing, no transaction, the agent's nonce unchanged: unsigned, forged (another key), expired,
 *      signed for another chain, an injected invoice with a swapped payee. Then the genuine INV-102 is paid: its
 *      number stayed payable.
 *   4. The same signed request again: the original receipt. A crash after broadcast (INV-103): the resend with its
 *      request recovers the one payment.
 *   5. The payee's side: `receipt:fetch --request` builds the receipt v2, `receipt:check --request` settles it against
 *      the payee's own record (vendor key included), and rejects a copy with one signed field edited (exit 4).
 *
 * Ports: DEMO_ANVIL_PORT / DEMO_AGENT_PORT, or --anvil-port / --agent-port (default 8586 / 8797). Exit 0 only if every
 * invariant held.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, getAddress, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { makeChain, nonces, transfersFrom, type ChainConfig } from './chain.js';
import { INVOICE_MANDATE_ABI, INVOICE_MANDATE_BYTECODE } from './generated/invoice-mandate.js';
import { LOCAL_TEST_USD8_ABI, LOCAL_TEST_USD8_BYTECODE } from './generated/local-test-usd8.js';
import { assertPortsFree, foundryBin, anvilCacheArgs } from './local-tools.js';
import { saveMandate, type Mandate } from './mandate.js';
import { vendorKey } from './vault.js';

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..');
// Anvil's well-known development keys (public; worthless anywhere but a local Anvil).
const KEYS = {
  operator: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  agent: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  payee: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  vendorSigner: '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba',
  impostor: '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
} as const;
const addr = (k: Hex) => getAddress(privateKeyToAccount(k).address);
const argOf = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const ANVIL_PORT = Number(argOf('anvil-port') ?? process.env['DEMO_ANVIL_PORT'] ?? 8586);
const AGENT_PORT = Number(argOf('agent-port') ?? process.env['DEMO_AGENT_PORT'] ?? 8797);
const RPC = `http://127.0.0.1:${ANVIL_PORT}`;
const CHAIN_ID = 31337;

const dir = mkdtempSync(join(tmpdir(), 'agentfi-qday-requests-'));
const transcript = process.env['DEMO_TRANSCRIPT'] ?? join(dir, 'transcript.txt');
const out = (line = '') => {
  console.log(line);
  appendFileSync(transcript, line + '\n');
};
let failures = 0;
const check = (ok: boolean, what: string) => {
  out(`  ${ok ? '✓' : '✗ INVARIANT BROKEN:'} ${what}`);
  if (!ok) failures++;
};
const children: ChildProcess[] = [];
process.on('exit', () => children.forEach((c) => c.exitCode === null && c.kill()));
process.on('SIGINT', () => process.exit(130));

async function rpc(method: string, params: unknown[] = []) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return ((await r.json()) as { result: unknown }).result;
}
async function waitFor(fn: () => Promise<boolean>, what: string, ms = 30_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await fn().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const env = { INVOICE_RPC_URL: RPC, INVOICE_MANDATE: join(dir, 'mandate.json'), INVOICE_LEDGER: join(dir, 'ledger.sqlite') };

async function startAgent(failAt?: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    cwd: PKG,
    env: { ...process.env, ...env, INVOICE_PAYER_KEY: KEYS.agent, INVOICE_PORT: String(AGENT_PORT), INVOICE_FAIL_AT: failAt ?? '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  child.stderr!.on('data', (d) => process.env['DEMO_VERBOSE'] && process.stderr.write(d));
  await waitFor(async () => (await fetch(`http://127.0.0.1:${AGENT_PORT}/health`)).ok, 'the agent');
  return child;
}
async function stopAgent(child: ChildProcess) {
  if (child.exitCode === null) {
    child.kill();
    await new Promise((r) => child.once('exit', r));
  }
}

type Answer = Record<string, any>;
async function send(body: unknown): Promise<Answer> {
  try {
    const r = await fetch(`http://127.0.0.1:${AGENT_PORT}/invoices`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return (await r.json()) as Answer;
  } catch (e) {
    return { transportError: e instanceof Error ? e.message : String(e) };
  }
}
const show = (label: string, r: Answer) => {
  if (r['transportError']) return out(`  ${label} → NO RESPONSE: ${r['transportError']}`);
  const rc = r['receipt'];
  out(`  ${label} → ${String(r['outcome']).toUpperCase()}${r['rule'] ? ` (${r['rule']})` : ''}${rc ? `: ${rc.amount} tUSD8 to ${rc.to}, tx ${rc.txHash}${rc.request ? `, request ${rc.request.digest}` : ''}` : ''}`);
  if (r['reason']) out(`      reason: ${r['reason']}`);
};

/** A node script or tsx entry in this package; returns exit code and output (the Node SQLite warning removed). */
function run(entry: string[], extraEnv: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, entry, { cwd: PKG, env: { ...process.env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    c.stdout!.on('data', (d) => (stdout += d));
    c.stderr!.on('data', (d) => (stderr += d));
    c.on('exit', (code) => resolve({ code: code ?? 1, stdout, stderr: stderr.replace(/\(node:\d+\) ExperimentalWarning[^\n]*\n|\(Use `node --trace-warnings[^\n]*\n/g, '') }));
  });
}

/** The vendor signs with the CLI, as it would on its own machine; the key is passed in the environment only. */
async function vendorSigns(invoice: Answer, label: string, o: { key?: Hex; extra?: string[] } = {}): Promise<Answer> {
  const invPath = join(dir, `${label}.invoice.json`), bodyPath = join(dir, `${label}.signed.json`);
  writeFileSync(invPath, JSON.stringify(invoice));
  const r = await run(['--import', 'tsx', 'src/request-sign.ts', '--invoice', invPath, '--mandate', env.INVOICE_MANDATE, '--out', bodyPath, ...(o.extra ?? [])], { VENDOR_SIGNER_KEY: o.key ?? KEYS.vendorSigner });
  if (r.code !== 0) throw new Error(`request:sign failed: ${r.stderr}`);
  out(`  $ npm run request:sign -- --invoice ${label}.invoice.json --mandate mandate.json${o.extra?.length ? ` ${o.extra.join(' ')}` : ''}${o.key ? '   (signed with ANOTHER key)' : ''}`);
  out(`    ${r.stderr.trim()}`);
  return JSON.parse(readFileSync(bodyPath, 'utf8')) as Answer;
}

async function main() {
  writeFileSync(transcript, '');
  out(`AgentFi × QDay — signed payment requests (LOCAL: Anvil chain ${CHAIN_ID}, LOCAL TEST token, InvoiceMandate vault, demo data)`);
  out(`Working dir: ${dir}`);
  // Its OWN chain and agent: never deploy onto, or talk to, something already listening on these ports.
  await assertPortsFree([
    { port: ANVIL_PORT, what: 'the demo\'s Anvil', env: 'DEMO_ANVIL_PORT (or --anvil-port)' },
    { port: AGENT_PORT, what: 'the demo\'s agent', env: 'DEMO_AGENT_PORT (or --agent-port)' },
  ]);
  const anvil = spawn(foundryBin('anvil'), ['--port', String(ANVIL_PORT), '--chain-id', String(CHAIN_ID), '--silent', ...anvilCacheArgs()], { stdio: 'ignore' });
  children.push(anvil);
  await waitFor(async () => (await rpc('eth_chainId')) !== undefined, 'anvil');

  const chain = makeChain({ rpcUrl: RPC, chainId: CHAIN_ID, token: '0x0000000000000000000000000000000000000000' });
  const pub = createPublicClient({ chain, transport: http(RPC) });
  const op = createWalletClient({ account: privateKeyToAccount(KEYS.operator), chain, transport: http(RPC) });
  const wait = (hash: Hex) => pub.waitForTransactionReceipt({ hash });
  const token = getAddress((await wait(await op.deployContract({ abi: LOCAL_TEST_USD8_ABI, bytecode: LOCAL_TEST_USD8_BYTECODE }))).contractAddress!);
  const vault = getAddress((await wait(await op.deployContract({ abi: INVOICE_MANDATE_ABI, bytecode: INVOICE_MANDATE_BYTECODE, args: [token] }))).contractAddress!);
  const AGENT = addr(KEYS.agent), PAYEE = addr(KEYS.payee), SIGNER = addr(KEYS.vendorSigner), IMPOSTOR = addr(KEYS.impostor);
  await wait(await op.writeContract({ address: token, abi: LOCAL_TEST_USD8_ABI, functionName: 'mint', args: [vault, 100_000_000n] }));
  const now = (await pub.getBlock()).timestamp;
  await wait(await op.writeContract({ address: vault, abi: INVOICE_MANDATE_ABI, functionName: 'setMandate', args: [AGENT, vendorKey('acme'), PAYEE, 10_000_000, 50_000_000, Number(now + 30n * 86_400n)] }));
  const cfg: ChainConfig = { rpcUrl: RPC, chainId: CHAIN_ID, token, vault, vaultVendorId: 'acme' };
  const sent = () => transfersFrom(cfg, vault);
  const agentNonce = async () => (await nonces(cfg, AGENT)).latest;

  out(`\n1. The operator's mandate: pay "acme" at ${PAYEE} through the vault ${vault}, ≤ 10 tUSD8 per invoice, and ONLY requests signed by acme's key ${SIGNER} (vendor.signer).`);
  const mandate: Mandate = {
    chainId: CHAIN_ID, token, payer: AGENT, vault,
    vendor: { id: 'acme', name: 'Acme Data Ltd', address: PAYEE, signer: SIGNER },
    maxPerInvoice: '10', maxPerDay: '50', expiresAt: null, approvedBy: 'operator (demo)', approvedAt: new Date().toISOString(),
  };
  saveMandate(env.INVOICE_MANDATE, mandate);
  let agent = await startAgent();
  const inv = (id: string, amount: string, payTo: string = PAYEE) => ({ id, vendorId: 'acme', payTo, amount, currency: 'tUSD8' as const });

  out('\n2. Acme signs INV-101 (8 tUSD8) and sends it with the invoice.');
  const body101 = await vendorSigns(inv('INV-101', '8'), 'INV-101');
  const paid = await send(body101);
  show('agent', paid);
  check(paid['outcome'] === 'paid', 'a valid signed request is paid');
  check(paid['receipt']?.request?.signer === SIGNER && /^0x[0-9a-f]{64}$/.test(paid['receipt']?.request?.digest ?? ''), 'the receipt carries the request digest and signature, signer = acme\'s key');
  check((await sent()).length === 1, 'one transfer from the vault');

  out('\n3. Five requests that must NOT be paid (INV-102, 5 tUSD8). Each is refused before the agent signs anything.');
  const nonceBefore = await agentNonce();
  const transfersBefore = (await sent()).length;
  const tries: [string, Answer, string][] = [
    ['unsigned (no request)', inv('INV-102', '5'), 'request:unsigned'],
    ['forged (signed by another key)', await vendorSigns(inv('INV-102', '5'), 'forged', { key: KEYS.impostor }), 'request:wrongSigner'],
    ['expired a minute ago', await vendorSigns(inv('INV-102', '5'), 'expired', { extra: ['--expires-in', '-60'] }), 'request:expired'],
  ];
  // Signed for another chain: the vendor's own request, with the domain of chain 44005 (flags instead of the mandate).
  const wrongChainInvPath = join(dir, 'wrong-chain.invoice.json'), wrongChainBody = join(dir, 'wrong-chain.signed.json');
  writeFileSync(wrongChainInvPath, JSON.stringify(inv('INV-102', '5')));
  const wc = await run(['--import', 'tsx', 'src/request-sign.ts', '--invoice', wrongChainInvPath, '--chain-id', '44005', '--verifying-contract', vault, '--token', token, '--out', wrongChainBody], { VENDOR_SIGNER_KEY: KEYS.vendorSigner });
  // Anvil's public keys are refused off 31337, so the wrong-chain request is signed in-process with the same key instead.
  check(wc.code === 2 && /public development keys/.test(wc.stderr), 'request:sign refuses an Anvil public key for chain 44005');
  const { requestDomain, requestMessage, signRequest } = await import('./request.js');
  const wrongChain = await signRequest(KEYS.vendorSigner, { ...requestDomain(mandate), chainId: 44005 }, requestMessage(inv('INV-102', '5'), token, Math.floor(Date.now() / 1000) + 3600));
  tries.push(['signed for chain 44005', { ...inv('INV-102', '5'), request: wrongChain }, 'request:wrongChain']);
  const genuine102 = await vendorSigns(inv('INV-102', '5'), 'INV-102');
  tries.push(['injected: the genuine request, payee swapped in the invoice', { ...genuine102, payTo: IMPOSTOR }, 'request:mismatch']);
  for (const [what, body, rule] of tries) {
    const r = await send(body);
    show(what, r);
    check(r['outcome'] === 'refused' && r['rule'] === rule, `${what}: refused (${rule})`);
  }
  check((await agentNonce()) === nonceBefore, `the agent signed nothing: its nonce is still ${nonceBefore}`);
  check((await sent()).length === transfersBefore, 'no transfer from the vault');
  const ok102 = await send(genuine102);
  show('genuine INV-102', ok102);
  check(ok102['outcome'] === 'paid', 'the invoice number stayed payable: the genuine request is paid');

  out('\n4. The same signed request again, and a crash after broadcast.');
  const again = await send(body101);
  show('INV-101 resent', again);
  check(again['outcome'] === 'replayed' && JSON.stringify(again['receipt']) === JSON.stringify(paid['receipt']), 'the resend returns the original receipt (same tx, same request digest)');
  await stopAgent(agent);
  agent = await startAgent('after-broadcast');
  const body103 = await vendorSigns(inv('INV-103', '3'), 'INV-103');
  show('INV-103 (agent killed after broadcasting)', await send(body103));
  await new Promise((r) => agent.once('exit', r));
  agent = await startAgent();
  const unsignedResend = await send(inv('INV-103', '3'));
  show('INV-103 resent WITHOUT its request', unsignedResend);
  check(unsignedResend['outcome'] === 'refused', 'a resend without the request is refused too (nothing new signed)');
  const recovered = await send(body103);
  show('INV-103 resent with its request', recovered);
  check(recovered['outcome'] === 'recovered', 'recovered: the payment found on-chain, nothing new signed');
  check((await sent()).length === 3, 'three invoices, three transfers (INV-101, INV-102, INV-103)');
  await stopAgent(agent);

  out('\n5. The payee\'s side: a portable receipt v2 for INV-101, checked against its own record with --request.');
  await rpc('anvil_mine', ['0x50']); // Anvil: finalized = head − 64
  const answerPath = join(dir, 'INV-101.answer.json'), receiptPath = join(dir, 'INV-101.receipt.json');
  writeFileSync(answerPath, JSON.stringify(paid));
  const fetched = await run(['scripts/fetch-receipt.mjs', '--vault', vault, '--invoice', 'INV-101', '--vendor', 'acme', '--rpc', RPC, '--chain', String(CHAIN_ID), '--request', answerPath, '--out', receiptPath]);
  out(`  $ npm run receipt:fetch -- --vault ${vault} --invoice INV-101 --vendor acme --rpc ${RPC} --chain ${CHAIN_ID} --request INV-101.answer.json --out INV-101.receipt.json → exit ${fetched.code}`);
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as Answer;
  check(receipt['version'] === 2 && receipt['request']?.digest === paid['receipt']?.request?.digest, 'receipt version 2 carries the request digest and signature');
  const expectedPath = join(dir, 'expected-INV-101.json');
  writeFileSync(expectedPath, JSON.stringify({ chainId: CHAIN_ID, vault, token, invoiceId: 'INV-101', vendorId: 'acme', payee: PAYEE, amountUnits: '8000000', vendorSigner: SIGNER }, null, 2));
  const settle = await run(['scripts/check-receipt.mjs', '--receipt', receiptPath, '--expect', expectedPath, '--rpc', RPC, '--request']);
  out(`  $ npm run receipt:check -- --receipt INV-101.receipt.json --expect expected-INV-101.json --rpc ${RPC} --request → exit ${settle.code}`);
  for (const l of settle.stdout.trim().split('\n').slice(0, 2)) out(`    ${l}`);
  check(settle.code === 0 && /^SETTLE/.test(settle.stdout), 'receipt:check --request settles the genuine receipt');
  const tampered = structuredClone(receipt);
  tampered['request'].message.amount = '9000000';
  const tamperedPath = join(dir, 'INV-101.tampered.json');
  writeFileSync(tamperedPath, JSON.stringify(tampered));
  const rejected = await run(['scripts/check-receipt.mjs', '--receipt', tamperedPath, '--expect', expectedPath, '--rpc', RPC, '--request']);
  out(`  $ npm run receipt:check -- --receipt INV-101.tampered.json (request.message.amount edited to 9000000) … --request → exit ${rejected.code}`);
  for (const l of rejected.stdout.trim().split('\n').slice(0, 3)) out(`    ${l}`);
  check(rejected.code === 4 && /REQUEST_INVALID/.test(rejected.stdout) && /field: signer/.test(rejected.stdout), 'a tampered signed field is rejected (exit 4, REQUEST_INVALID, field: signer): the edited request no longer recovers to the vendor\'s key');

  out(`\n${failures === 0 ? 'OK: every invariant held.' : `FAILED: ${failures} invariant(s) broken.`}`);
  out(`Transcript: ${transcript}`);
  return failures === 0 ? 0 : 1;
}

main().then((code) => process.exit(code), (e) => {
  out(`ERROR: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  process.exit(1);
});
