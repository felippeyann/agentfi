/**
 * The operator's side. Never needs the agent's key.
 *
 *   npm run ops -- mandate --chain-id N --token 0x… --payer 0x… --vendor-id ID --vendor-name NAME
 *                          --vendor-address 0x… --max-per-invoice 10 --max-per-day 50 [--expires ISO] --by NAME
 *                          [--vault 0x…]   pay through the operator's InvoiceMandate vault (payer = the vault's agent key)
 *                          [--vendor-signer 0x…]   require a payment request signed by this vendor key (src/request.ts)
 *                          [--no-vendor-signer]    drop an existing vendor.signer on purpose (without either flag, rewriting
 *                                                  a mandate file that has one is refused: no silent switch to unsigned)
 *   npm run ops -- status            the mandate, every invoice in the ledger, balances and on-chain transfers
 *   npm run ops -- verify <invoiceId>  checks a receipt against the chain, independently of the agent's answer
 *   npm run ops -- reconcile [<invoiceId>]  brings open rows up to what the chain says (never signs)
 *   npm run ops -- ask <invoiceId>   "was it paid?": the read-only answer the MCP tool gives, as JSON
 *   npm run ops -- resolve <invoiceId> --not-paid --by NAME --note TEXT   closes a STUCK row after the operator checked
 *                                    the payer's transaction at that nonce (refused if our transaction has appeared)
 *
 * Operator controls on the vault (read the vault, PRINT the transaction for the operator to sign with its own key:
 * `forge script … --account <name>` or `cast send … --account <name>`; these commands never sign and never read a key):
 *   npm run ops -- status --vault 0x… [--network aevum | --rpc URL --chain-id N]   the vault alone (no mandate file, no
 *                                    ledger): agent, paused, vendor, limits, expiry, spent today, balance, can the agent pay now
 *   npm run ops -- pause | unpause | revoke [--account NAME]
 *   npm run ops -- restore --agent 0x… [--days 7] [--account NAME]   setMandate naming an agent again (same vendor, limits)
 *   npm run ops -- withdraw <amount|all> [--to 0x…] [--account NAME]   (to the operator, or withdrawTo)
 *   each takes --vault / --rpc / --network aevum / --chain-id N, or falls back to INVOICE_RPC_URL and the mandate file's
 *   vault. The chain is the operator's word, never the node's: --network aevum (44005), or --chain-id N, else 44005; the
 *   node's eth_chainId must match it or the command refuses. Every printed `cast send` line carries `--chain <id>`.
 *
 * Environment: INVOICE_RPC_URL, INVOICE_MANDATE, INVOICE_LEDGER (as the agent).
 */
import { existsSync, readFileSync } from 'node:fs';
import { getAddress, isAddress, type Hex } from 'viem';
import { assertNodeChain, balanceOf, fundsSource, IncompleteLogScanError, publicClientFor, receiptOf, transfersFrom, type ChainConfig } from './chain.js';
import { compareMandates, readVault } from './vault.js';
import { KNOWN_NETWORKS, loadConfig } from './config.js';
import { describeRule, explorerTx, judgeFinality, ruleFor } from './finality.js';
import { formatUnits6 } from './invoice.js';
import { Ledger } from './ledger.js';
import { loadMandate, saveMandate, type Mandate } from './mandate.js';
import { InconsistentChainReadError, inquireInvoice, verifyInvoice } from './inquiry.js';
import { blockers, chainLabel, describeVault, parseAmount, planOperatorAction, printable, renderPlan, rpcUrlProblem, shellQuote, type OperatorAction } from './operator.js';
import { InvoicePayer } from './payer.js';

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name: string) => {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
};

