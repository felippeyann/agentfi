// The logs bloom of a transaction receipt, read without dependencies (the page and the CLI have no keccak library).
//
// A receipt's `logsBloom` is a 2048-bit filter over the address and every topic of every log of that transaction (the
// Ethereum yellow paper, M3:2048: three 11-bit positions taken from keccak256 of the item). An HONEST bloom has no false
// negatives: an item that is in the logs is always in the bloom. It has false positives: an item that is not in the logs
// can look present. So the bloom only ever says "may be present" or "certainly absent", and only about what the SAME
// answer says: an RPC that forges or truncates the logs can forge the bloom with them. It is used as a consistency check
// of one answer, never as evidence of a payment.

const MASK = (1n << 64n) - 1n;
const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
// Rotation offsets, lane index x + 5y.
const ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
const rotl = (v, n) => (n === 0 ? v : ((v << BigInt(n)) | (v >> BigInt(64 - n))) & MASK);

function keccakF(s) {
  const c = new Array(5), b = new Array(25);
  for (let round = 0; round < 24; round++) {
    for (let x = 0; x < 5; x++) c[x] = s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20];
    for (let x = 0; x < 5; x++) {
      const d = c[(x + 4) % 5] ^ rotl(c[(x + 1) % 5], 1);
      for (let y = 0; y < 25; y += 5) s[x + y] ^= d;
    }
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(s[x + 5 * y], ROT[x + 5 * y]);
    for (let y = 0; y < 25; y += 5) for (let x = 0; x < 5; x++) s[x + y] = b[x + y] ^ (~b[((x + 1) % 5) + y] & MASK & b[((x + 2) % 5) + y]);
    s[0] ^= RC[round];
  }
}

/** keccak256 (the Ethereum one, padding 0x01) of bytes; returns 32 bytes. */
export function keccak256Bytes(input) {
  const rate = 136;
  const padded = new Uint8Array(Math.floor(input.length / rate) * rate + rate);
  padded.set(input);
  padded[input.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  const s = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) {
      let lane = 0n;
      for (let k = 7; k >= 0; k--) lane = (lane << 8n) | BigInt(padded[off + i * 8 + k]);
      s[i] ^= lane;
    }
    keccakF(s);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 4; i++) for (let k = 0; k < 8; k++) out[i * 8 + k] = Number((s[i] >> BigInt(8 * k)) & 0xffn);
  return out;
}

const hexBytes = (h) => {
  const body = String(h).replace(/^0x/, '');
  return Uint8Array.from(body.match(/../g) ?? [], (b) => parseInt(b, 16));
};

/** A logs bloom as the RPC gives it: 0x + 512 hex digits (256 bytes). */
export const isBloom = (b) => typeof b === 'string' && /^0x[0-9a-fA-F]{512}$/.test(b);

/**
 * May `item` (an address, 20 bytes, or a topic, 32 bytes, as 0x-hex) be among the logs this bloom was built from?
 * false is certain for an honest bloom; true may be a false positive.
 */
export function bloomMayContain(bloom, item) {
  const b = hexBytes(bloom), h = keccak256Bytes(hexBytes(item));
  for (const i of [0, 2, 4]) {
    const bit = ((h[i] << 8) | h[i + 1]) & 2047;
    if (!((b[255 - (bit >> 3)] >> (bit & 7)) & 1)) return false;
  }
  return true;
}

/** true when every item may be in the bloom. */
export const bloomMayContainAll = (bloom, items) => items.every((x) => bloomMayContain(bloom, x));

/**
 * Do these logs agree with this bloom? Every log's address and topics must be in it (an honest bloom has no false
 * negatives). A log missing from the bloom means the logs and the bloom are not one answer.
 */
export function logsFitBloom(bloom, logs) {
  return logs.every((l) => bloomMayContain(bloom, l.address) && l.topics.every((t) => bloomMayContain(bloom, t)));
}
