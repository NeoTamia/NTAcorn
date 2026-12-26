import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";
import { AcornError } from "@neotamia/ntacorn-contracts";

// Client-side encryption of backups (M5-I): AES-256-GCM with the backup key (ACORN_BACKUP_KEY_FILE),
// distinct from the instance key, in authenticated chunks so that a stream is encrypted and checked
// without being held in memory.
//
// Format: a 12-byte header (`ACBK`, version 1, a random 7-byte nonce prefix), then records of
// [flag (1 byte: 1 on the last record)][length (4 bytes, big endian)][ciphertext and 16-byte tag].
// The IV of record n is prefix || flag || n (32 bits); the header is the associated data of every
// record. A flipped flag, a reordered, dropped or appended record, or a stream cut before the last
// record all fail authentication.

export interface BackupCipher {
  encrypt(stream: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array>;
  /** Fails with RESTORE_FAILED on a wrong key or a tampered chunk. */
  decrypt(stream: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array>;
}

export const BACKUP_KEY_BYTES = 32;
const MAGIC = Buffer.from("ACBK");
const VERSION = 1;
const PREFIX_BYTES = 7;
const HEADER_BYTES = MAGIC.length + 1 + PREFIX_BYTES;
const RECORD_HEADER_BYTES = 5;
const TAG_BYTES = 16;
/** Plaintext per record. */
export const BACKUP_CHUNK_BYTES = 64 * 1024;
const MAX_RECORD_BYTES = BACKUP_CHUNK_BYTES + TAG_BYTES;

/**
 * The backup key of a key file: 64 hex characters or the base64 of 32 bytes, surrounding
 * whitespace ignored. Throws a message naming the expected form, never the content.
 */
export function parseBackupKey(text: string): Uint8Array {
  const value = text.trim();
  if (/^[0-9a-fA-F]{64}$/.test(value)) return Buffer.from(value, "hex");
  if (/^[A-Za-z0-9+/]{43}=$/.test(value)) {
    const key = Buffer.from(value, "base64");
    if (key.byteLength === BACKUP_KEY_BYTES) return key;
  }
  throw new Error("The backup key must be 32 bytes, as 64 hex characters or base64");
}

/** The key as it travels in a transfer (BackupTransfer.encryptionKey). */
export const encodeBackupKey = (key: Uint8Array): string => Buffer.from(key).toString("base64");
export const decodeBackupKey = (encoded: string): Uint8Array => parseBackupKey(encoded);

/** True when both keys are equal, in constant time (the backup key must differ from the instance key). */
export function sameKey(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

function iv(prefix: Uint8Array, last: boolean, counter: number): Buffer {
  const value = Buffer.alloc(12);
  value.set(prefix, 0);
  value[PREFIX_BYTES] = last ? 1 : 0;
  value.writeUInt32BE(counter, PREFIX_BYTES + 1);
  return value;
}

const tampered = () => new AcornError("RESTORE_FAILED", "The backup could not be decrypted: wrong key or damaged data");

/** Reads exactly what is asked from a stream of chunks of any size. */
function reader(stream: AsyncIterable<Uint8Array>) {
  const iterator = stream[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  let ended = false;
  return {
    /** `size` bytes, fewer only at the end of the stream. */
    async read(size: number): Promise<Buffer> {
      while (buffer.length < size && !ended) {
        // oxlint-disable-next-line no-await-in-loop -- reads chunks until the record is complete
        const next = await iterator.next();
        if (next.done) ended = true;
        else buffer = Buffer.concat([buffer, next.value]);
      }
      const out = buffer.subarray(0, size);
      buffer = buffer.subarray(size);
      return out;
    },
    async atEnd(): Promise<boolean> {
      if (buffer.length > 0) return false;
      const next = await this.read(1);
      if (next.length === 0) return true;
      buffer = Buffer.concat([next, buffer]);
      return false;
    },
    async close(): Promise<void> {
      await iterator.return?.();
    },
  };
}

export function createBackupCipher(key: Uint8Array): BackupCipher {
  if (key.byteLength !== BACKUP_KEY_BYTES) throw new AcornError("VALIDATION_ERROR", "The backup key must be 32 bytes");

  function record(header: Buffer, prefix: Uint8Array, counter: number, last: boolean, plain: Uint8Array): Buffer {
    const cipher = createCipheriv("aes-256-gcm", key, iv(prefix, last, counter));
    cipher.setAAD(header);
    const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    const head = Buffer.alloc(RECORD_HEADER_BYTES);
    head[0] = last ? 1 : 0;
    head.writeUInt32BE(body.length, 1);
    return Buffer.concat([head, body]);
  }

  return {
    async *encrypt(stream) {
      const prefix = randomBytes(PREFIX_BYTES);
      const header = Buffer.concat([MAGIC, Buffer.from([VERSION]), prefix]);
      yield header;
      let counter = 0;
      let pending = Buffer.alloc(0);
      for await (const chunk of stream) {
        pending = Buffer.concat([pending, chunk]);
        // Keeps the tail back: the last record must be the one flagged, even when it is full.
        while (pending.length > BACKUP_CHUNK_BYTES) {
          yield record(header, prefix, counter++, false, pending.subarray(0, BACKUP_CHUNK_BYTES));
          pending = pending.subarray(BACKUP_CHUNK_BYTES);
        }
      }
      yield record(header, prefix, counter, true, pending);
    },

    async *decrypt(stream) {
      const input = reader(stream);
      try {
        const header = await input.read(HEADER_BYTES);
        if (
          header.length < HEADER_BYTES ||
          !header.subarray(0, MAGIC.length).equals(MAGIC) ||
          header[MAGIC.length] !== VERSION
        )
          throw new AcornError("RESTORE_FAILED", "The backup is not encrypted with a known format");
        const prefix = header.subarray(MAGIC.length + 1);
        for (let counter = 0; ; counter += 1) {
          // oxlint-disable-next-line no-await-in-loop -- records are read in order
          const head = await input.read(RECORD_HEADER_BYTES);
          if (head.length < RECORD_HEADER_BYTES) throw tampered();
          const last = head[0] === 1;
          const length = head.readUInt32BE(1);
          if (head[0]! > 1 || length < TAG_BYTES || length > MAX_RECORD_BYTES) throw tampered();
          // oxlint-disable-next-line no-await-in-loop -- records are read in order
          const body = await input.read(length);
          if (body.length < length) throw tampered();
          const decipher = createDecipheriv("aes-256-gcm", key, iv(prefix, last, counter));
          decipher.setAAD(header);
          decipher.setAuthTag(body.subarray(length - TAG_BYTES));
          let plain: Buffer;
          try {
            plain = Buffer.concat([decipher.update(body.subarray(0, length - TAG_BYTES)), decipher.final()]);
          } catch {
            throw tampered();
          }
          if (plain.length > 0) yield plain;
          if (last) {
            // oxlint-disable-next-line no-await-in-loop -- once, after the last record
            if (!(await input.atEnd())) throw tampered();
            return;
          }
        }
      } finally {
        await input.close();
      }
    },
  };
}
