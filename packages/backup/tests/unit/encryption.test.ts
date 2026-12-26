import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  BACKUP_CHUNK_BYTES,
  createBackupCipher,
  decodeBackupKey,
  encodeBackupKey,
  parseBackupKey,
  sameKey,
} from "@/encryption";
import { collect } from "@/support";

async function* chunks(bytes: Uint8Array, size: number): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.length; offset += size) yield bytes.subarray(offset, offset + size);
}

const KEY = randomBytes(32);

describe("backup encryption (M5-I)", () => {
  test.each([0, 1, BACKUP_CHUNK_BYTES, BACKUP_CHUNK_BYTES + 1, 3 * BACKUP_CHUNK_BYTES + 17])(
    "a stream of %i bytes goes and comes back unchanged",
    async size => {
      const plain = randomBytes(size);
      const cipher = createBackupCipher(KEY);
      const sealed = await collect(cipher.encrypt(chunks(plain, 1000)));
      expect(sealed.byteLength).toBeGreaterThan(size);
      // A short plaintext can show up in random ciphertext by chance: only check from 16 bytes on.
      if (size >= 16) expect(Buffer.from(sealed).includes(plain.subarray(0, 64))).toBe(false);
      // Read back in chunks of another size than written.
      const opened = await collect(cipher.decrypt(chunks(sealed, 777)));
      expect(Buffer.from(opened).equals(plain)).toBe(true);
    }
  );

  test("two encryptions of the same data differ (random nonce prefix)", async () => {
    const cipher = createBackupCipher(KEY);
    const plain = new TextEncoder().encode("same data");
    const [a, b] = await Promise.all([
      collect(cipher.encrypt(chunks(plain, 4))),
      collect(cipher.encrypt(chunks(plain, 4))),
    ]);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  });

  test("a wrong key, a flipped byte, a cut stream or trailing data fail with RESTORE_FAILED", async () => {
    const plain = randomBytes(2 * BACKUP_CHUNK_BYTES + 5);
    const sealed = Buffer.from(await collect(createBackupCipher(KEY).encrypt(chunks(plain, 4096))));
    const open = (bytes: Uint8Array, key = KEY) => collect(createBackupCipher(key).decrypt(chunks(bytes, 4096)));

    await expect(open(sealed, randomBytes(32))).rejects.toMatchObject({ code: "RESTORE_FAILED" });
    const flipped = Buffer.from(sealed);
    flipped[flipped.length - 40] = (flipped[flipped.length - 40] ?? 0) ^ 1;
    await expect(open(flipped)).rejects.toMatchObject({ code: "RESTORE_FAILED" });
    // Cut after the first record: the last record (flagged) is missing.
    await expect(open(sealed.subarray(0, 12 + 5 + BACKUP_CHUNK_BYTES + 16))).rejects.toMatchObject({
      code: "RESTORE_FAILED",
    });
    await expect(open(Buffer.concat([sealed, Buffer.from([0])]))).rejects.toMatchObject({ code: "RESTORE_FAILED" });
    await expect(open(new TextEncoder().encode("plain tar"))).rejects.toMatchObject({ code: "RESTORE_FAILED" });
  });

  test("a key file holds 64 hex characters or base64 of 32 bytes", () => {
    const key = randomBytes(32);
    expect(sameKey(parseBackupKey(`${key.toString("hex")}\n`), key)).toBe(true);
    expect(sameKey(parseBackupKey(key.toString("base64")), key)).toBe(true);
    expect(sameKey(decodeBackupKey(encodeBackupKey(key)), key)).toBe(true);
    expect(() => parseBackupKey("short")).toThrow("32 bytes");
    expect(sameKey(key, randomBytes(32))).toBe(false);
  });
});
