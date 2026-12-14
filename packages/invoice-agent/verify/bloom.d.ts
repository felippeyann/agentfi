// Types for bloom.js (keccak256 and the receipt's logs bloom, without dependencies).
export function keccak256Bytes(input: Uint8Array): Uint8Array;
export function isBloom(b: unknown): b is string;
export function bloomMayContain(bloom: string, item: string): boolean;
export function bloomMayContainAll(bloom: string, items: string[]): boolean;
export function logsFitBloom(bloom: string, logs: { address: string; topics: string[] }[]): boolean;
