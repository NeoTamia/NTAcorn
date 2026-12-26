import { notImplemented } from "./support";

// Client-side encryption of backups (M5-I): AES-256-GCM with the backup key (ACORN_BACKUP_KEY_FILE),
// distinct from the instance key, in authenticated chunks so that a stream is encrypted and checked
// without being held in memory.

export interface BackupCipher {
  encrypt(stream: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array>;
  /** Fails with RESTORE_FAILED on a wrong key or a tampered chunk. */
  decrypt(stream: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array>;
}

/** Stub until lot AD. */
export function createBackupCipher(_key: Uint8Array): BackupCipher {
  return notImplemented("Backup encryption");
}
