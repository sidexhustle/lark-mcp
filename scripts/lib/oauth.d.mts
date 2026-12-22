export function base64url(bytes: Uint8Array): string;
export function randomSecret(bytes?: number): string;
export function randomVerifier(): string;
export function pkceChallenge(verifier: string): string;
export function parseConsentRequest(html: string): string;
export function parseArgs(argv: string[]): Record<string, string | boolean | string[]>;
export function redactToken(token: string): string;
