/**
 * The vendor's signed payment request, checked without a chain (src/request.ts checkRequest, verify/request.js):
 * one canonical signature form on both sides, and the order of the checks (every signed field before the expiry, so
 * `request:expired` only ever means "a genuine request for THIS invoice").
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getAddress, hashTypedData, recoverTypedDataAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Invoice } from '../src/invoice.js';
import type { Mandate } from '../src/mandate.js';
import { checkRequest, PAYMENT_REQUEST_TYPES, requestDigest, requestDomain, requestMessage, signatureProblem, signRequest } from '../src/request.js';
import { checkSignedRequest, requestProblems, signatureProblem as pageSignatureProblem } from '../verify/request.js';

// Anvil's public development keys (worthless anywhere but a local Anvil).
const VENDOR_SIGNER_KEY = '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba' as Hex;
const VENDOR_SIGNER = getAddress(privateKeyToAccount(VENDOR_SIGNER_KEY).address);
const TOKEN = getAddress('0x456569838f1d43009A91ebA4263147Afd7233483');
const PAYEE = getAddress('0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC');
const M: Mandate = {
  chainId: 44005, token: TOKEN, payer: getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8'), vault: getAddress('0x00000000000000000000000000000000000fa017'),
  vendor: { id: 'acme', name: 'Acme', address: PAYEE, signer: VENDOR_SIGNER }, maxPerInvoice: '10', maxPerDay: '50', expiresAt: null, approvedBy: 'test', approvedAt: '2026-12-01T00:00:00.000Z',
};
const inv = (id: string, amount = '8'): Invoice => ({ id, vendorId: 'acme', payTo: PAYEE, amount, currency: 'tUSD8' });
const sign = (i: Invoice, expiresIn: number) => signRequest(VENDOR_SIGNER_KEY, requestDomain(M), requestMessage(i, TOKEN, Math.floor(Date.now() / 1000) + expiresIn));

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
/** The same signature, other bytes: s → n − s with v flipped (recovers to the same signer), v as 0/1, the 64-byte EIP-2098 form. */
function variants(sig: string) {
  const r = sig.slice(2, 66), s = BigInt(`0x${sig.slice(66, 130)}`), v = parseInt(sig.slice(130, 132), 16);
  const highS = `0x${r}${(N - s).toString(16).padStart(64, '0')}${(v === 27 ? 28 : 27).toString(16)}`;
  const v01 = `0x${r}${sig.slice(66, 130)}${(v - 27).toString(16).padStart(2, '0')}`;
  const yParityS = (s | (BigInt(v - 27) << 255n)).toString(16).padStart(64, '0');
  return { highS, v01, compact: `0x${r}${yParityS}` };
}

