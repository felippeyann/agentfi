/**
 * The operator's controls on the InvoiceMandate vault: pause, unpause, revoke the agent, restore (or replace) it,
 * withdraw. `npm run ops -- <command>` reads the vault, checks the action makes sense, and PRINTS the transaction
 * for the operator to sign with its own key on its own machine (Foundry's CLI signer: `--account <keystore>`,
 * or `--ledger`). Nothing here signs, sends or reads a private key: the operator's key never passes through this
 * package. After the owner runs the printed line, `ops status --vault …` (or the verification page) shows the new
 * on-chain state.
 */
import { getAddress, isAddress, parseUnits } from 'viem';
import { formatUnits6 } from './invoice.js';
import type { OnChainMandate } from './vault.js';

export const ZERO = '0x0000000000000000000000000000000000000000';
const AEVUM = 44005;

export type OperatorAction =
  | { kind: 'pause' }
  | { kind: 'unpause' }
  | { kind: 'revoke' }
  | { kind: 'restore'; agent: string; days: number }
  | { kind: 'withdraw'; amount: bigint; to?: string };

export interface OperatorTarget {
  chainId: number;
  /** The node the operator signs against (printed into the command lines). */
  rpcUrl: string;
  /** The Foundry keystore name (`cast wallet import <name> --interactive`); default qday-operator. */
  account: string;
}

export interface OperatorPlan {
  /** refused: the action cannot succeed (nothing to sign; exit 1). noop: already in that state (exit 0). */
  verdict: 'sign' | 'noop' | 'refused';
  title: string;
  /** forge script: simulate, then broadcast (checks chain id, token and that the signer is the operator). */
  forge: string[];
  /** The same call in one line with cast (no script checks). */
  cast: string;
  /** What `ops status` shows once it is mined. */
  expect: string;
  notes: string[];
}

/** "1.5" / "all" → base units (6 decimals); refuses anything but a plain decimal above 0. */
export function parseAmount(v: string | undefined, balance: bigint): bigint {
  if (v === 'all') return balance;
  if (!v || !/^\d{1,15}(\.\d{1,6})?$/.test(v) || !/[1-9]/.test(v)) throw new Error(`the amount must be a plain decimal in tUSD8 above 0 (e.g. 1 or 0.5), or "all"; got ${JSON.stringify(v ?? '')}`);
  return parseUnits(v, 6);
}

/**
 * The action as the operator would type it, checked against the vault as read now. Mirrors the contract's own
 * checks (so a refused plan is one the chain would revert) and adds what the chain does not say (a pause is not
 * lifted by setMandate; a restored key must also be in the agent's mandate file).
 */