async function main(): Promise<number> {
  if (cmd === 'mandate') {
    const path = process.env['INVOICE_MANDATE'];
    if (!path) throw new Error('INVOICE_MANDATE is not set');
    const req = (n: string) => {
      const v = flag(n);
      if (!v) throw new Error(`--${n} is required`);
      return v;
    };
    // Never a silent downgrade to unsigned invoices: an existing vendor.signer is kept only by naming it again
    // (--vendor-signer), and dropped only on purpose (--no-vendor-signer).
    const dropSigner = rest.includes('--no-vendor-signer');
    if (dropSigner && flag('vendor-signer') !== undefined) throw new Error('pass either --vendor-signer 0x… or --no-vendor-signer, not both');
    let current: unknown;
    if (existsSync(path)) {
      try {
        current = (JSON.parse(readFileSync(path, 'utf8')) as { vendor?: { signer?: unknown } })?.vendor?.signer;
      } catch {
        current = undefined; // an unreadable file has no signer to keep; it is replaced
      }
    }
    if (current !== undefined && current !== null && flag('vendor-signer') === undefined && !dropSigner) {
      console.log(`REFUSED: the mandate at ${path} requires payment requests signed by ${printable(String(current))} (vendor.signer), and this command names no --vendor-signer: writing it would make the agent pay invoices WITHOUT a signed request. Nothing was written.`);
      console.log(`  keep it:   add --vendor-signer ${printable(String(current))} (or another address to replace the key)`);
      console.log('  drop it:   add --no-vendor-signer (only if the operator decided the vendor no longer signs its requests)');
      return 1;
    }
    if (dropSigner && current !== undefined && current !== null) console.log(`note: vendor.signer ${printable(String(current))} removed on purpose (--no-vendor-signer): the agent now pays unsigned invoices within the mandate.`);
    saveMandate(path, {
      chainId: Number(req('chain-id')),
      token: getAddress(req('token')),
      payer: getAddress(req('payer')),
      vendor: { id: req('vendor-id'), name: req('vendor-name'), address: getAddress(req('vendor-address')), ...(flag('vendor-signer') ? { signer: getAddress(flag('vendor-signer')!) } : {}) },
      maxPerInvoice: req('max-per-invoice'),
      maxPerDay: req('max-per-day'),
      expiresAt: flag('expires') ?? null,
      approvedBy: req('by'),
      approvedAt: new Date().toISOString(),
      ...(flag('vault') ? { vault: getAddress(flag('vault')!) } : {}),
    });
    console.log(`mandate written to ${path}`);
    return 0;
  }

  if (OPERATOR_COMMANDS.has(cmd!) || (cmd === 'status' && (flag('vault') || flag('rpc') || flag('network') || flag('chain-id')))) {
    // Read-only too: the operator signs elsewhere, with its own key; no agent key is needed or kept.
    delete process.env['INVOICE_PAYER_KEY'];
    return operatorCommand();
  }

  // ask is read-only: it must not hold the key (nor need the signing settings that come with it).
  if (cmd === 'ask') delete process.env['INVOICE_PAYER_KEY'];
  const cfg = loadConfig();
  if (cmd === 'ask') {
    // Read-only, before anything that could write (no ledger binding, no node check that would abort):
    // an unreachable chain is an answer ("cannot verify now"), not an error.
    if (!rest[0]) throw new Error('usage: npm run ops -- ask <invoiceId>');
    console.log(JSON.stringify(await inquireInvoice(cfg.chain, cfg.mandate, cfg.ledgerPath, rest[0]), null, 2));
    return 0;
  }
  const ledger = new Ledger(cfg.ledgerPath);
  const m = cfg.mandate;
  // The node first: a mandate pointed at the wrong node must not bind a fresh ledger to it.
  await assertNodeChain(cfg.chain);
  ledger.bindContext({ chainId: cfg.chain.chainId, token: m.token, payer: m.payer, ...(cfg.chain.vault ? { vault: cfg.chain.vault } : {}) });

  if (cmd === 'status') {
    console.log(`Mandate (approved by ${m.approvedBy} at ${m.approvedAt}): pay ${m.vendor.name} (${m.vendor.id}) at ${m.vendor.address}, ≤ ${m.maxPerInvoice} tUSD8 per invoice, ≤ ${m.maxPerDay} per day${m.expiresAt ? `, until ${m.expiresAt}` : ''}${m.vendor.signer ? `; only requests signed by ${m.vendor.signer}` : ''}`);
    console.log(`Chain ${cfg.chain.chainId} · token ${m.token} · payer ${m.payer} · confirmation ${describeRule(ruleFor(cfg.chain))}`);
    for (const r of ledger.all()) {
      const amt = `${formatUnits6(BigInt(r.amount))} tUSD8`.padStart(13);
      console.log(`  ${r.invoice_id.padEnd(10)} ${r.status.padEnd(10)} ${amt} → ${r.pay_to}${r.tx_hash ? `  tx ${r.tx_hash}` : ''}${r.block_number ? ` block ${r.block_number}` : ''}`);
      if (r.reason) console.log(`      reason: ${r.reason}`);
    }
    if (cfg.chain.vault) {
      const on = await readVault(cfg.chain);
      const { mismatches, notes } = compareMandates(m, on);
      console.log(`Vault ${on.vault} (operator ${on.operator}): agent ${on.agent} · vendor "${printable(on.vendorId)}" → ${on.payTo} · ${notes.join('; ')}`);
      for (const x of mismatches) console.log(`  MISMATCH with the mandate file: ${x}`);
      const b = blockers(on);
      console.log(`  controls: paused ${on.paused ? 'YES' : 'no'} · agent ${on.agent === '0x0000000000000000000000000000000000000000' ? 'NONE (revoked)' : 'set'} · spent today ${formatUnits6(on.spentToday)} tUSD8, remaining ${formatUnits6(on.remainingToday)} · can the agent pay now? ${b.length ? `NO: ${b.join(', ')}` : 'yes'}`);
    }
    const source = fundsSource(cfg.chain, m.payer);
    const label = cfg.chain.vault ? 'vault' : 'payer';
    const [payerBal, vendorBal, sent] = await Promise.all([balanceOf(cfg.chain, source), balanceOf(cfg.chain, m.vendor.address), transfersFrom(cfg.chain, source)]);
    console.log(`On-chain: ${label} ${formatUnits6(payerBal)} tUSD8 · ${m.vendor.name} ${formatUnits6(vendorBal)} tUSD8 · transfers from the ${label}: ${sent.length}`);
    for (const t of sent) console.log(`  - block ${t.blockNumber} tx ${t.txHash} → ${t.to} ${formatUnits6(t.value)} tUSD8`);
    return 0;
  }

  if (cmd === 'verify') {
    const id = rest[0];
    // The same check the read-only inquiry (and the MCP tool) uses: inquiry.ts verifyInvoice.
    let v: Awaited<ReturnType<typeof verifyInvoice>>;
    try {
      v = id ? await verifyInvoice(cfg.chain, m, ledger, id) : undefined;
    } catch (e) {
      // A log page the RPC refused: the duplicate count is unknown, so this is NOT a verification (exit 1).
      // Two reads that disagree (one node behind): no verdict either, and never a "mismatch" (exit 1, not verified).
      if (e instanceof IncompleteLogScanError || e instanceof InconsistentChainReadError) {
        console.log(`${id}: NOT VERIFIED on chain ${cfg.chain.chainId}: ${e.message}`);
        return 1;
      }
      throw e;
    }
    if (!v) throw new Error(`unknown invoice ${id}`);
    const row = v.row;
    const vaultLine = () => {
      if (!v.vault) return;
      const s = v.vault.settlement;
      console.log(`  vault ${v.vault.address} settlementOf(${id}): ${s.settled ? `SETTLED, ${formatUnits6(s.amount)} tUSD8, block ${s.blockNumber}, agent ${s.agent}` : 'not settled'} · InvoiceSettled event: ${v.vault.event ? `tx ${v.vault.event.txHash} log ${v.vault.event.logIndex}` : 'none'}${v.vault.agrees ? '' : ` · DISAGREES: ${v.vault.problems.join('; ')}`}`);
    };
    if (!row.tx_hash) {
      console.log(`${id}: ${row.status}, nothing was signed by this agent${row.reason ? ` (${row.reason})` : ''}.`);
      console.log(`  transfers from the ${cfg.chain.vault ? 'vault' : 'payer'} to ${row.pay_to} on-chain: ${v.allToPayee.length}`);
      vaultLine();
      return 0;
    }
    const receipt = v.receipt;
    if (!receipt) {
      console.log(`${id}: NOT on-chain yet (tx ${row.tx_hash}, ledger status ${row.status}). Do not pay again; run reconcile.`);
      vaultLine();
      return 2;
    }
    const { match, allToPayee: all, unexplained, sameAsLedger } = v;
    const fin = v.finality!;
    const ok = v.verified;
    const notFinal = v.notFinal;
    console.log(`${id}: ${ok ? 'VERIFIED' : notFinal ? 'IN A BLOCK, NOT CONFIRMED YET' : 'NOT VERIFIED'} on chain ${cfg.chain.chainId}`);
    console.log(`  tx ${row.tx_hash} · block ${receipt.blockNumber} (${v.blockTime}) · status ${receipt.status}`);
    console.log(`  confirmation rule ${describeRule(ruleFor(cfg.chain))}: ${fin.detail}${fin.final ? ' → met' : ' → not met: do not treat it as paid yet, do not pay again; run verify again later'}`);
    const link = explorerTx(cfg.chain, row.tx_hash);
    if (link) console.log(`  explorer: ${link}`);
    vaultLine();
    console.log(`  Transfer ${fundsSource(cfg.chain, m.payer)} → ${row.pay_to}: ${match.map((t) => `${formatUnits6(t.value)} tUSD8 (log ${t.logIndex})`).join(', ') || 'none matching'}`);
    if (!sameAsLedger) console.log(`  the ledger says block ${row.block_number} log ${row.log_index}; the chain says block ${receipt.blockNumber} log ${match[0]?.logIndex ?? '-'}`);
    console.log(`  all transfers from the payer to this payee: ${all.length} (${all.map((t) => formatUnits6(t.value)).join(' + ') || '-'} tUSD8), each matched to one invoice: ${unexplained.length === 0 ? 'yes' : `NO, ${unexplained.length} unexplained: ${unexplained.map((t) => t.txHash).join(', ')}`}`);
    return ok ? 0 : notFinal ? 2 : 1;
  }

  if (cmd === 'reconcile') {
    const payer = new InvoicePayer({ ledger, chain: cfg.chain, mandate: m });
    const rows = rest[0] ? [ledger.get(rest[0])].filter((r) => r !== undefined) : ledger.all();
    for (const r of rows) {
      const after = await payer.reconcile(r!);
      console.log(`  ${after.invoice_id} ${r!.status} → ${after.status}${after.tx_hash ? ` (tx ${after.tx_hash})` : ''}`);
    }
    return 0;
  }

  if (cmd === 'resolve') {
    // Only for a STUCK invoice, after the operator looked up the payer's transaction at that nonce.
    const id = rest[0];
    const by = flag('by'), note = flag('note');
    if (!id || !rest.includes('--not-paid') || !by || !note) {
      console.log('usage: npm run ops -- resolve <invoiceId> --not-paid --by NAME --note "what you checked (explorer link, tx at that nonce)"');
      return 2;
    }
    const row = ledger.get(id);
    if (!row || row.status !== 'stuck') {
      console.log(`${id}: only a stuck invoice can be resolved (status: ${row?.status ?? 'unknown'}). Run reconcile first.`);
      return 1;
    }
    // Last look before writing: if our transaction has appeared since, it WAS paid.
    const receipt = await receiptOf(cfg.chain, row.tx_hash as Hex);
    if (receipt) {
      console.log(`${id}: transaction ${row.tx_hash} is on-chain now (block ${receipt.blockNumber}): not resolved; run reconcile.`);
      return 1;
    }
    ledger.resolveStuckAsNotPaid(id, by, note);
    console.log(`${id}: resolved as NOT paid by ${by}.`);
    return 0;
  }

  console.log('usage: npm run ops -- <mandate …|status [--vault 0x… --network aevum | --rpc URL --chain-id N]|verify <invoiceId>|reconcile [<invoiceId>]|ask <invoiceId>|resolve <invoiceId> --not-paid --by NAME --note TEXT|pause|unpause|revoke|restore --agent 0x… [--days N]|withdraw <amount|all> [--to 0x…]>');
  return 2;
}

