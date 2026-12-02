// Types for request.js (the signed payment request a receipt v2 carries, and its check against the chain).
import type { Eip712, ExpectedInvoice, Receipt, ReceiptRequest } from './receipt.js';
import type { PageVerdict } from './verify.js';

export const REQUEST_FORMAT: 'agentfi.payment-request';
export const REQUEST_DOMAIN_NAME: string;
export const REQUEST_DOMAIN_VERSION: string;
export const PAYMENT_REQUEST_TYPES: { PaymentRequest: { name: string; type: string }[] };
export function signatureProblem(sig: unknown): string | undefined;
export function requestProblems(q: unknown): string[];
export function receiptRequest(accepted: { digest: string; signature: string; signed: { domain: ReceiptRequest['domain']; message: ReceiptRequest['message'] } }): ReceiptRequest;
export function invoiceContentHash(id: string, vendorId: string, payTo: string, units: string): Promise<string>;
export function checkSignedRequest(o: { receipt: Receipt; verdict: PageVerdict; expected: ExpectedInvoice; eip712: Eip712 }):
  Promise<{ ok: true; signer: string; digest: string } | { ok: false; state: 'request_invalid' | 'request_mismatch'; field: string; reason: string }>;