export function planOperatorAction(action: OperatorAction, on: OnChainMandate, t: OperatorTarget): OperatorPlan {
  const v = on.vault;
  const rpcAlias = t.chainId === AEVUM ? 'aevum' : t.rpcUrl;
  // On another chain than Aevum the script needs to be told which chain and token to accept (bash syntax).
  const envPrefix = t.chainId === AEVUM ? '' : `EXPECTED_CHAIN_ID=${t.chainId} TUSD8=${on.token} `;
  const forge = (sig: string, args: string) => {
    const base = `${envPrefix}forge script script/InvoiceMandate.s.sol --sig "${sig}" ${args} --rpc-url ${rpcAlias} --account ${t.account}`;
    return [`${base}    # simulate`, `${base} --broadcast`];
  };
  const cast = (sig: string, args = '') => `cast send ${v} "${sig}"${args ? ` ${args}` : ''} --rpc-url ${t.rpcUrl} --account ${t.account}`;
  const notes: string[] = [];
  const refuse = (title: string, why: string): OperatorPlan => ({ verdict: 'refused', title, forge: [], cast: '', expect: '', notes: [why] });
  const noop = (title: string, why: string): OperatorPlan => ({ verdict: 'noop', title, forge: [], cast: '', expect: '', notes: [why] });

  switch (action.kind) {
    case 'pause':
      if (on.paused) return noop('PAUSE the vault', 'the vault is already paused: nothing to sign.');
      return { verdict: 'sign', title: 'PAUSE the vault: every payInvoice reverts MandatePaused from the next block; the agent, the mandate and the funds stay as they are', forge: forge('pause(address)', v), cast: cast('pause()'), expect: 'paused YES · can the agent pay now? NO', notes };
    case 'unpause':
      if (!on.paused) return noop('UNPAUSE the vault', 'the vault is not paused: nothing to sign.');
      if (on.agent === ZERO) notes.push('the agent is revoked: unpausing alone lets nobody pay (restore an agent with ops restore).');
      return { verdict: 'sign', title: 'UNPAUSE the vault: the agent the vault names can pay again, within the mandate', forge: forge('unpause(address)', v), cast: cast('unpause()'), expect: 'paused no', notes };
    case 'revoke':
      if (on.agent === ZERO) return noop('REVOKE the agent', 'the vault has no agent (already revoked): nothing to sign (the contract would revert NoAgent).');
      return {
        verdict: 'sign', title: `REVOKE the agent ${on.agent}: from the next block every payInvoice it signs reverts NotAgent; nothing else changes (funds, limits, settlements, pause)`,
        forge: forge('revokeAgent(address)', v), cast: cast('revokeAgent()'), expect: 'agent NONE (revoked) · can the agent pay now? NO', notes: ['the revoked key stays revoked for good unless a later setMandate names it again (ops restore).'],
      };
    case 'restore': {
      const title = 'RESTORE an agent (setMandate)';
      if (!isAddress(action.agent)) return refuse(title, `--agent must be an address; got ${JSON.stringify(action.agent)}`);
      const agent = getAddress(action.agent);
      if (agent === ZERO || agent === on.operator) return refuse(title, 'the agent cannot be 0x0 or the operator itself (the contract reverts InvalidMandate("agent")).');
      if (agent === on.payTo || agent === on.token || agent === on.vault) return refuse(title, 'the agent cannot be the payee, the token or the vault (the contract reverts InvalidMandate).');
      if (on.vendor === `0x${'0'.repeat(64)}` || on.payTo === ZERO) return refuse(title, 'the vault has never had a mandate: set the first one with the setMandate script (README, the owner\'s three transactions).');
      if (!Number.isInteger(action.days) || action.days < 1 || action.days > 365) return refuse(title, '--days must be a whole number of days, 1-365.');
      const expiresAt = on.blockTime + BigInt(action.days) * 86_400n;
      if (on.paused) notes.push('the vault is PAUSED and setMandate never lifts a pause: run ops unpause too once you want payments to resume.');
      if (on.agent === agent) notes.push('this key is already the vault\'s agent: setMandate only renews the expiry.');
      else if (on.agent !== ZERO) notes.push(`this REPLACES the current agent ${on.agent} (it can no longer pay).`);
      notes.push('the same vendor id, payee and limits as now; only the agent and the expiry change. The agent\'s mandate file must name this key as payer (ops mandate … --payer), or the agent refuses to start.');
      notes.push(`the forge line computes the expiry when it runs (${action.days} days); the cast line fixes it now: ${new Date(Number(expiresAt) * 1000).toISOString()}.`);
      return {
        verdict: 'sign', title: `RESTORE: name ${agent} as the agent, vendor "${on.vendorId}" → ${on.payTo}, ≤ ${formatUnits6(on.maxPerInvoice)} tUSD8 per invoice, ≤ ${formatUnits6(on.maxPerDay)} per UTC day, ${action.days} days`,
        forge: forge('setMandate(address,address,string,address,uint48,uint48,uint256)', `${v} ${agent} ${on.vendorId} ${on.payTo} ${on.maxPerInvoice} ${on.maxPerDay} ${action.days}`),
        cast: cast('setMandate(address,bytes32,address,uint48,uint48,uint40)', `${agent} ${on.vendor} ${on.payTo} ${on.maxPerInvoice} ${on.maxPerDay} ${expiresAt}`),
        expect: `agent ${agent}${on.paused ? ' · paused YES (until ops unpause)' : ' · can the agent pay now? yes'}`, notes,
      };
    }
    case 'withdraw': {
      const title = 'WITHDRAW tUSD8 from the vault';
      if (action.amount <= 0n) return refuse(title, 'the vault holds nothing to withdraw.');
      if (action.amount > on.balance) return refuse(title, `the vault holds ${formatUnits6(on.balance)} tUSD8, less than ${formatUnits6(action.amount)} (the transfer would revert).`);
      const human = `${formatUnits6(action.amount)} tUSD8`;
      if (action.to !== undefined) {
        if (!isAddress(action.to)) return refuse(title, `--to must be an address; got ${JSON.stringify(action.to)}`);
        const to = getAddress(action.to);
        if (to === ZERO || to === on.vault) return refuse(title, 'the recipient cannot be 0x0 or the vault itself (InvalidRecipient).');
        return { verdict: 'sign', title: `WITHDRAW ${human} from the vault to ${to}`, forge: forge('withdrawTo(address,address,uint256)', `${v} ${to} ${action.amount}`), cast: cast('withdrawTo(address,uint256)', `${to} ${action.amount}`), expect: `balance ${formatUnits6(on.balance - action.amount)} tUSD8`, notes };
      }
      if (on.balance === action.amount && !on.paused && on.agent !== ZERO) notes.push('this empties the vault: the agent\'s next payment reverts (TransferFailed) until it is funded again.');
      return { verdict: 'sign', title: `WITHDRAW ${human} from the vault to the operator ${on.operator}`, forge: forge('withdraw(address,uint256)', `${v} ${action.amount}`), cast: cast('withdraw(uint256)', String(action.amount)), expect: `balance ${formatUnits6(on.balance - action.amount)} tUSD8`, notes };
    }
  }
}

