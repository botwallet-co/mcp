// An API's answer as part of a tool result. It goes to the agent as the API
// sent it: JSON is not parsed and written again, which would change integers
// above 2^53. Long and binary answers go to a file, as the agent paid for all
// of it and its context holds only so much.

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { errorMessage } from '../utils/errors.js';
import { untrusted } from '../utils/untrusted.js';
import { readResponseBytes } from './client.js';
import type { ApiResponse } from './request.js';

/** The most text of one answer in a tool result. */
const MAX_INLINE_BYTES = 64 * 1024;

/** The bytes as text, or undefined when they are not text. `cut`: the end may be half a character. */
function asText(bytes: Uint8Array, cut: boolean): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: cut });
  } catch {
    return undefined;
  }
}

/** Writes the answer to a new file only this user can read. */
function saveAnswer(bytes: Uint8Array): Record<string, unknown> {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'botwallet-x402-')), 'answer');
  fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
  return { path: file, size_bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/**
 * Read the answer to a request for `url` and return the result fields for it:
 * `content` with its text, and `content_file` with the whole answer when it is
 * long or binary. `others` names more fields of the same result that hold the
 * API's words. Never throws.
 */
export async function readAnswer(response: ApiResponse, url: string, others: string[] = []): Promise<Record<string, unknown>> {
  const contentType = response.headers.get('content-type') ?? undefined;
  const { bytes, truncated, error } = await readResponseBytes(response);
  const cut = truncated || error !== undefined;
  const whole = asText(bytes, cut);
  const inline = whole !== undefined && bytes.length <= MAX_INLINE_BYTES;

  const fields: Record<string, unknown> = { content_type: contentType };
  if (inline) {
    fields.content = whole;
  } else {
    if (whole !== undefined) {
      fields.content = asText(bytes.subarray(0, MAX_INLINE_BYTES), true);
      fields.content_cut = true;
    }
    try {
      fields.content_file = saveAnswer(bytes);
      fields.content_note = whole === undefined
        ? 'The answer is not text. It is in content_file.'
        : `Only the first ${MAX_INLINE_BYTES / 1024} KB are shown. The answer is in content_file.`;
    } catch (e) {
      fields.content_note = `The answer could not be saved to a file (${errorMessage(e)}).`;
    }
  }
  if (truncated) {
    fields.truncated = true;
    fields.truncated_after_bytes = bytes.length;
  }
  if (error) {
    const reason = error.message || (error as NodeJS.ErrnoException).code || 'the connection broke or the data is damaged';
    fields.read_error = `The API's answer could not be read in full (${reason}).`;
  }
  return { ...fields, source_url: url, ...untrusted(['content', 'content_file', 'content_type', ...others]) };
}
