const encoder = new TextEncoder();

function sha256(input: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", encoder.encode(input));
}

function toHex(bytes: ArrayBuffer): string {
  let out = "";
  for (const b of new Uint8Array(bytes)) out += b.toString(16).padStart(2, "0");
  return out;
}

export function toBase64url(bytes: ArrayBuffer | Uint8Array): string {
  let bin = "";
  for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The bytes of standard or URL-safe base64, with or without padding and line breaks. */
export function fromBase64(text: string): Uint8Array {
  const base64 = text.replace(/\s/g, "").replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")), (ch) =>
    ch.charCodeAt(0),
  );
}

export async function sha256Hex(input: string): Promise<string> {
  return toHex(await sha256(input));
}

export async function sha256Base64url(input: string): Promise<string> {
  return toBase64url(await sha256(input));
}

function hmacKey(key: Uint8Array, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, [usage]);
}

export async function hmacSha256Hex(key: Uint8Array, message: string): Promise<string> {
  return toHex(
    await crypto.subtle.sign("HMAC", await hmacKey(key, "sign"), encoder.encode(message)),
  );
}

/** Whether `signature`, in hex, is the HMAC-SHA256 of `message` under `secret`. Compared in constant time. */
export async function verifyHmacSha256Hex(
  secret: string,
  message: Uint8Array,
  signature: string,
): Promise<boolean> {
  if (!/^(?:[0-9a-f]{2})+$/i.test(signature)) return false;
  const expected = Uint8Array.from(signature.match(/../g) ?? [], (pair) =>
    Number.parseInt(pair, 16),
  );
  return crypto.subtle.verify(
    "HMAC",
    await hmacKey(encoder.encode(secret), "verify"),
    expected,
    message,
  );
}

/** A URL-safe random string carrying `bytes` bytes of entropy. */
export function randomToken(bytes = 32): string {
  return toBase64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
