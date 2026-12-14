// Types for receipt-check-output.mjs (the --json contract of receipt:check), so the TypeScript tests can import it.
export const CHECK_FORMAT: 'agentfi.receipt-check';
export const CHECK_VERSION: 1;
export function exitCodeFor(result: { state: string; decision: string }): 0 | 2 | 3 | 4;
export function decisionJson(result: any, o: { rpc: string; requestChecked: boolean; warnings?: string[] }): any;
export function errorJson(code: 'usage' | 'unreadable_input' | 'crash', message: string): any;
