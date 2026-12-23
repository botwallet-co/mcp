// A repeated call after one that was cancelled while it paid.

import { describe, expect, it, vi } from 'vitest';
import { orEarlierResult } from '../../../src/transfers/cancelled.js';
import { formatResult } from '../../../src/utils/tool-result.js';
import { parseResult } from '../../helpers/harness.js';

let n = 0;
const newKey = () => `call-${++n}`;
const paid = (id: string) => formatResult({ paid: true, transaction_id: id });

describe('orEarlierResult', () => {
  it('gives the result of a cancelled call that paid to the next identical one, once', async () => {
    const key = newKey();
    const client = new AbortController();
    await orEarlierResult(key, client.signal, async () => { client.abort(); return paid('tx-1'); });

    const again = vi.fn(async () => paid('tx-2'));
    expect(parseResult(await orEarlierResult(key, undefined, again))).toMatchObject({ transaction_id: 'tx-1', from_earlier_call: true });
    expect(again).not.toHaveBeenCalled();
    expect(parseResult(await orEarlierResult(key, undefined, again))).toEqual({ paid: true, transaction_id: 'tx-2' });
  });

  it('waits for a cancelled call that is still finishing', async () => {
    const key = newKey();
    const client = new AbortController();
    let finish!: () => void;
    const first = orEarlierResult(key, client.signal, () => new Promise(resolve => { finish = () => resolve(paid('tx-1')); }));
    client.abort();
    const second = orEarlierResult(key, undefined, async () => paid('tx-2'));
    finish();
    expect(parseResult(await second).transaction_id).toBe('tx-1');
    await first;
  });

  it('runs again when nothing was paid, when the call was not cancelled, and for another call', async () => {
    const run = vi.fn(async () => paid('tx-2'));
    const key = newKey();
    const client = new AbortController();
    await orEarlierResult(key, client.signal, async () => { client.abort(); return formatResult({ code: 'CANCELLED' }); });
    await orEarlierResult(key, undefined, run);
    await orEarlierResult(key, undefined, run);
    await orEarlierResult(newKey(), undefined, run);
    expect(run).toHaveBeenCalledTimes(3);
  });
});
