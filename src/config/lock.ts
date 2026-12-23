// The lock on ~/.botwallet that every botwallet process on this machine takes
// before it changes config.json or the agreed-transfer records. The protocol
// is written down in packages/cli-go/config/lock.go, and both follow it:
//   - config.lock is created exclusively, with one line: PID, time, token.
//   - If it exists, try again every 50 ms for up to 15 seconds. If it can't be
//     created for another reason (a read-only folder), fail at once. On Windows
//     that error is also normal for a moment while the lock is being deleted,
//     so there it counts after 2 seconds without a lock file.
//   - A lock older than 30 seconds was left by a process that died. Only the
//     process that created config.lock.takeover deletes it, after looking at
//     it again.
//   - The holder deletes the lock when done, if it still holds its own token.
// Never held across network calls: `fn` is synchronous.

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { rfc3339Seconds } from '../utils/bytes.js';
import { configDir } from './paths.js';
import { ensurePrivateDir, fsErrorCode, removeWithRetry } from './files.js';

const LOCK_WAIT_MS = 15_000;
const LOCK_STALE_MS = 30_000;
const LOCK_RETRY_MS = 50;
const LOCK_DENIED_MS = 2_000; // Windows only, see acquireLock

export function lockPath(): string {
  return path.join(configDir(), 'config.lock');
}

/** Run `fn` while holding the config lock. `fn` must not take the lock itself. */
export async function withConfigLock<T>(fn: () => T): Promise<T> {
  ensurePrivateDir(configDir());
  const release = await acquireLock(lockPath());
  try {
    return fn();
  } finally {
    release();
  }
}

async function acquireLock(file: string): Promise<() => void> {
  const content = `${process.pid} ${rfc3339Seconds(new Date())} ${crypto.randomBytes(8).toString('hex')}\n`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let deniedSince: number | undefined; // when creating it began to fail with no lock there
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, content);
      } catch {
        // The file itself is the lock; its content only helps its holder
      } finally {
        fs.closeSync(fd);
      }
      const since = Date.now();
      return () => releaseLock(file, content, Date.now() - since);
    } catch (e) {
      if (fsErrorCode(e) === 'EEXIST') {
        deniedSince = undefined;
        if (isStale(file) && removeStaleLock(file)) continue;
        if (Date.now() > deadline) {
          throw new Error('another Botwallet program is updating config.json; try again in a moment');
        }
      } else {
        // The folder can't be written, and waiting won't change that. On
        // Windows it can also be a lock that another process is deleting:
        // creating it fails with "access denied" for a moment.
        deniedSince = isMissing(file) ? deniedSince ?? Date.now() : undefined;
        const denied = deniedSince !== undefined && Date.now() - deniedSince > LOCK_DENIED_MS;
        if (process.platform !== 'win32' || denied || Date.now() > deadline) {
          throw new Error(`could not lock config.json: ${(e as Error).message}`);
        }
      }
    }
    await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS));
  }
}

function isMissing(file: string): boolean {
  try {
    fs.lstatSync(file);
    return false;
  } catch (e) {
    return fsErrorCode(e) === 'ENOENT';
  }
}

function isStale(file: string): boolean {
  try {
    return Date.now() - fs.statSync(file).mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}

/** Delete the lock if it is still stale; true when this process did. */
function removeStaleLock(file: string): boolean {
  const takeover = `${file}.takeover`;
  try {
    fs.closeSync(fs.openSync(takeover, 'wx', 0o600));
  } catch {
    if (isStale(takeover)) fs.rmSync(takeover, { force: true });
    return false;
  }
  try {
    if (!isStale(file)) return false;
    fs.rmSync(file);
    return true;
  } catch {
    return false;
  } finally {
    removeWithRetry(takeover);
  }
}

function releaseLock(file: string, content: string, heldMs: number): void {
  // Until it is old nobody else can have taken it over, so only then is it read
  if (heldMs >= LOCK_STALE_MS / 2) {
    try {
      const now = fs.readFileSync(file, 'utf-8');
      if (now && now !== content) return;
    } catch {
      // Gone, or not readable: removing it is still right
    }
  }
  removeWithRetry(file);
}
