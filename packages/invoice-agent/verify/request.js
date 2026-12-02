// The vendor's signed payment request (EIP-712) as a receipt v2 carries it, and its check against the chain.
// No dependencies: the EIP-712 hashing and signature recovery are passed in by the caller (`eip712`: viem's
// `hashTypedData` and `recoverTypedDataAddress` in Node, see scripts/check-receipt.mjs), so this file still runs in
// the browser. The types and domain below must stay equal to src/request.ts (test/receipt-request.test.ts checks it).

export const REQUEST_FORMAT = 'agentfi.payment-request';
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
};

const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/**
 * The one signature form accepted, as in src/request.ts signatureProblem: 65 bytes r ‖ s ‖ v, v 27 or 28,
 * 1 ≤ r < n, 1 ≤ s ≤ n/2 (low s). A high-s signature (the malleated twin of a valid one), v 0/1, or the 64-byte
 * EIP-2098 form is refused. Returns what is wrong, or undefined.
 */
export function signatureProblem(sig) {
  if (typeof sig !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(sig)) return '65 bytes r‖s‖v, 0x-hex';
  const r = BigInt('0x' + sig.slice(2, 66)), s = BigInt('0x' + sig.slice(66, 130)), v = parseInt(sig.slice(130, 132), 16);
  if (v !== 27 && v !== 28) return `v must be 27 or 28, not ${v}`;
  if (r === 0n || r >= SECP256K1_N) return 'r is out of range';
  if (s === 0n || s > SECP256K1_N / 2n) return 's must be in the lower half of the curve order (a high-s signature is the malleated twin of a valid one)';
  return undefined;
}

const lower = (a) => String(a).toLowerCase();
const isAddr = (a) => typeof a === 'string' && /^0x[0-9a-fA-F]{40}$/.test(a);
const isHash = (h) => typeof h === 'string' && /^0x[0-9a-fA-F]{64}$/.test(h);

/** Shape problems of a receipt's `request` block (a list; empty when well formed). */
export function requestProblems(q) {
  const p = [];
  if (!q || typeof q !== 'object') return ['request (an object)'];
  if (q.format !== REQUEST_FORMAT) p.push('request.format');
  if (!isHash(q.digest)) p.push('request.digest');
  if (signatureProblem(q.signature)) p.push('request.signature');
  const d = q.domain ?? {}, m = q.message ?? {};
  if (d.name !== REQUEST_DOMAIN_NAME || d.version !== REQUEST_DOMAIN_VERSION) p.push('request.domain name/version');
  if (!Number.isSafeInteger(d.chainId) || d.chainId <= 0) p.push('request.domain.chainId');
  if (!isAddr(d.verifyingContract)) p.push('request.domain.verifyingContract');
  if (typeof m.invoiceId !== 'string' || typeof m.vendorId !== 'string') p.push('request.message invoiceId/vendorId');
  if (!isHash(m.invoiceHash) || !isHash(m.nonce)) p.push('request.message invoiceHash/nonce');
  if (!isAddr(m.payTo) || !isAddr(m.token)) p.push('request.message payTo/token');
  if (typeof m.amount !== 'string' || !/^(0|[1-9][0-9]{0,76})$/.test(m.amount)) p.push('request.message.amount');
  if (typeof m.expiresAt !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(m.expiresAt)) p.push('request.message.expiresAt');
  return p;
}

/** The request block a receipt v2 carries, from the agent's accepted request (`{ digest, signature, signed }`). */
export function receiptRequest(accepted) {
  const s = accepted.signed;
  return { format: REQUEST_FORMAT, digest: accepted.digest, signature: accepted.signature, domain: s.domain, message: s.message };
}

const typed = (q) => ({
  domain: q.domain,
  types: PAYMENT_REQUEST_TYPES,
  primaryType: 'PaymentRequest',
  message: { ...q.message, amount: BigInt(q.message.amount), expiresAt: BigInt(q.message.expiresAt) },
});

/** The invoice's content hash, as src/invoice.ts computes it: sha256 of [id, vendorId, payTo lower, units, "tUSD8"]. */
export async function invoiceContentHash(id, vendorId, payTo, units) {
  const bytes = new TextEncoder().encode(JSON.stringify([id, vendorId, lower(payTo), String(units), 'tUSD8']));
  const h = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  return '0x' + Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The signed request against the vendor's key in YOUR record and the payment on chain. `verdict` is verifyInvoice's
 * paid_verified verdict for your vault and invoice. Returns `{ ok: true, signer }` or
 * `{ ok: false, state: 'request_invalid' | 'request_mismatch', field, reason }`.
 * Not checked: the expiry (it bounds when the AGENT may sign; the signing time is not on chain).
 */
export async function checkSignedRequest({ receipt, verdict: v, expected, eip712 }) {
  const no = (state, field, reason) => ({ ok: false, state, field, reason });
  if (receipt.version !== 2 || !receipt.request) return no('request_invalid', 'request', 'the receipt carries no signed payment request (a version 1 receipt, or a payment made without one)');
  const q = receipt.request;
  const shape = requestProblems(q);
  if (shape.length) {
    const sig = shape.includes('request.signature') ? ` (signature: ${signatureProblem(q.signature)})` : '';
    return no('request_invalid', shape[0], `the receipt's signed request is malformed: ${shape.join(', ')}${sig}`);
  }
  let digest, signer;
  try {
    digest = eip712.hashTypedData(typed(q));
    signer = await eip712.recoverTypedDataAddress({ ...typed(q), signature: q.signature });
  } catch (e) {
    return no('request_invalid', 'signature', `the request's signature does not recover to an address (${String(e?.message ?? e).split('\n')[0].slice(0, 120)})`);
  }
  // The signer first: a field edited after signing recovers to another address (also changing the digest).
  if (lower(signer) !== lower(expected.vendorSigner)) {
    return no('request_invalid', 'signer', `the request was signed by ${signer}, not by the vendor key in your record ${expected.vendorSigner}: forged, or a field was changed after signing`);
  }
  if (lower(digest) !== lower(q.digest)) return no('request_invalid', 'digest', `the receipt's request digest ${q.digest} is not the EIP-712 digest of its fields (${digest})`);
  const m = q.message;
  const chainHash = await invoiceContentHash(v.event.invoiceId, v.event.vendor, v.event.payTo, v.event.amountUnits);
  const fields = [
    ['domain.chainId', q.domain.chainId, v.chainId, (a, b) => a === b],
    ['domain.verifyingContract', q.domain.verifyingContract, v.vault],
    ['invoiceId', m.invoiceId, v.event.invoiceId, (a, b) => a === b],
    ['vendorId', m.vendorId, v.event.vendor, (a, b) => a === b],
    ['payTo', m.payTo, v.event.payTo],
    ['amount', m.amount, v.event.amountUnits, (a, b) => String(a) === String(b)],
    ['token', m.token, v.transfer.token],
    ['invoiceHash', m.invoiceHash, chainHash],
  ];
  for (const [field, signed, chain, eq = (a, b) => lower(a) === lower(b)] of fields) {
    if (!eq(signed, chain)) return no('request_mismatch', field, `the vendor signed ${field} ${signed}, but the payment on chain has ${chain}`);
  }
  return { ok: true, signer, digest };
}
