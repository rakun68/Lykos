/** What every OAuth login shares: PKCE, the state value, the callback page, and the masking of tokens in messages. */
import { createHash, randomBytes } from "node:crypto";

/** Masks anything shaped like a token before it is printed: a JWT, or an unbroken run of 32+ token characters. */
export function redactTokens(text: string): string {
  return text
    .replace(/[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, "[redacted]")
    .replace(/[A-Za-z0-9_\-+/=]{32,}/g, "[redacted]");
}

/** 96 random bytes as a base64url verifier, its SHA-256 as the challenge. */
export function generatePkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(96).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** 16 random bytes as hex. */
export function generateState(): string {
  return randomBytes(16).toString("hex");
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** The page the browser shows once the callback arrived. */
export function callbackPage(ok: boolean, message: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Lykos sign-in</title></head><body><p>${escapeHtml(
    ok ? "Signed in. You can close this tab and return to Lykos." : message,
  )}</p></body></html>`;
}
