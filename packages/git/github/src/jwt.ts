import { AcornError } from "@neotamia/ntacorn-contracts";

// App JWT (https://docs.github.com/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app):
// RS256 through WebCrypto (M3-B). GitHub hands out PKCS#1 keys, which WebCrypto cannot import, so
// they are wrapped into PKCS#8 here rather than pulling a dependency.

/** `iat` is moved back this far: GitHub refuses a JWT issued "in the future" by a fast clock. */
export const APP_JWT_BACKDATE_SECONDS = 60;
/** GitHub refuses a JWT valid more than 10 minutes; `exp - iat` stays at exactly that. */
export const APP_JWT_LIFETIME_SECONDS = 600;

const encoder = new TextEncoder();
const base64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");
const keyError = () =>
  new AcornError("GIT_APP_NOT_CONFIGURED", "The GitHub App private key is not a readable RSA PEM key");

/** DER length octets. */
function derLength(length: number): number[] {
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return [0x80 | bytes.length, ...bytes];
}

function der(tag: number, content: Uint8Array): Uint8Array<ArrayBuffer> {
  return Uint8Array.from([tag, ...derLength(content.length), ...content]);
}

/** PrivateKeyInfo { version 0, AlgorithmIdentifier rsaEncryption NULL, OCTET STRING pkcs1 }. */
function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array<ArrayBuffer> {
  const version = Uint8Array.from([0x02, 0x01, 0x00]);
  // 1.2.840.113549.1.1.1 (rsaEncryption) and its NULL parameters.
  const algorithm = Uint8Array.from([
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  ]);
  const key = der(0x04, pkcs1);
  return der(0x30, Uint8Array.from([...version, ...algorithm, ...key]));
}

function pemBody(pem: string, label: string): Uint8Array<ArrayBuffer> | null {
  const match = new RegExp(`-----BEGIN ${label}-----([A-Za-z0-9+/=\\s]+)-----END ${label}-----`).exec(pem);
  if (!match?.[1]) return null;
  return Uint8Array.from(Buffer.from(match[1].replace(/\s+/g, ""), "base64"));
}

/** Imports a PKCS#1 (`RSA PRIVATE KEY`) or PKCS#8 (`PRIVATE KEY`) PEM as an RS256 signing key. */
export async function importAppPrivateKey(privateKeyPem: string): Promise<CryptoKey> {
  const pkcs1 = pemBody(privateKeyPem, "RSA PRIVATE KEY");
  const pkcs8 = pkcs1 ? pkcs1ToPkcs8(pkcs1) : pemBody(privateKeyPem, "PRIVATE KEY");
  if (!pkcs8) throw keyError();
  try {
    return await crypto.subtle.importKey("pkcs8", pkcs8, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
      "sign",
    ]);
  } catch {
    // WebCrypto's message could describe the key material: never forward it.
    throw keyError();
  }
}

export interface AppJwt {
  token: string;
  /** `exp`, for callers that cache the JWT. */
  expiresAt: Date;
}

/** Signs the App JWT with an imported key. */
export async function signAppJwt(key: CryptoKey, appId: number, now: Date): Promise<AppJwt> {
  const iat = Math.floor(now.getTime() / 1000) - APP_JWT_BACKDATE_SECONDS;
  const exp = iat + APP_JWT_LIFETIME_SECONDS;
  const header = base64url(encoder.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = base64url(encoder.encode(JSON.stringify({ iat, exp, iss: String(appId) })));
  const input = `${header}.${claims}`;
  const signature = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(input)));
  return { token: `${input}.${base64url(signature)}`, expiresAt: new Date(exp * 1000) };
}

/**
 * App JWT (RS256, WebCrypto): `iat` 60 s in the past against clock skew, `exp` 9 minutes ahead (10
 * minutes after `iat`, GitHub's maximum), `iss` the App id. Accepts the PKCS#1 PEM GitHub hands out
 * and PKCS#8. A key that cannot be read throws GIT_APP_NOT_CONFIGURED, without the key in the message.
 */
export async function createAppJwt(input: { appId: number; privateKeyPem: string; now?: Date }): Promise<string> {
  const key = await importAppPrivateKey(input.privateKeyPem);
  return (await signAppJwt(key, input.appId, input.now ?? new Date())).token;
}
