/**
 * Signed payment requests (EIP-712): the vendor signs what it asks to be paid, the agent pays only that.
 *
 * Without them, anything that can POST an invoice to the agent (a compromised inbox, a prompt-injected upstream
 * agent) decides what the agent pays, within the mandate. With `vendor.signer` in the mandate, an invoice must come
 * with a `PaymentRequest` signed by that key, and the agent checks it BEFORE it signs any transaction:
 *
 *   domain   name "AgentFi Invoice Payment Request", version "1", chainId (the mandate's chain), verifyingContract
 *            (the vault the agent pays through, or the payer's address on the direct path): a request signed for
 *            another chain or another vault does not verify here.
 *   message  invoiceId, invoiceHash (invoice.ts), vendorId, payTo, amount (base units), token, expiresAt (unix
 *            seconds), nonce (32 random bytes chosen by the vendor: two requests never share a digest).
 *
 * Refused, with nothing signed and no ledger row (so the invoice number stays payable): no request, a malformed one,
 * another chain or vault, a signer other than the mandate's `vendor.signer` (a forged request, or a field changed
 * after signing), any signed field that differs from the invoice, or an expired request (checked last: an expired
 * request is always one signed by the vendor for exactly this invoice).
 *
 * What it does NOT stop: the vault contract does not verify the vendor's signature, so a stolen AGENT key still pays
 * the registered payee within the vault's limits without any request.
 */