describe('signatures: one canonical form (65 bytes, v 27/28, low s), on the agent side and in verify/request.js', () => {
  it('the agent refuses a high-s twin, v 0/1 and the 64-byte form as request:malformed before recovering anything', async () => {
    const genuine = await sign(inv('INV-1'), 3600);
    assert.equal(signatureProblem(genuine.signature), undefined, 'viem signs in the canonical form');
    assert.equal((await checkRequest(M, inv('INV-1'), genuine)).ok, true);
    const x = variants(genuine.signature);
    // The probe that the finding is real: the malleated twin still recovers to the vendor.
    assert.equal(getAddress(await recoverTypedDataAddress({ domain: { ...genuine.domain, verifyingContract: genuine.domain.verifyingContract as Hex }, types: PAYMENT_REQUEST_TYPES, primaryType: 'PaymentRequest', message: { ...genuine.message, invoiceHash: genuine.message.invoiceHash as Hex, payTo: genuine.message.payTo as Hex, token: genuine.message.token as Hex, nonce: genuine.message.nonce as Hex, amount: BigInt(genuine.message.amount), expiresAt: BigInt(genuine.message.expiresAt) }, signature: x.highS as Hex })), VENDOR_SIGNER);
    for (const [what, signature, why] of [['high s', x.highS, /lower half of the curve order/], ['v 0/1', x.v01, /v must be 27 or 28/], ['64 bytes', x.compact, /65 bytes/]] as const) {
      const v = await checkRequest(M, inv('INV-1'), { ...genuine, signature });
      assert.equal(v.ok, false, what);
      assert.equal((v as { rule: string }).rule, 'request:malformed', what);
      assert.match((v as { reason: string }).reason, why, what);
    }
  });

  it('verify/request.js: the same rule (signatureProblem equal on both sides); checkSignedRequest rejects the high-s twin as request_invalid', async () => {
    const genuine = await sign(inv('INV-1'), 3600);
    const x = variants(genuine.signature);
    for (const s of [genuine.signature, x.highS, x.v01, x.compact, '0x', `0x${'00'.repeat(65)}`]) assert.equal(pageSignatureProblem(s), signatureProblem(s), s);
    const q = { format: 'agentfi.payment-request', digest: requestDigest(genuine), signature: genuine.signature, domain: genuine.domain, message: genuine.message };
    const verdict = { chainId: M.chainId, vault: M.vault, event: { invoiceId: 'INV-1', vendor: 'acme', payTo: PAYEE, amountUnits: '8000000' }, transfer: { token: TOKEN } };
    const run = (request: typeof q) => checkSignedRequest({ receipt: { version: 2, request } as never, verdict: verdict as never, expected: { vendorSigner: VENDOR_SIGNER } as never, eip712: { hashTypedData, recoverTypedDataAddress } });
    assert.deepEqual(await run(q), { ok: true, signer: VENDOR_SIGNER, digest: q.digest });
    for (const signature of [x.highS, x.v01]) {
      const bad = await run({ ...q, signature });
      assert.equal(bad.ok, false);
      assert.equal((bad as { state: string }).state, 'request_invalid');
      assert.equal((bad as { field: string }).field, 'request.signature');
    }
    assert.match(((await run({ ...q, signature: x.highS })) as { reason: string }).reason, /lower half of the curve order/);
  });

  it('verify/request.js requestProblems: the format must be "agentfi.payment-request"', async () => {
    const genuine = await sign(inv('INV-1'), 3600);
    const q = { format: 'agentfi.payment-request', digest: requestDigest(genuine), signature: genuine.signature, domain: genuine.domain, message: genuine.message };
    assert.deepEqual(requestProblems(q), []);
    assert.deepEqual(requestProblems({ ...q, format: 'something-else' }), ['request.format']);
    const { format: _f, ...noFormat } = q;
    assert.deepEqual(requestProblems(noFormat), ['request.format']);
  });
});

describe('checkRequest: the signed fields before the expiry', () => {
  it('an expired request for INV-1 presented with INV-2 is a mismatch on invoiceId, never request:expired', async () => {
    const expired = await sign(inv('INV-1'), -60);
    const v = await checkRequest(M, inv('INV-2'), expired);
    assert.equal(v.ok, false);
    assert.equal((v as { rule: string }).rule, 'request:mismatch');
    assert.equal((v as { field?: string }).field, 'invoiceId');
  });

  it('an expired request for the same id but other content (amount) is a mismatch too', async () => {
    const v = await checkRequest(M, inv('INV-1', '9'), await sign(inv('INV-1', '8'), -60));
    assert.equal((v as { rule: string }).rule, 'request:mismatch');
    assert.equal((v as { field?: string }).field, 'amount');
  });

  it('an expired request for exactly this invoice is request:expired (the only case the resend exception may use)', async () => {
    const v = await checkRequest(M, inv('INV-1'), await sign(inv('INV-1'), -60));
    assert.equal((v as { rule: string }).rule, 'request:expired');
    assert.match((v as { reason: string }).reason, /for this invoice, but no longer valid/);
  });
});
