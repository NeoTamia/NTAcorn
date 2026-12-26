import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { AcornError } from "@neotamia/ntacorn-contracts";

// Secret variable values at rest (owner decision Q8): AES-256-GCM with the instance key, a random
// 96-bit nonce per value, and the variable scope and key as associated data, so a ciphertext copied
// to another variable no longer decrypts.

const PREFIX = "enc:v1:";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export interface SecretCipher {
  encrypt(plaintext: string, context: string): string;
  decrypt(stored: string, context: string): string;
  /**
   * M5-B: `hmac:` and 16 hex characters of an HMAC-SHA256 of the value, under a key derived from the
   * instance key, for the version of a secret its provider does not version. Equal values give equal
   * fingerprints within a context; the value cannot be recovered from it.
   */
  fingerprint?(plaintext: string, context: string): string;
}

/** Accepts 32 bytes as 64 hexadecimal characters or as base64. */
export function parseSecretKey(text: string): Uint8Array {
  const value = text.trim();
  const key = /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, "hex") : Buffer.from(value, "base64");
  if (key.length !== 32) throw new Error("The secret key must hold 32 bytes, as 64 hex characters or base64");
  return key;
}

export function createSecretCipher(key: Uint8Array): SecretCipher {
  if (key.length !== 32) throw new Error("AES-256-GCM needs a 32-byte key");
  const secret = Buffer.from(key);
  // A key of its own for fingerprints: the encryption key never serves two purposes.
  const macKey = createHmac("sha256", secret).update("acorn/secret-fingerprint/v1").digest();
  return {
    fingerprint(plaintext, context) {
      const mac = createHmac("sha256", macKey).update(context).update("\u0000").update(plaintext).digest("hex");
      return `hmac:${mac.slice(0, 16)}`;
    },
    encrypt(plaintext, context) {
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv("aes-256-gcm", secret, nonce, { authTagLength: TAG_BYTES });
      cipher.setAAD(Buffer.from(context));
      const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
      return `${PREFIX}${nonce.toString("base64")}:${body.toString("base64")}`;
    },
    decrypt(stored, context) {
      const [nonce, body] = stored.startsWith(PREFIX) ? stored.slice(PREFIX.length).split(":") : [];
      if (!nonce || !body) throw new AcornError("INTERNAL_ERROR", "A secret variable is not encrypted");
      try {
        const bytes = Buffer.from(body, "base64");
        const decipher = createDecipheriv("aes-256-gcm", secret, Buffer.from(nonce, "base64"), {
          authTagLength: TAG_BYTES,
        });
        decipher.setAAD(Buffer.from(context));
        decipher.setAuthTag(bytes.subarray(bytes.length - TAG_BYTES));
        return Buffer.concat([decipher.update(bytes.subarray(0, bytes.length - TAG_BYTES)), decipher.final()]).toString(
          "utf8"
        );
      } catch {
        // Wrong key or tampered value: never echo the ciphertext or the cause.
        throw new AcornError("INTERNAL_ERROR", "A secret variable cannot be decrypted with the instance key");
      }
    },
  };
}

/** Associated data of an encrypted column of the M5 tables, for SecretCipher.encrypt and decrypt. */
export const productionSecretContext = (
  table:
    | "secret_providers"
    | "deployment_secret_snapshots"
    | "notification_channels"
    | "backup_destinations"
    | "manual_certificates",
  id: string,
  column: "settings" | "value" | "key_pem"
): string => `${table}/${id}/${column}`;