import { randomBytes } from 'node:crypto';
import { getAddress, hashTypedData, isAddress, recoverTypedDataAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { invoiceHash, toBaseUnits, type Invoice } from './invoice.js';
import type { Mandate } from './mandate.js';

export const REQUEST_FORMAT = 'agentfi.payment-request';
export const REQUEST_VERSION = 1;
export const REQUEST_DOMAIN_NAME = 'AgentFi Invoice Payment Request';
export const REQUEST_DOMAIN_VERSION = '1';

export const PAYMENT_REQUEST_TYPES = {
  PaymentRequest: [
    { name: 'invoiceId', type: 'string' },
    { name: 'invoiceHash', type: 'bytes32' },
    { name: 'vendorId', type: 'string' },
    { name: 'payTo', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'token', type: 'address' },
    { name: 'expiresAt', type: 'uint64' },
    { name: 'nonce', type: 'bytes32' },
  ],
} as const;

export interface RequestDomain { name: string; version: string; chainId: number; verifyingContract: string }
/** The signed fields, as JSON (amount and expiresAt are decimal strings). */
export interface RequestMessage {
  invoiceId: string; invoiceHash: string; vendorId: string; payTo: string; amount: string; token: string; expiresAt: string; nonce: string;
}
/** What the vendor sends with the invoice (and what a receipt v2 carries). */
export interface SignedRequest { format: typeof REQUEST_FORMAT; version: number; domain: RequestDomain; message: RequestMessage; signature: string }

/** The fields compared with the invoice and the mandate, in this order; a refusal names the first that differs. */
export const SIGNED_FIELDS = ['invoiceId', 'vendorId', 'payTo', 'amount', 'token', 'invoiceHash'] as const;

export class RequestError extends Error {}

/** The domain an agent under this mandate accepts: its chain, and its vault (or, without one, its payer address). */
export function requestDomain(m: Pick<Mandate, 'chainId' | 'vault' | 'payer'>): RequestDomain {
  return { name: REQUEST_DOMAIN_NAME, version: REQUEST_DOMAIN_VERSION, chainId: m.chainId, verifyingContract: getAddress(m.vault ?? m.payer) };
}

/** The message for an invoice (vendor side). `expiresAt`: unix seconds. */
export function requestMessage(inv: Invoice, token: string, expiresAt: number, nonce: Hex = `0x${randomBytes(32).toString('hex')}`): RequestMessage {
  return {
    invoiceId: inv.id, invoiceHash: invoiceHash(inv), vendorId: inv.vendorId, payTo: getAddress(inv.payTo),
    amount: toBaseUnits(inv.amount).toString(), token: getAddress(token), expiresAt: String(expiresAt), nonce,
  };
}

const typed = (r: Pick<SignedRequest, 'domain' | 'message'>) => ({
  domain: { ...r.domain, verifyingContract: r.domain.verifyingContract as Hex },
  types: PAYMENT_REQUEST_TYPES,
  primaryType: 'PaymentRequest' as const,
  message: {
    ...r.message, invoiceHash: r.message.invoiceHash as Hex, payTo: r.message.payTo as Hex, token: r.message.token as Hex, nonce: r.message.nonce as Hex,
    amount: BigInt(r.message.amount), expiresAt: BigInt(r.message.expiresAt),
  },
});

/** EIP-712 digest of a request (what the vendor's key signs). */
export function requestDigest(r: Pick<SignedRequest, 'domain' | 'message'>): Hex {
  return hashTypedData(typed(r));
}

/** Vendor side: signs the request with the vendor's key. */
export async function signRequest(vendorKey: Hex, domain: RequestDomain, message: RequestMessage): Promise<SignedRequest> {
  const signature = await privateKeyToAccount(vendorKey).signTypedData(typed({ domain, message }));
  return { format: REQUEST_FORMAT, version: REQUEST_VERSION, domain, message, signature };
}

/** Who signed it (the address the signature recovers to). Throws RequestError on a signature that recovers to nobody. */
export async function requestSigner(r: Pick<SignedRequest, 'domain' | 'message' | 'signature'>): Promise<string> {
  const problem = signatureProblem(r.signature);
  if (problem) throw new RequestError(`the signature is not in the canonical form: ${problem}`);
  try {
    return getAddress(await recoverTypedDataAddress({ ...typed(r), signature: r.signature as Hex }));
  } catch (e) {
    throw new RequestError(`the signature does not recover to an address (${e instanceof Error ? e.message.split('\n')[0] : String(e)})`);
  }
}

/** secp256k1's group order n (and n/2, the bound for a canonical s). */
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HALF_N = SECP256K1_N / 2n;

/**
 * The one signature form accepted (here and in verify/request.js): 65 bytes r ‖ s ‖ v, 0x-hex, with v 27 or 28 and
 * 1 ≤ s ≤ n/2 (low s, as EIP-2 and OpenZeppelin's ECDSA require), 1 ≤ r < n. A high-s signature is the "malleated"
 * twin of a valid one (same signer, other bytes); v 0/1 and the 64-byte EIP-2098 form are other spellings of the same
 * signature. Accepting only this form keeps one signature, one byte string per request. viem, ethers and
 * `cast wallet sign` produce it. Returns what is wrong, or undefined.
 */
export function signatureProblem(sig: unknown): string | undefined {
  if (typeof sig !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(sig)) return '65 bytes r‖s‖v, 0x-hex';
  const r = BigInt(`0x${sig.slice(2, 66)}`), s = BigInt(`0x${sig.slice(66, 130)}`), v = parseInt(sig.slice(130, 132), 16);
  if (v !== 27 && v !== 28) return `v must be 27 or 28, not ${v}`;
  if (r === 0n || r >= SECP256K1_N) return 'r is out of range';
  if (s === 0n || s > HALF_N) return 's must be in the lower half of the curve order (a high-s signature is the malleated twin of a valid one)';
  return undefined;
}

const HASH32 = /^0x[0-9a-fA-F]{64}$/;
/** Shape check of a request as received (JSON). Throws RequestError naming the bad field. */
export function parseRequest(raw: unknown): SignedRequest {
  const o = (raw ?? {}) as Record<string, any>;
  const bad = (what: string): never => {
    throw new RequestError(what);
  };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) bad('the request is not a JSON object');
  if (o['format'] !== REQUEST_FORMAT) bad(`format is not "${REQUEST_FORMAT}"`);
  if (o['version'] !== REQUEST_VERSION) bad(`version ${JSON.stringify(o['version'])} is not ${REQUEST_VERSION}`);
  const d = o['domain'] ?? {}, msg = o['message'] ?? {};
  if (typeof d.name !== 'string' || typeof d.version !== 'string') bad('domain.name / domain.version');
  if (!Number.isSafeInteger(d.chainId) || d.chainId <= 0) bad('domain.chainId');
  if (typeof d.verifyingContract !== 'string' || !isAddress(d.verifyingContract, { strict: false })) bad('domain.verifyingContract');
  for (const k of ['invoiceId', 'vendorId'] as const) if (typeof msg[k] !== 'string' || msg[k] === '') bad(`message.${k}`);
  for (const k of ['invoiceHash', 'nonce'] as const) if (typeof msg[k] !== 'string' || !HASH32.test(msg[k])) bad(`message.${k} (32 bytes, 0x-hex)`);
  for (const k of ['payTo', 'token'] as const) if (typeof msg[k] !== 'string' || !isAddress(msg[k], { strict: false })) bad(`message.${k} (an address)`);
  if (typeof msg.amount !== 'string' || !/^(0|[1-9][0-9]{0,76})$/.test(msg.amount)) bad('message.amount (base units, a decimal string)');
  if (typeof msg.expiresAt !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(msg.expiresAt) || BigInt(msg.expiresAt) >= 2n ** 64n) bad('message.expiresAt (unix seconds, a decimal string)');
  const sigProblem = signatureProblem(o['signature']);
  if (sigProblem) bad(`signature (${sigProblem})`);
  return {
    format: REQUEST_FORMAT, version: REQUEST_VERSION,
    domain: { name: d.name, version: d.version, chainId: d.chainId, verifyingContract: getAddress(d.verifyingContract) },
    message: {
      invoiceId: msg.invoiceId, invoiceHash: msg.invoiceHash.toLowerCase(), vendorId: msg.vendorId, payTo: getAddress(msg.payTo),
      amount: msg.amount, token: getAddress(msg.token), expiresAt: msg.expiresAt, nonce: msg.nonce.toLowerCase(),
    },
    signature: o['signature'],
  };
}

