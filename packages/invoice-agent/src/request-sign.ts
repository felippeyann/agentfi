/**
 * The vendor's side: sign a payment request for one invoice (EIP-712, src/request.ts).
 *
 *   VENDOR_SIGNER_KEY=0x… npm run request:sign -- --invoice <invoice.json>
 *       (--mandate <mandate.json> | --chain-id N --verifying-contract 0x… --token 0x…)
 *       [--expires-in <seconds, default 3600>] [--nonce 0x…32 bytes] [--out <file.json>]
 *
 * Writes the body to POST to the agent: the invoice plus `request` (stdout, or --out). The domain comes from the
 * payer's published context: its chain, and the vault it pays through (or its payer address without a vault),
 * read from the mandate file or given as flags. The key is read from the environment, never from an argument, and is
 * never printed; only the signer's ADDRESS is (stderr). Anvil's public development keys are refused off chain 31337.
 * Signs locally: no network, nothing is sent.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { getAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { isPublicAnvilKey } from './config.js';
import { LOCAL_ANVIL_CHAIN_ID } from './finality.js';
import { parseInvoice } from './invoice.js';
import { loadMandate } from './mandate.js';
import { requestDigest, requestDomain, requestMessage, signRequest } from './request.js';

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const fail = (msg: string): never => {
  console.error(`request:sign: ${msg}`);
  process.exit(2);
};

const usage = 'usage: VENDOR_SIGNER_KEY=0x… npm run request:sign -- --invoice <invoice.json> (--mandate <mandate.json> | --chain-id N --verifying-contract 0x… --token 0x…) [--expires-in 3600] [--nonce 0x…] [--out <file.json>]';
const invoicePath = flag('invoice') ?? fail(usage);
const key = process.env['VENDOR_SIGNER_KEY']?.trim();
if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) fail('VENDOR_SIGNER_KEY is not set to a 32-byte 0x-hex key (the vendor\'s signing key; read from the environment only)');

let ctx: { chainId: number; verifyingContract: string; token: string };
const mandatePath = flag('mandate');
if (mandatePath) {
  const m = loadMandate(mandatePath);
  ctx = { chainId: m.chainId, verifyingContract: m.vault ?? m.payer, token: m.token };
} else {
  const chainId = Number(flag('chain-id'));
  const vc = flag('verifying-contract'), token = flag('token');
  if (!Number.isSafeInteger(chainId) || chainId <= 0 || !vc || !token) fail(usage);
  ctx = { chainId, verifyingContract: getAddress(vc!), token: getAddress(token!) };
}
if (ctx.chainId !== LOCAL_ANVIL_CHAIN_ID && isPublicAnvilKey(key as Hex)) {
  fail(`VENDOR_SIGNER_KEY is one of Anvil's public development keys: accepted only for a local Anvil chain (${LOCAL_ANVIL_CHAIN_ID}), not chain ${ctx.chainId}`);
}
const expiresIn = Number(flag('expires-in') ?? 3600);
if (!Number.isSafeInteger(expiresIn)) fail('--expires-in must be a whole number of seconds');
const nonce = flag('nonce');
if (nonce !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(nonce)) fail('--nonce must be 32 bytes of 0x-hex');

const invoice = parseInvoice(JSON.parse(readFileSync(invoicePath, 'utf8')));
const domain = requestDomain({ chainId: ctx.chainId, payer: ctx.verifyingContract });
const message = requestMessage(invoice, ctx.token, Math.floor(Date.now() / 1000) + expiresIn, nonce as Hex | undefined);
const request = await signRequest(key as Hex, domain, message);
const body = `${JSON.stringify({ ...invoice, request }, null, 2)}\n`;
const out = flag('out');
if (out) writeFileSync(out, body);
else process.stdout.write(body);
console.error(`signed ${invoice.id} for chain ${domain.chainId}, ${domain.verifyingContract}: signer ${getAddress(privateKeyToAccount(key as Hex).address)}, digest ${requestDigest(request)}, expires ${new Date(Number(message.expiresAt) * 1000).toISOString()}${out ? ` → ${out}` : ''}`);
