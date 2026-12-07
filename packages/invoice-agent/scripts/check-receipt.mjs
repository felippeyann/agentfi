// npm run receipt:check -- --receipt <file.json> --expect <expected.json> [--rpc <url>] [--request]
// Read-only: can I mark MY invoice paid with this receipt? No wallet, no key, nothing is sent.
// <expected.json> is YOUR record of the invoice (never copied from the receipt):
//   { "chainId": 44005, "vault": "0x…", "token": "0x…", "invoiceId": "…", "vendorId": "…", "payee": "0x…", "amountUnits": "1000000" }
// --request: also require the vendor's signed payment request (receipt version 2) and check it: signed by the
// "vendorSigner" address in your record, every signed field equal to the payment on chain. Without --request, a record
// that names "vendorSigner" prints a warning on stderr (the request is not checked; the exit code is unchanged).
// Exit code: 0 settle, 2 reject (divergent, not_paid, mismatch, invalid), 3 retry (pending, inconclusive),
// 4 the signed request does not hold (request_invalid, request_mismatch; only with --request),
// 1 a caller error (usage, or an input file that cannot be read or is not JSON): never a decision.
import { readFileSync } from 'node:fs';
import { hashTypedData, recoverTypedDataAddress } from 'viem';
import { checkReceipt } from '../verify/receipt.js';
import { DEFAULTS, rpcClient } from '../verify/verify.js';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const readJson = (path, what) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    console.error(`cannot read ${what} ${path}: ${e.message}`);
    process.exit(1); // caller error (an unreadable file or one that is not JSON), never a reject: 2 is reserved for a decision
  }
};

const receiptPath = arg('receipt');
const expectPath = arg('expect');
if (!receiptPath || !expectPath) {
  console.error('usage: npm run receipt:check -- --receipt <file.json> --expect <expected.json> [--rpc <url>] [--request]');
  process.exit(1); // usage error: a caller error, not a reject
}
const rpcUrl = arg('rpc') ?? DEFAULTS.rpcUrl;
const withRequest = process.argv.includes('--request');
const expected = readJson(expectPath, 'expected record');
// A record that names the vendor's signing key expects the signed request to be checked: without --request the
// receipt is checked as version 1 (the request is ignored). Warn on stderr; the exit code stays the same, so existing
// consumers that read stdout or the exit code are unaffected.
if (!withRequest && expected && typeof expected === 'object' && expected.vendorSigner) {
  console.error('WARNING: this record names a vendor signer; run with --request to check the signed request (not checked in this run).');
}
const result = await checkReceipt({
  rpc: rpcClient(rpcUrl), receipt: readJson(receiptPath, 'receipt'), expected,
  ...(withRequest ? { eip712: { hashTypedData, recoverTypedDataAddress } } : {}),
});
console.log(`${result.state.toUpperCase()} (decision: ${result.decision}) via ${rpcUrl}`);
console.log(result.answer);
if (result.uncertainty) console.log(`  uncertainty: ${result.uncertainty} (no evidence either way from this RPC; check another one)`);
if (result.field) console.log(`  field: ${result.field}`);
if (result.settlementId) console.log(`  settlement id: ${result.settlementId} (mark the invoice paid once per settlement id)`);
for (const c of result.checks) console.log(`  ${c.ok ? 'ok ' : 'BAD'} ${c.what}`);
if (result.differences) for (const d of result.differences) console.log(`  differs: ${d.field}: expected ${d.expected}, ${d.chain !== undefined ? `chain ${d.chain}` : `receipt ${d.receipt}`}`);
const requestFailed = result.state === 'request_invalid' || result.state === 'request_mismatch';
process.exitCode = result.decision === 'settle' ? 0 : result.decision === 'retry' ? 3 : requestFailed ? 4 : 2; // not process.exit(): see ap.mjs