export type RequestVerdict =
  | { ok: true; request: SignedRequest; digest: Hex; signer: string }
  | { ok: false; rule: string; field?: string; reason: string; whatToDo: string };

/**
 * The agent's check, before anything is signed. `raw` is what came with the invoice (undefined: nothing came).
 * Only called when the mandate names `vendor.signer`.
 */
export async function checkRequest(m: Mandate, inv: Invoice, raw: unknown, now = new Date()): Promise<RequestVerdict> {
  const v = m.vendor;
  const expectedSigner = v.signer!;
  const nothingDone = 'Nothing was signed or sent, and the invoice number stays payable.';
  const askVendor = `Ask ${v.name} to sign a payment request for this exact invoice (npm run request:sign) and resubmit the same invoice with it.`;
  const no = (rule: string, reason: string, whatToDo = askVendor, field?: string): RequestVerdict => ({ ok: false, rule, ...(field ? { field } : {}), reason: `${reason} ${nothingDone}`, whatToDo });

  if (raw === undefined || raw === null) {
    return no('request:unsigned', `The invoice came without a payment request signed by ${v.name}; the operator's mandate requires one, signed by ${expectedSigner}.`);
  }
  let r: SignedRequest;
  try {
    r = parseRequest(raw);
  } catch (e) {
    return no('request:malformed', `The payment request that came with the invoice is malformed: ${(e as Error).message}.`);
  }
  const want = requestDomain(m);
  if (r.domain.name !== want.name || r.domain.version !== want.version) {
    return no('request:malformed', `The payment request was signed for "${r.domain.name}" version ${r.domain.version}, not "${want.name}" version ${want.version}.`, askVendor, 'domain');
  }
  if (r.domain.chainId !== want.chainId) {
    return no('request:wrongChain', `The payment request was signed for chain ${r.domain.chainId}; this agent pays on chain ${want.chainId}. A request signed for another chain is never paid here.`, askVendor, 'domain.chainId');
  }
  if (r.domain.verifyingContract !== want.verifyingContract) {
    const what = m.vault ? `through the vault ${want.verifyingContract}` : `from the payer ${want.verifyingContract}`;
    return no('request:wrongVault', `The payment request was signed for ${r.domain.verifyingContract}; this agent pays ${what}. A request signed for another vault or payer is never paid here.`, askVendor, 'domain.verifyingContract');
  }
  let signer: string;
  try {
    signer = await requestSigner(r);
  } catch (e) {
    return no('request:wrongSigner', `The payment request's signature is not valid: ${(e as Error).message}.`, askVendor, 'signature');
  }
  if (signer !== expectedSigner) {
    return no('request:wrongSigner', `The payment request was signed by ${signer}, not by ${v.name}'s signing key ${expectedSigner} named in the operator's mandate. Either it is forged, or a field was changed after ${v.name} signed it.`,
      `Do not pay it. Confirm the invoice with ${v.name} through a channel you already trust; only a request signed by ${expectedSigner} is paid.`, 'signature');
  }
  // Every signed field BEFORE the expiry: `request:expired` then always means "a genuine request for THIS invoice,
  // only too old" (the payer's resend exception relies on it). An expired request for another invoice is a mismatch.
  const have: Record<(typeof SIGNED_FIELDS)[number], string> = {
    invoiceId: inv.id, invoiceHash: invoiceHash(inv), vendorId: inv.vendorId, payTo: getAddress(inv.payTo), amount: toBaseUnits(inv.amount).toString(), token: m.token,
  };
  for (const f of SIGNED_FIELDS) {
    if (r.message[f].toLowerCase() !== have[f].toLowerCase()) {
      return no('request:mismatch', `The invoice's ${f} is ${have[f]}, but ${v.name} signed ${f} ${r.message[f]}. The agent pays only what the vendor signed.`,
        `Resubmit the invoice exactly as ${v.name} signed it, or ask ${v.name} to sign this one.`, f);
    }
  }
  const exp = Number(r.message.expiresAt);
  if (exp * 1000 <= now.getTime()) {
    return no('request:expired', `The payment request expired at ${new Date(exp * 1000).toISOString()} (signed by ${v.name} for this invoice, but no longer valid).`, `Ask ${v.name} for a new signed request for this invoice and resubmit the same invoice with it.`, 'expiresAt');
  }
  return { ok: true, request: r, digest: requestDigest(r), signer };
}
