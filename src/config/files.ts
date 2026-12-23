// Writing files in ~/.botwallet safely. Port of the atomic and new-file writes
// in packages/cli-go/config/lock.go: readers see the old file or the new one,
// never a part of one, and a new file never replaces an existing one.

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';

/** Wait without giving up the config lock. Only for short retries. */
export function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Create a folder (0700) and its parents, if missing. */
export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

/**
 * Create `file` (0600) with `data` and flush it to disk. Fails with EEXIST
 * instead of replacing a file, and removes a partly written one.
 */
export function writeNewFile(file: string, data: string | Uint8Array): void {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } catch (e) {
    fs.closeSync(fd);
    fs.rmSync(file, { force: true });
    throw e;
  }
  fs.closeSync(fd);
}

/** Replace `file` with `data` in one step, so a crash or a full disk leaves the old file whole. */
export function writeFileAtomic(file: string, data: string): void {
  const temporary = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  writeNewFile(temporary, data);
  try {
    renameWithRetry(temporary, file);
  } catch (e) {
    fs.rmSync(temporary, { force: true });
    throw e;
  }
}

/**
 * On Windows a rename fails while another process (or a virus scanner) has
 * the target open, so it is tried again for about a second.
 */
function renameWithRetry(from: string, to: string): void {
  let delay = 10;
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      if (attempt >= 8) throw e;
    }
    pause(delay);
    delay = Math.min(delay * 2, 200);
  }
}

/** Delete `file`, trying again briefly for the same reason. */
export function removeWithRetry(file: string): void {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      fs.rmSync(file, { force: true });
      return;
    } catch {
      pause(20);
    }
  }
}

/** The code of a file system error ("ENOENT", "EEXIST", ...), if it is one. */
export function fsErrorCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | undefined)?.code;
}
