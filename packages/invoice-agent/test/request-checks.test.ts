/**
 * The vendor's signed payment request, checked without a chain (src/request.ts checkRequest): the order of the checks
 * (every signed field before the expiry, so `request:expired` only ever means "a genuine request for THIS invoice").
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { getAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import type { Invoice } from '../src/invoice.js';
import type { Mandate } from '../src/mandate.js';
import { checkRequest, requestDomain, requestMessage, signRequest } from '../src/request.js';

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
