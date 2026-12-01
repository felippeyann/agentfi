// npm run receipt:fetch -- --vault <0x…> --invoice <id> [--vendor <id>] [--rpc <url>] [--chain <id>] [--out <file.json>]
//                          [--request <agent-answer.json>]
// The same receipt the verification page's "Download receipt (JSON)" button gives, built from a read-only check of the
// chain (verify.js). Refuses unless the invoice is paid_verified. No wallet, no key, nothing is sent.
// --request: a receipt version 2 that also carries the vendor's signed payment request, taken from the agent's answer
// (its JSON with `receipt.request`, or that `request` object alone). Carried as given: receipt:check --request checks it.
// Defaults: the public Aevum Testnet RPC and chain 44005.
import { readFileSync, writeFileSync } from 'node:fs';
import { buildReceipt } from '../verify/receipt.js';
import { DEFAULTS, rpcClient, verifyInvoice } from '../verify/verify.js';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

const vault = arg('vault');
const invoiceId = arg('invoice');
if (!vault || !invoiceId) {
  console.error('usage: npm run receipt:fetch -- --vault <0x…> --invoice <id> [--vendor <id>] [--rpc <url>] [--chain <id>] [--out <file.json>] [--request <agent-answer.json>]');
  process.exit(2);
}
let request;
if (arg('request')) {
  const raw = JSON.parse(readFileSync(arg('request'), 'utf8'));
  request = raw?.receipt?.request ?? raw;
  if (!request?.digest || !request?.signature || !request?.signed) {
    console.error(`${arg('request')} holds no accepted request ({ digest, signature, signed }, as in the agent's receipt.request)`);
    process.exit(2);
  }
}
const rpcUrl = arg('rpc') ?? DEFAULTS.rpcUrl;
const chainId = Number(arg('chain') ?? DEFAULTS.chainId);
const vendorId = arg('vendor');
const v = await verifyInvoice({ rpc: rpcClient(rpcUrl), vault, invoiceId, chainId, explorerUrl: chainId === DEFAULTS.chainId ? DEFAULTS.explorerUrl : undefined, ...(vendorId ? { vendorId } : {}) });
if (v.state !== 'paid_verified') {
  console.error(`${v.state}: ${v.answer}`);
  process.exitCode = v.state === 'cannot_verify_now' || v.state === 'pending' ? 3 : 2; // not process.exit(): see ap.mjs
} else {
  const json = `${JSON.stringify(buildReceipt(v, { rpcUrl, ...(request ? { request } : {}) }), null, 2)}\n`;
  const out = arg('out');
  if (out) {
    writeFileSync(out, json);
    console.error(`receipt for ${invoiceId} written to ${out}`);
  } else {
    process.stdout.write(json);
  }
}
