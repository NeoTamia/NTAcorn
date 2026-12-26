// A software WebAuthn authenticator for the passkey tests: ES256 (P-256) credentials, `none`
// attestation, user presence and verification flags set, as a platform authenticator would answer
// navigator.credentials.create() and get(). Encodes the little CBOR WebAuthn needs by hand.

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const fromB64url = (text: string) => new Uint8Array(Buffer.from(text, "base64url"));

type Cbor = number | string | Uint8Array | Cbor[] | Map<Cbor, Cbor> | { [key: string]: Cbor };

function head(major: number, length: number): number[] {
  if (length < 24) return [(major << 5) | length];
  if (length < 256) return [(major << 5) | 24, length];
  if (length < 65_536) return [(major << 5) | 25, length >> 8, length & 0xff];
  return [(major << 5) | 26, (length >>> 24) & 0xff, (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff];
}

function cbor(value: Cbor): number[] {
  if (typeof value === "number") return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === "string") {
    const bytes = new TextEncoder().encode(value);
    return [...head(3, bytes.length), ...bytes];
  }
  if (value instanceof Uint8Array) return [...head(2, value.length), ...value];
  if (Array.isArray(value)) return [...head(4, value.length), ...value.flatMap(cbor)];
  const entries = value instanceof Map ? [...value.entries()] : Object.entries(value);
  return [...head(5, entries.length), ...entries.flatMap(([key, entry]) => [...cbor(key), ...cbor(entry)])];
}

const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const sha256 = async (bytes: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
const uint32 = (value: number) =>
  new Uint8Array([(value >>> 24) & 0xff, (value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff]);

/** IEEE P1363 (r || s) to the DER SEQUENCE of two INTEGERs WebAuthn expects. */
function derSignature(raw: Uint8Array): Uint8Array {
  const integer = (bytes: Uint8Array) => {
    let start = 0;
    while (start < bytes.length - 1 && bytes[start] === 0) start += 1;
    const trimmed = bytes.slice(start);
    const padded = (trimmed[0] ?? 0) & 0x80 ? concat(new Uint8Array([0]), trimmed) : trimmed;
    return concat(new Uint8Array([0x02, padded.length]), padded);
  };
  const body = concat(integer(raw.slice(0, 32)), integer(raw.slice(32)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

interface Credential {
  id: Uint8Array;
  keys: CryptoKeyPair;
  counter: number;
}

export interface SoftwareAuthenticator {
  /** Answers the options of /passkey/generate-register-options. */
  register(options: { challenge: string; rp: { id?: string } }): Promise<Record<string, unknown>>;
  /** Answers the options of /passkey/generate-authenticate-options with the registered credential. */
  authenticate(options: { challenge: string; rpId?: string }): Promise<Record<string, unknown>>;
}

export function createSoftwareAuthenticator(origin: string, rpId: string): SoftwareAuthenticator {
  let credential: Credential | undefined;
  const clientData = (type: string, challenge: string) =>
    new TextEncoder().encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  return {
    async register(options) {
      const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
        "sign",
        "verify",
      ])) as CryptoKeyPair;
      const id = crypto.getRandomValues(new Uint8Array(32));
      credential = { id, keys, counter: 0 };
      const jwk = await crypto.subtle.exportKey("jwk", keys.publicKey);
      const coseKey = new Map<Cbor, Cbor>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, fromB64url(jwk.x ?? "")],
        [-3, fromB64url(jwk.y ?? "")],
      ]);
      const rpIdHash = await sha256(new TextEncoder().encode(options.rp.id ?? rpId));
      const authData = concat(
        rpIdHash,
        // User present, user verified, attested credential data.
        new Uint8Array([0x45]),
        uint32(0),
        new Uint8Array(16),
        new Uint8Array([id.length >> 8, id.length & 0xff]),
        id,
        new Uint8Array(cbor(coseKey))
      );
      const attestationObject = new Uint8Array(cbor({ fmt: "none", attStmt: {}, authData }));
      return {
        id: b64url(id),
        rawId: b64url(id),
        type: "public-key",
        response: {
          clientDataJSON: b64url(clientData("webauthn.create", options.challenge)),
          attestationObject: b64url(attestationObject),
          transports: ["internal"],
        },
        clientExtensionResults: {},
        authenticatorAttachment: "platform",
      };
    },
    async authenticate(options) {
      if (!credential) throw new Error("No credential registered");
      credential.counter += 1;
      const rpIdHash = await sha256(new TextEncoder().encode(options.rpId ?? rpId));
      const authenticatorData = concat(rpIdHash, new Uint8Array([0x05]), uint32(credential.counter));
      const clientDataJSON = clientData("webauthn.get", options.challenge);
      const signed = concat(authenticatorData, await sha256(clientDataJSON));
      const signature = new Uint8Array(
        await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, credential.keys.privateKey, signed)
      );
      return {
        id: b64url(credential.id),
        rawId: b64url(credential.id),
        type: "public-key",
        response: {
          clientDataJSON: b64url(clientDataJSON),
          authenticatorData: b64url(authenticatorData),
          signature: b64url(derSignature(signature)),
        },
        clientExtensionResults: {},
        authenticatorAttachment: "platform",
      };
    },
  };
}

/** The current TOTP code (RFC 6238, SHA-1, 6 digits, 30 s) of an `otpauth://` URI. */
export async function totpCode(uri: string, at = Date.now()): Promise<string> {
  const url = new URL(uri);
  const secret = url.searchParams.get("secret") ?? "";
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const character of secret.replaceAll("=", "").toUpperCase())
    bits += alphabet.indexOf(character).toString(2).padStart(5, "0");
  const key = new Uint8Array((bits.match(/.{8}/g) ?? []).map(byte => Number.parseInt(byte, 2)));
  const period = Number(url.searchParams.get("period") ?? 30);
  const digits = Number(url.searchParams.get("digits") ?? 6);
  const counter = Math.floor(at / 1000 / period);
  const message = new Uint8Array(8);
  new DataView(message.buffer).setBigUint64(0, BigInt(counter));
  const hmacKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, message));
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  const value =
    ((((mac[offset] ?? 0) & 0x7f) << 24) |
      ((mac[offset + 1] ?? 0) << 16) |
      ((mac[offset + 2] ?? 0) << 8) |
      (mac[offset + 3] ?? 0)) %
    10 ** digits;
  return String(value).padStart(digits, "0");
}
