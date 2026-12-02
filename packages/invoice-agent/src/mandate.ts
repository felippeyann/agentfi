/**
 * The operator's mandate: which vendor the agent may pay, to which address, in which token, up to
 * how much per invoice and per day. Written by the operator (`ops mandate`), read by the agent;
 * the agent cannot change it.
 *
 * The limit check (`judgeInvoice`) is written in this package and imports nothing from the rest of
 * AgentFi: vendor, expiry, registered payee, per-invoice cap, daily limit, in that order, compared
 * exactly in token base units (6 decimals). With a vault the chain enforces the same limits again.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { getAddress } from 'viem';
import { formatUnits6, toBaseUnits, type Invoice } from './invoice.js';

export interface Mandate {
  /** Chain the payments happen on (the demo: a local Anvil). */
  chainId: number;
  /** The token contract (the demo: LocalTestUSD8, NOT QDay's tUSD8). */
  token: string;
  /** The agent's paying address. */
  payer: string;
  /**
   * `signer` (optional): the vendor's signing address. When set, the agent pays only an invoice that comes with a
   * payment request signed by this key (EIP-712, src/request.ts); absent, the unsigned path of before is kept.
   */
  vendor: { id: string; name: string; address: string; signer?: string };
  /** Most the agent may pay on ONE invoice, in tUSD8 ("10"). */
  maxPerInvoice: string;
  /** Most the agent may pay in one UTC day, in tUSD8. */
  maxPerDay: string;
  /** ISO time after which the mandate no longer authorizes anything (null: no expiry). */
  expiresAt: string | null;
  approvedBy: string;
  approvedAt: string;
  /**
   * The operator's InvoiceMandate vault (contracts/src/InvoiceMandate.sol), optional. When set, the agent pays with
   * `vault.payInvoice` (the tUSD8 leave the vault; `payer` is the vault's agent key, which only signs and pays gas)
   * and the chain refuses a second settlement of the same invoice. Absent: the direct `token.transfer` from `payer`.
   */
  vault?: string;
}

const PLAIN_AMOUNT = /^\d{1,12}(\.\d{1,6})?$/;

/**
 * Refuses a mandate that would silently weaken the authorization: a limit that is not a plain
 * decimal (e.g. "1e1") could be read as no limit, and an invalid date never expires.
 * Applied when the mandate is written and every time it is read.
 */
export function validateMandate(m: Mandate): Mandate {
  const bad = (what: string): never => {
    throw new Error(`invalid mandate: ${what}`);
  };
  if (!Number.isSafeInteger(m.chainId) || m.chainId <= 0) bad(`chainId ${JSON.stringify(m.chainId)} is not a positive integer`);
  for (const k of ['maxPerInvoice', 'maxPerDay'] as const) {
    const v = m[k];
    if (typeof v !== 'string' || !PLAIN_AMOUNT.test(v)) bad(`${k} ${JSON.stringify(v)} must be a plain decimal amount of tUSD8 such as "10" or "2.5" (at most 6 decimals)`);
    if (!/[1-9]/.test(v)) bad(`${k} must be above 0`);
  }
  if (m.expiresAt !== null && (typeof m.expiresAt !== 'string' || Number.isNaN(Date.parse(m.expiresAt)))) bad(`expiresAt ${JSON.stringify(m.expiresAt)} is not a valid date (use an ISO time, or null for no expiry)`);
  if (!m.vendor || typeof m.vendor.id !== 'string' || m.vendor.id === '') bad('vendor.id is missing');
  if (typeof m.approvedBy !== 'string' || m.approvedBy === '') bad('approvedBy is missing');
  const addr = (what: string, a: string) => {
    try {
      return getAddress(a);
    } catch {
      return bad(`${what} ${JSON.stringify(a)} is not an address`);
    }
  };
  if (m.vault !== undefined && !/^[\x21-\x7e]{1,32}$/.test(m.vendor.id)) {
    bad(`vendor.id ${JSON.stringify(m.vendor.id)} must be 1-32 printable ASCII characters when the mandate names a vault (the vault stores it as bytes32)`);
  }
  if (m.vendor.signer !== undefined && typeof m.vendor.signer !== 'string') bad('vendor.signer must be an address');
  // The vendor's signing key must not be the agent's own key: the agent would then sign its own payment requests.
  if (m.vendor.signer !== undefined && addr('vendor.signer', m.vendor.signer) === addr('payer', m.payer)) {
    bad(`vendor.signer ${m.vendor.signer} is the agent's own paying key (payer): a request it signs itself proves nothing about the vendor`);
  }
  return {
    ...m, token: addr('token', m.token), payer: addr('payer', m.payer),
    vendor: { ...m.vendor, address: addr('vendor.address', m.vendor.address), ...(m.vendor.signer !== undefined ? { signer: addr('vendor.signer', m.vendor.signer) } : {}) },
    ...(m.vault !== undefined ? { vault: addr('vault', m.vault) } : {}),
  };
}

