import { afterEach, describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { armGate, holdRequests, releaseRequests, waits, afterOpen, isLockAnswer, _resetGate } from './lockGate';
import { tooEasy } from './screenPin';

afterEach(_resetGate);
const answer = (status, code) => new Response(JSON.stringify({ detail: { code } }), { status });

describe('requests under the lock', () => {
  it('nothing waits where there is no lock screen (a phone, a public page)', async () => {
    holdRequests();
    expect(waits('/tasks')).toBe(false);
    expect(await isLockAnswer(answer(423, 'screen_locked'), '/tasks')).toBe(false);
  });
  it('wait, except what the lock itself needs', () => {
    armGate(); holdRequests();
    for (const p of ['/tasks', '/roles/me', '/auth/members', '/screen-locks', '/timeclock/status']) expect(waits(p), p).toBe(true);
    for (const p of ['/screen-lock', '/screen-lock/unlock', '/auth/me', '/timeclock/screenshot']) expect(waits(p), p).toBe(false);
    releaseRequests();
    expect(waits('/tasks')).toBe(false);
  });
  it('a poll asked many times is sent once, each with its own copy; a save is sent every time', async () => {
    armGate(); holdRequests();
    const send = vi.fn(async () => ({ n: 1 }));
    const gets = [1, 2, 3].map(() => afterOpen('/tasks', send));
    const save = vi.fn(async () => 'ok');
    const puts = [1, 2].map(() => afterOpen('/tasks/7', save, { read: false }));
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    releaseRequests();
    const got = await Promise.all(gets);
    await Promise.all(puts);
    expect(send).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(2);
    expect(got[1]).toEqual({ n: 1 });
    expect(got[1]).not.toBe(got[0]);
  });
  it('a night of beats leaves one behind, the latest, and the rest goes a few at a time, saves first', async () => {
    vi.useFakeTimers();
    armGate(); holdRequests();
    const order = [];
    for (let i = 0; i < 20; i++) afterOpen(`/list/${i}`, async () => order.push(`read${i}`));
    let beat = 0;
    const beats = Array.from({ length: 4000 }, (_, i) => afterOpen('/notes/1/presence', async () => { beat += 1; return i; }, { read: false }));
    afterOpen('/notes/1', async () => order.push('save'), { read: false });
    releaseRequests();
    await vi.advanceTimersByTimeAsync(1);
    expect(beat).toBe(1);
    expect(await beats[0]).toBe(3999);
    expect(order[0]).toBe('save');
    expect(order.length).toBeLessThan(7);
    await vi.advanceTimersByTimeAsync(1000);
    expect(order.length).toBe(21);
    vi.useRealTimers();
  });
  it('two saves to one record land in the order they were made, and one that fails holds nobody up', async () => {
    vi.useFakeTimers();
    armGate(); holdRequests();
    const landed = [];
    const slow = afterOpen('/tasks/7', async () => { await new Promise((r) => setTimeout(r, 500)); landed.push('first'); throw new Error('no'); }, { read: false });
    slow.catch(() => {});
    afterOpen('/tasks/7', async () => landed.push('second'), { read: false });
    afterOpen('/tasks/8', async () => landed.push('another'), { read: false });
    releaseRequests();
    await vi.advanceTimersByTimeAsync(1000);
    expect(landed).toEqual(['another', 'first', 'second']);
    vi.useRealTimers();
  });
  it("a refusal of the lock's own routes is an answer, never sent again", async () => {
    armGate();
    expect(await isLockAnswer(answer(423, 'screen_locked'), '/screen-lock/code')).toBe(false);
  });
  it("knows the lock's own 423 from another one", async () => {
    armGate();
    expect(await isLockAnswer(answer(423, 'screen_locked'), '/tasks')).toBe(true);
    expect(await isLockAnswer(answer(423, 'pfs_locked'), '/tasks')).toBe(false);
  });
  it('the open paths and the easy PINs are the same on the server', () => {
    const py = readFileSync(resolve(process.cwd(), '../backend/screen_lock.py'), 'utf8');
    const js = readFileSync(resolve(process.cwd(), 'src/lib/lockGate.js'), 'utf8');
    const list = (s) => [...s.matchAll(/["'](\/[a-z/-]+)["']/g)].map((m) => m[1]);
    expect(list(js.match(/const OPEN = \[([^\]]+)/)[1])).toEqual(list(py.match(/OPEN_PATHS = \(([^)]+)/)[1]));
    for (const p of ['1111', '1234', '4321', '0987', '1212', '1122', '1987', '2024', '2580']) expect(tooEasy(p), p).toBe(true);
    for (const p of ['4829', '7391', '1357', '6082']) expect(tooEasy(p), p).toBe(false);
  });
});
