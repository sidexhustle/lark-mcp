import { createHash, randomBytes, randomInt } from "node:crypto";

export function base64url(bytes) {
  return Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function randomSecret(bytes = 32) {
  return base64url(randomBytes(bytes));
}

export function randomVerifier() {
  return base64url(randomBytes(32));
}

export function pkceChallenge(verifier) {
  return base64url(createHash("sha256").update(verifier).digest());
}

export function parseConsentRequest(html) {
  const input = html.match(/<input\b[^>]*\bname=["']request["'][^>]*>/i);
  if (!input) throw new Error("Consent page does not contain a hidden request input");
  const value = input[0].match(/\bvalue=["']([^"']*)["']/i);
  if (!value) throw new Error("Consent request input does not contain a value");
  return value[1].replace(/&amp;/g, "&").replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

export function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i];
    if (!item.startsWith("--")) {
      args._.push(item);
      continue;
    }
    const equals = item.indexOf("=");
    if (equals >= 0) {
      args[item.slice(2, equals)] = item.slice(equals + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
      args[item.slice(2)] = argv[++i];
    } else {
      args[item.slice(2)] = true;
    }
  }
  return args;
}

export function redactToken(token) {
  if (typeof token !== "string" || token.length < 12) return "[redacted]";
  return `${token.slice(0, 9)}...`;
}