/** Why the agent cannot pay right now (empty: it can, within the limits). */
export function blockers(on: OnChainMandate): string[] {
  const out: string[] = [];
  if (on.agent === ZERO) out.push('no agent (revoked)');
  if (on.paused) out.push('paused');
  if (on.expiresAt <= on.blockTime) out.push('mandate expired');
  if (on.balance === 0n) out.push('vault empty');
  if (on.remainingToday === 0n) out.push('daily limit reached');
  return out;
}

/** The vault's state, as `ops status --vault` prints it. */
export function describeVault(on: OnChainMandate, chainId: number): string[] {
  const b = blockers(on);
  const expired = on.expiresAt <= on.blockTime;
  return [
    `Vault ${on.vault} (InvoiceMandate) on chain ${chainId}`,
    `  operator   ${on.operator}`,
    `  agent      ${on.agent === ZERO ? 'NONE (revoked: no key can pay)' : on.agent}`,
    `  paused     ${on.paused ? 'YES (every payInvoice reverts MandatePaused)' : 'no'}`,
    `  vendor     "${on.vendorId}" → payTo ${on.payTo}`,
    `  limits     ≤ ${formatUnits6(on.maxPerInvoice)} tUSD8 per invoice, ≤ ${formatUnits6(on.maxPerDay)} per calendar UTC day`,
    `  expires    ${on.expiresAt === 0n ? 'never set' : new Date(Number(on.expiresAt) * 1000).toISOString()}${expired && on.expiresAt !== 0n ? ' (EXPIRED)' : ''}`,
    `  today      spent ${formatUnits6(on.spentToday)} tUSD8, remaining ${formatUnits6(on.remainingToday)}`,
    `  balance    ${formatUnits6(on.balance)} tUSD8 (token ${on.token})`,
    `  can the agent pay now? ${b.length ? `NO: ${b.join(', ')}` : 'yes, within the limits'}`,
  ];
}

/** The plan as printed by `ops <command>`. */
export function renderPlan(p: OperatorPlan, on: OnChainMandate, t: OperatorTarget, statusCmd: string): string[] {
  const lines = [`${p.verdict === 'sign' ? 'To ' : ''}${p.title}${p.verdict === 'sign' ? ':' : ''}`];
  if (p.verdict !== 'sign') {
    for (const n of p.notes) lines.push(`  ${p.verdict === 'refused' ? 'REFUSED: ' : ''}${n}`);
    return lines;
  }
  lines.push(
    `  sign it yourself, with the operator's key (${on.operator}); this command never signs and never reads a key.`,
    `  check the keystore first: cast wallet address --account ${t.account}   → must print ${on.operator}`,
    '  with the deploy script (checks the chain, the token and that the signer is the operator):',
    '    cd packages/invoice-agent/contracts',
    ...p.forge.map((l) => `    ${l}`),
    '  or in one line with cast (no script checks):',
    `    ${p.cast}`,
    '  then confirm on-chain (anyone can, no key):',
    `    ${statusCmd}    → expect: ${p.expect}`,
  );
  if (t.chainId === AEVUM) lines.push(`    or the verification page: https://www.agentfi.cc/verify/index.html?vault=${on.vault}&invoice=<an invoice id>   (its mandate block shows the agent and "paused")`);
  for (const n of p.notes) lines.push(`  note: ${n}`);
  return lines;
}

