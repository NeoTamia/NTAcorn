// TOTP (RFC 6238, the RFC 4226 HOTP over 30 s steps) with WebCrypto, the code an authenticator app
// shows for the secret the account page displays (spec M4 4.6, criterion 2). No dependency.

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base32, case and padding ignored. */
export function base32Decode(text: string): Uint8Array<ArrayBuffer> {
  const clean = text.toUpperCase().replaceAll(/[\s=-]/g, "");
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const character of clean) {
    const value = BASE32.indexOf(character);
    if (value < 0) throw new Error("the TOTP secret is not base32");
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return new Uint8Array(bytes);
}

export interface TotpOptions {
  /** Default now. */
  at?: number | undefined;
  /** Default 30 s. */
  period?: number | undefined;
  /** Default 6. */
  digits?: number | undefined;
}

/** The code of `secret` (base32) at a time, with HMAC-SHA-1 as every authenticator app does. */
export async function totp(secret: string, options: TotpOptions = {}): Promise<string> {
  const period = options.period ?? 30;
  const digits = options.digits ?? 6;
  const counter = Math.floor((options.at ?? Date.now()) / 1000 / period);
  const message = new ArrayBuffer(8);
  const view = new DataView(message);
  view.setUint32(0, Math.floor(counter / 2 ** 32));
  view.setUint32(4, counter >>> 0);
  const key = await crypto.subtle.importKey("raw", base32Decode(secret), { name: "HMAC", hash: "SHA-1" }, false, [
    "sign",
  ]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, message));
  const offset = (mac.at(-1) ?? 0) & 0x0f;
  const binary =
    (((mac[offset] ?? 0) & 0x7f) << 24) |
    ((mac[offset + 1] ?? 0) << 16) |
    ((mac[offset + 2] ?? 0) << 8) |
    (mac[offset + 3] ?? 0);
  return String(binary % 10 ** digits).padStart(digits, "0");
}

/** Milliseconds until the next 30 s step: a code just used may be refused as a replay. */
export const msUntilNextStep = (period = 30, at = Date.now()): number => period * 1000 - (at % (period * 1000));