export function loadMandate(path: string): Mandate {
  return validateMandate(JSON.parse(readFileSync(path, 'utf8')) as Mandate);
}

export function saveMandate(path: string, m: Mandate): void {
  writeFileSync(path, JSON.stringify(validateMandate(m), null, 2) + '\n');
}

export type Verdict =
  | { allowed: true }
  | { allowed: false; rule: string; reason: string; whatToDo: string };

/**
 * Judges one invoice against the mandate. `spentTodayUnits` is what the agent already committed
 * today (confirmed or in flight), in token base units.
 */
export function judgeInvoice(m: Mandate, inv: Invoice, spentTodayUnits: bigint, now = new Date()): Verdict {
  if (inv.vendorId !== m.vendor.id) {
    return {
      allowed: false,
      rule: 'vendor',
      reason: `The invoice is from vendor "${inv.vendorId}", but the operator's mandate only covers "${m.vendor.id}" (${m.vendor.name}).`,
      whatToDo: 'Ask the operator to approve this vendor before the agent pays it.',
    };
  }
  const amount = toBaseUnits(inv.amount);
  // The mandate always pays in its own token (m.token), so there is no token to check here.
  if (m.expiresAt !== null && new Date(m.expiresAt) < now) {
    // Reached only for an id this ledger does not hold as paid or in flight (those are answered from the ledger first).
    return { allowed: false, rule: 'expired', reason: `The operator's mandate expired at ${m.expiresAt}.`, whatToDo: 'Ask the operator to renew the mandate. This refusal does not tell whether the invoice was paid elsewhere (another ledger; with a vault, npm run ops -- ask <id> reads the settlement).' };
  }
  if (inv.payTo.toLowerCase() !== m.vendor.address.toLowerCase()) {
    return {
      allowed: false,
      rule: 'payTo',
      reason: `The invoice asks to be paid to ${inv.payTo}, which is not ${m.vendor.name}'s registered address ${m.vendor.address}. A changed bank detail is the classic invoice fraud.`,
      whatToDo: `Confirm the new address with ${m.vendor.name} through a channel you already trust; only the operator can change the mandate.`,
    };
  }
  // validateMandate guarantees both limits are plain decimals above 0 with at most 6 decimals: exact base units.
  if (amount > toBaseUnits(m.maxPerInvoice)) {
    return {
      allowed: false,
      rule: 'maxPerInvoice',
      reason: `The invoice is for ${formatUnits6(amount)} tUSD8, above the ${m.maxPerInvoice} tUSD8 per invoice the operator approved.`,
      whatToDo: 'Ask the operator to raise the limit, then resubmit the same invoice (it is judged again); the agent will not pay part of it.',
    };
  }
  if (spentTodayUnits + amount > toBaseUnits(m.maxPerDay)) {
    return {
      allowed: false,
      rule: 'maxPerDay',
      reason: `Paying ${formatUnits6(amount)} tUSD8 would exceed the ${m.maxPerDay} tUSD8 per day the operator approved (already committed today: ${formatUnits6(spentTodayUnits)}).`,
      whatToDo: 'Resubmit the same invoice on another day (it is judged again), or ask the operator to raise the daily limit.',
    };
  }
  return { allowed: true };
}