const OPERATOR_COMMANDS = new Set(['pause', 'unpause', 'revoke', 'restore', 'withdraw']);

const AEVUM = 44005;

/**
 * The chain the operator means, never taken from the node: `--network aevum` (44005), or `--chain-id N`; neither →
 * 44005 (the deployed vault's chain). The node's eth_chainId must equal it, or nothing is read or printed: a URL
 * pointed at another chain (a typo, a fork, a hostile node) cannot steer the printed transaction there.
 */
function expectedChain(): { chainId: number; how: string } {
  const network = flag('network');
  if (network !== undefined && network !== 'aevum') throw new Error('--network: only aevum is known (for another chain pass --rpc URL --chain-id N)');
  const raw = flag('chain-id');
  if (raw !== undefined) {
    if (!/^[1-9][0-9]{0,15}$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw new Error(`--chain-id must be a whole number above 0; got ${JSON.stringify(printable(raw))}`);
    const id = Number(raw);
    if (network && id !== AEVUM) throw new Error(`--network aevum is chain ${AEVUM}, but --chain-id says ${id}: pass one of them`);
    return { chainId: id, how: `--chain-id ${id}` };
  }
  return network ? { chainId: AEVUM, how: '--network aevum' } : { chainId: AEVUM, how: `the default (${AEVUM}, QDay Aevum testnet; pass --chain-id N for another chain)` };
}

/** The vault and the node: --vault / --rpc / --network aevum / --chain-id, else INVOICE_RPC_URL and the mandate file's vault. */
async function vaultTarget(): Promise<{ cfg: ChainConfig; rpcFlags: string; mandate?: Mandate }> {
  const network = flag('network');
  const want = expectedChain();
  const mandatePath = process.env['INVOICE_MANDATE']?.trim();
  const mandate = mandatePath ? loadMandate(mandatePath) : undefined;
  const rpcUrl = flag('rpc') ?? (network ? KNOWN_NETWORKS[AEVUM]!.rpcUrl : undefined) ?? process.env['INVOICE_RPC_URL']?.trim();
  const vault = flag('vault') ?? mandate?.vault;
  if (!rpcUrl) throw new Error('no node: pass --rpc URL (or --network aevum), or set INVOICE_RPC_URL');
  // Checked before it is used or quoted into the status command printed below.
  const urlProblem = rpcUrlProblem(rpcUrl);
  if (urlProblem) throw new Error(urlProblem);
  if (!vault || !isAddress(vault)) throw new Error('no vault: pass --vault 0x… (or set INVOICE_MANDATE to a mandate file that names one)');
  const probe: ChainConfig = { rpcUrl, chainId: 0, token: '0x0000000000000000000000000000000000000000' };
  const chainId = await publicClientFor(probe).getChainId();
  if (chainId !== want.chainId) {
    throw new Error(`REFUSED: the node at ${rpcUrl} serves chain ${chainId}, but this command expects ${chainLabel(want.chainId)} (from ${want.how}). Nothing was read from the vault and nothing is printed to sign. Check the URL; if you really mean chain ${chainId}, say so with --chain-id ${chainId}.`);
  }
  if (mandate && !flag('vault') && mandate.chainId !== chainId) throw new Error(`the node at ${rpcUrl} serves chain ${chainId}, but the mandate is for chain ${mandate.chainId}`);
  const cfg: ChainConfig = { rpcUrl, chainId, token: mandate?.token ?? probe.token, vault: getAddress(vault) };
  const code = await publicClientFor(cfg).getCode({ address: getAddress(vault) });
  if (!code || code === '0x') throw new Error(`no contract at ${vault} on chain ${chainId}`);
  // The status line printed for the confirmation carries the same chain anchor as this command.
  const anchor = network ? '--network aevum' : `--chain-id ${chainId}`;
  // The mandate file counts for this vault only when it names this vault on this chain.
  const sameVault = mandate && mandate.vault === cfg.vault && mandate.chainId === chainId ? mandate : undefined;
  return { cfg, rpcFlags: flag('rpc') !== undefined || !network ? `--rpc ${shellQuote(rpcUrl)} ${anchor}` : anchor, ...(sameVault ? { mandate: sameVault } : {}) };
}

async function operatorCommand(): Promise<number> {
  const { cfg, rpcFlags, mandate } = await vaultTarget();
  const on = await readVault(cfg);
  const statusCmd = `npm run ops -- status --vault ${on.vault} ${rpcFlags}`;
  if (cmd === 'status') {
    for (const l of describeVault(on, cfg.chainId)) console.log(l);
    return 0;
  }
  let action: OperatorAction;
  if (cmd === 'withdraw') {
    const to = flag('to');
    action = { kind: 'withdraw', amount: parseAmount(rest[0], on.balance), ...(to !== undefined ? { to } : {}) };
  } else if (cmd === 'restore') {
    const agent = flag('agent');
    if (!agent) throw new Error('usage: npm run ops -- restore --agent 0x… [--days 7] [--account NAME]');
    action = { kind: 'restore', agent, days: Number(flag('days') ?? 7) };
  } else action = { kind: cmd as 'pause' | 'unpause' | 'revoke' };
  const t = { chainId: cfg.chainId, rpcUrl: cfg.rpcUrl, account: flag('account') ?? 'qday-operator', ...(mandate ? { mandate } : {}) };
  const plan = planOperatorAction(action, on, t);
  const [chainHeader, ...lines] = renderPlan(plan, on, t, statusCmd);
  console.log(chainHeader); // first: the chain every printed line is for
  console.log(describeVault(on, cfg.chainId).slice(0, 4).join('\n'));
  for (const l of lines) console.log(l);
  return plan.verdict === 'refused' ? 1 : 0;
}

// exitCode, not process.exit(): exiting with HTTP keep-alive sockets open trips a libuv assertion on Windows.
main().then((code) => {
  process.exitCode = code;
}, (e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
});
