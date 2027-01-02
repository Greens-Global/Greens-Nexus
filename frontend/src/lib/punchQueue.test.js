// The failure this module exists for: the Teams message goes out BEFORE the
// punch and is delivered server-side with its own retry, so a phone that blipped
// for one second left the employee looking at a message saying they were back
// from lunch while Nexus had no punch at all. Everything here is about the punch
// surviving that, and - just as important - never landing twice or landing at
// the wrong time when it does survive.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const timePunch = vi.fn();
const timeStatus = vi.fn();
const timeSelfPunch = vi.fn();
vi.mock('../api', () => ({ api: {
  timePunch: (...a) => timePunch(...a),
  timeStatus: (...a) => timeStatus(...a),
  timeSelfPunch: (...a) => timeSelfPunch(...a),
} }));

const { punchDurable, replayPending, replayNotice, readPending, clearPending, holdPunch, signedIn, parkedPunch, parkedText, subscribeParked } = await import('./punchQueue');
// Round Three (11/11/2026): the same module instance punchQueue reads (a later test resets modules).
const { setPunchCostCode, rememberCode, rememberedCode } = await import('./punchCostCode');
const { _setIdentity } = await import('./offline/identity');

const netErr = () => new Error('Failed to fetch');                 // no .status - unknown outcome
const httpErr = (status, message = 'nope') => Object.assign(new Error(message), { status });
const iso = (d) => new Date(d).toISOString().slice(0, 19);
const RECENT = iso(Date.now() - 2 * 60000);   // pressed two minutes ago

// The retry backoff is real time. Drive it with fake timers so the suite proves
// the retry happened without spending seconds waiting for it.
beforeEach(() => {
  clearPending();
  timePunch.mockReset(); timeStatus.mockReset(); timeSelfPunch.mockReset();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());
const run = async (fn) => { const p = fn(); await vi.runAllTimersAsync(); return p; };

describe('punchDurable', () => {
  it('retries a punch the network dropped instead of losing it', async () => {
    timePunch.mockRejectedValueOnce(netErr()).mockResolvedValueOnce({ punch: { id: 'p1', kind: 'break_end' } });
    const r = await run(() => punchDurable({ kind: 'break_end', tzOffsetMin: 420 }));
    expect(r.ok).toBe(true);
    expect(timePunch).toHaveBeenCalledTimes(2);
    expect(readPending()).toBeNull();
  });

  it('parks the punch, with the time it was MEANT for, once retries run out', async () => {
    timePunch.mockRejectedValue(netErr());
    timeStatus.mockResolvedValue({ lastPunch: { kind: 'break_start' }, allowed: ['break_end', 'out'] });
    const r = await run(() => punchDurable({ kind: 'break_end', tzOffsetMin: 420, clickedAt: RECENT }));
    expect(r.ok).toBe(false);
    expect(r.queued).toBe(true);
    expect(readPending()).toMatchObject({ kind: 'break_end', at: RECENT });
  });

  it('does not park a punch that actually committed behind a 5xx', async () => {
    timePunch.mockRejectedValue(httpErr(502));
    timeStatus.mockResolvedValue({ lastPunch: { kind: 'break_end', at: RECENT }, allowed: ['out'] });
    const r = await run(() => punchDurable({ kind: 'break_end', tzOffsetMin: 420, clickedAt: RECENT }));
    expect(r.ok).toBe(true);
    expect(r.recovered).toBe(true);
    expect(readPending()).toBeNull();
  });

  it('never parks a punch the server REFUSED - that one is wrong, not missing', async () => {
    timePunch.mockRejectedValue(httpErr(400, 'kind must be one of ...'));
    const r = await run(() => punchDurable({ kind: 'break_end', tzOffsetMin: 420 }));
    expect(r.ok).toBe(false);
    expect(r.queued).toBeUndefined();
    expect(timePunch).toHaveBeenCalledTimes(1);      // a 400 is an answer, not a blip
    expect(readPending()).toBeNull();
  });

  it("does not take yesterday's clock-in, never closed, for the one just pressed", async () => {
    timePunch.mockRejectedValue(httpErr(502));
    timeStatus.mockResolvedValue({ lastPunch: { kind: 'in', at: iso(Date.now() - 24 * 3600000) }, allowed: ['in'], staleOpenShift: true });
    const r = await run(() => punchDurable({ kind: 'in', tzOffsetMin: 420 }));
    expect(r).toMatchObject({ ok: false, queued: true });
    expect(readPending()).toMatchObject({ kind: 'in' });
  });

  it('knows its own punch on a phone whose clock runs fast', async () => {
    const real = Date.now() - 5 * 60000;             // the server's time: five minutes behind this phone
    timePunch.mockRejectedValue(httpErr(502));
    timeStatus.mockResolvedValue({ nowUtc: iso(real), lastPunch: { kind: 'in', at: iso(real) }, allowed: ['out'] });
    await expect(run(() => punchDurable({ kind: 'in', tzOffsetMin: 420 }))).resolves.toMatchObject({ ok: true, recovered: true });
  });

  it('reads a 409 as "our own earlier attempt landed" only when the state agrees', async () => {
    timePunch.mockRejectedValue(httpErr(409, "Duplicate punch - you just did that."));
    timeStatus.mockResolvedValue({ lastPunch: { kind: 'break_end', at: iso(Date.now()) }, allowed: ['out'] });
    await expect(run(() => punchDurable({ kind: 'break_end', tzOffsetMin: 420 }))).resolves.toMatchObject({ ok: true });

    timeStatus.mockResolvedValue({ lastPunch: { kind: 'out' }, allowed: ['in'] });
    await expect(run(() => punchDurable({ kind: 'break_end', tzOffsetMin: 420 }))).resolves.toMatchObject({ ok: false });
  });
});

describe('replayPending', () => {
  const park = async (at, kind = 'break_end') => {
    timePunch.mockRejectedValue(netErr());
    timeStatus.mockResolvedValue({ lastPunch: { kind: 'break_start' }, allowed: ['break_end', 'out'] });
    const now = Date.now();
    vi.setSystemTime(Date.parse(`${at}Z`) + 1000);          // saved when it was pressed
    await run(() => punchDurable({ kind, tzOffsetMin: 420, clickedAt: at }));
    vi.setSystemTime(now);
    timePunch.mockReset(); timeStatus.mockReset();
  };

  it('replays inside the 15-minute window as a normal punch at the ORIGINAL time', async () => {
    const at = iso(Date.now() - 3 * 60000);
    await park(at);
    timeStatus.mockResolvedValue({ allowed: ['break_end', 'out'] });
    timePunch.mockResolvedValue({ punch: { id: 'p9', at } });
    const r = await run(() => replayPending());
    expect(r.restored).toBe(true);
    expect(timePunch).toHaveBeenCalledWith(expect.objectContaining({ kind: 'break_end', clicked_at: at }));
    expect(readPending()).toBeNull();
  });

  it('backfills past the window, so the recorded time is still the real one', async () => {
    const at = iso(Date.now() - 40 * 60000);
    await park(at);
    timeStatus.mockResolvedValue({ allowed: ['break_end', 'out'] });
    timeSelfPunch.mockResolvedValue({ id: 'p9', at });
    const r = await run(() => replayPending());
    expect(r.restored).toBe(true);
    expect(r.backfilled).toBe(true);
    expect(timePunch).not.toHaveBeenCalled();
    // Only the queue may use the offline path, and it says so (Oct 19).
    expect(timeSelfPunch).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'break_end', at, offline_queue: true, queued_at: expect.any(String) }));
  });

  it('drops a parked punch the employee already redid on another device', async () => {
    // Exactly Beth's Aug 29: the phone punch was parked, then she ended the break
    // again from her desktop. Replaying it would double-punch the break end.
    await park(iso(Date.now() - 3 * 60000));
    timeStatus.mockResolvedValue({ lastPunch: { kind: 'break_end', at: iso(Date.now()) }, allowed: ['out', 'break_start'] });
    const r = await run(() => replayPending());
    expect(r).toMatchObject({ dropped: true, stale: true });
    expect(timePunch).not.toHaveBeenCalled();
    expect(timeSelfPunch).not.toHaveBeenCalled();
    expect(readPending()).toBeNull();
  });

  it('keeps the punch parked while the server is still unreachable', async () => {
    await park(iso(Date.now() - 3 * 60000));
    timeStatus.mockRejectedValue(netErr());
    expect(await run(() => replayPending())).toBeNull();
    expect(readPending()).not.toBeNull();

    // and it survives a send that fails the same way, rather than vanishing
    timeStatus.mockResolvedValue({ allowed: ['break_end', 'out'] });
    timePunch.mockRejectedValue(netErr());
    expect(await run(() => replayPending())).toBeNull();
    expect(readPending()).not.toBeNull();
  });

  it('stops carrying a punch the server can no longer place', async () => {
    await park(iso(Date.now() - 40 * 60000));
    timeStatus.mockResolvedValue({ allowed: ['break_end', 'out'] });
    timeSelfPunch.mockRejectedValue(httpErr(400, "This offline punch is more than 24 hours old, so it can't be added directly. Send a punch fix request from your Time Sheet and your manager approves it."));
    const r = await run(() => replayPending());
    expect(r.dropped).toBe(true);
    expect(r.error.message).toMatch(/punch fix request/);
    expect(readPending()).toBeNull();
  });

  // Workday review, 12/31/2026: last punch a break end at 1:00 PM, clock-out saved
  // offline at 5:30 PM, Nexus opened the next morning - past the 16-hour guard only
  // a clock-in is allowed, and the clock-out was thrown away as "already recorded".
  const H = 3600000;
  it('sends a clock-out saved before the shift went stale, at its own time', async () => {
    const at = iso(Date.now() - 15 * H);
    await park(at, 'out');
    const last = { kind: 'break_end', at: iso(Date.now() - 19 * H) };
    timeStatus.mockResolvedValue({ allowed: ['in'], staleOpenShift: true, lastPunch: last, days: { d: { punches: [{ kind: 'in', at: iso(Date.now() - 23 * H) }, last] } } });
    timeSelfPunch.mockResolvedValue({ id: 'p9', kind: 'out', at });
    const r = await run(() => replayPending());
    expect(timeSelfPunch).toHaveBeenCalledWith(expect.objectContaining({ kind: 'out', at, offline_queue: true }));
    expect(r).toMatchObject({ restored: true, backfilled: true });
    expect(replayNotice(r)).toMatch(/clock-out at .* is on your time sheet now/);
  });

  it('still places it when they clocked in again first, and says so when it went to the manager', async () => {
    const at = iso(Date.now() - 15 * H);
    await park(at, 'out');
    const ps = [{ kind: 'in', at: iso(Date.now() - 23 * H) }, { kind: 'in', at: iso(Date.now() - H) }];
    timeStatus.mockResolvedValue({ allowed: ['out', 'break_start'], lastPunch: ps[1], days: { a: { punches: [ps[0]] }, b: { punches: [ps[1]] } } });
    timeSelfPunch.mockRejectedValue(Object.assign(new Error("sent"), { status: 400, detail: { code: "sent_as_request" } }));
    const r = await run(() => replayPending());
    expect(timePunch).not.toHaveBeenCalled();
    expect(r.requested).toBe(true);
    expect(replayNotice(r)).toMatch(/sent to your manager to approve/);
  });

  it('never calls a punch recorded when it is not: one that fits nowhere is dropped with a reason', async () => {
    await park(iso(Date.now() - 2 * H), 'out');
    timeStatus.mockResolvedValue({ allowed: ['in'], lastPunch: { kind: 'out', at: iso(Date.now() - 3 * H) } });
    const r = await run(() => replayPending());
    expect(timeSelfPunch).not.toHaveBeenCalled();
    expect(r.stale).toBeUndefined();
    expect(replayNotice(r)).toMatch(/is not on your time sheet/);
  });

  it('sends once when the page and the mini-timer both replay on load', async () => {
    await park(iso(Date.now() - 3 * 60000));
    timeStatus.mockResolvedValue({ allowed: ['break_end', 'out'] });
    timePunch.mockResolvedValue({ punch: { id: 'p9' } });
    const [a, b] = await run(() => Promise.all([replayPending(), replayPending()]));
    expect(timePunch).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });
});

// Miranda (Oct 19 and 26): the sign-in expired while the tab sat open, the
// punch got a 401, api.js sent the page to sign in, and the punch was gone -
// a 401 counted as a refusal, so nothing was parked.
describe('a sign-in that expired while the tab sat open', () => {
  it('parks a punch that got a 401, at the pressed time, without retrying', async () => {
    timePunch.mockRejectedValue(httpErr(401, 'Not signed in'));
    const r = await run(() => punchDurable({ kind: 'in', tzOffsetMin: 420, clickedAt: RECENT }));
    expect(r.ok).toBe(false);
    expect(r.queued).toBe(true);
    expect(timePunch).toHaveBeenCalledTimes(1);   // the page is leaving - no retries
    expect(timeStatus).not.toHaveBeenCalled();    // and no status read before parking
    expect(readPending()).toMatchObject({ kind: 'in', at: RECENT });
  });

  it('replays it after sign-in at the time the button was pressed', async () => {
    const at = iso(Date.now() - 2 * 60000);
    timePunch.mockRejectedValue(httpErr(401));
    await run(() => punchDurable({ kind: 'in', tzOffsetMin: 420, clickedAt: at }));
    timePunch.mockReset();
    timeStatus.mockResolvedValue({ allowed: ['in'] });
    timePunch.mockResolvedValue({ punch: { id: 'p1', at } });
    const r = await run(() => replayPending());
    expect(r.restored).toBe(true);
    expect(timePunch).toHaveBeenCalledWith(expect.objectContaining({ kind: 'in', clicked_at: at }));
    expect(readPending()).toBeNull();
  });

  it('keeps a parked punch through a 401 on replay (still signing in)', async () => {
    const at = iso(Date.now() - 2 * 60000);
    timePunch.mockRejectedValue(netErr());
    timeStatus.mockResolvedValue({ allowed: ['in'] });
    await run(() => punchDurable({ kind: 'in', tzOffsetMin: 420, clickedAt: at }));
    timePunch.mockReset().mockRejectedValue(httpErr(401));
    expect(await run(() => replayPending())).toBeNull();
    expect(readPending()).toMatchObject({ kind: 'in', at });
  });

  it('holds a committed punch through the location wait, and a new page replays it', async () => {
    const at = iso(Date.now() - 60000);
    let finish;
    // The location wait never ends: the page went to sign in meanwhile.
    holdPunch({ kind: 'in', clickedAt: at, tzOffsetMin: 420 }, () => new Promise((res) => { finish = res; }));
    expect(readPending()).toMatchObject({ kind: 'in', at });
    // This page is still sending it: its own replay leaves it alone.
    expect(await replayPending()).toBeNull();
    expect(timePunch).not.toHaveBeenCalled();
    // The next page load (fresh module) replays it.
    vi.resetModules();
    const fresh = await import('./punchQueue');
    timeStatus.mockResolvedValue({ allowed: ['in'] });
    timePunch.mockResolvedValue({ punch: { id: 'p2', at } });
    const r = await run(() => fresh.replayPending());
    expect(r.restored).toBe(true);
    expect(timePunch).toHaveBeenCalledWith(expect.objectContaining({ kind: 'in', clicked_at: at }));
    finish({ ok: true });
  });

  it('lets go of the hold when the punch lands or is refused', async () => {
    timePunch.mockResolvedValue({ punch: { id: 'p3' } });
    await run(() => holdPunch({ kind: 'in', tzOffsetMin: 420 }, () => punchDurable({ kind: 'in', tzOffsetMin: 420 })));
    expect(readPending()).toBeNull();
    timePunch.mockReset().mockRejectedValue(httpErr(403, 'Forbidden'));
    const r = await run(() => holdPunch({ kind: 'in', tzOffsetMin: 420 }, () => punchDurable({ kind: 'in', tzOffsetMin: 420 })));
    expect(r.ok).toBe(false);
    expect(readPending()).toBeNull();
  });

  it('never overwrites a punch that is already parked', async () => {
    timePunch.mockRejectedValue(netErr());
    timeStatus.mockResolvedValue({ allowed: ['break_end'] });
    await run(() => punchDurable({ kind: 'break_end', tzOffsetMin: 420, clickedAt: RECENT }));
    await run(() => holdPunch({ kind: 'out', tzOffsetMin: 420 }, async () => ({ ok: false })));
    expect(readPending()).toMatchObject({ kind: 'break_end', at: RECENT });
  });

  it('finds a dead sign-in before a message prompt opens, and lets offline through', async () => {
    timeStatus.mockRejectedValueOnce(httpErr(401));
    expect(await signedIn()).toBe(false);
    timeStatus.mockRejectedValueOnce(netErr());
    expect(await signedIn()).toBe(true);
    timeStatus.mockResolvedValueOnce({ allowed: ['in'] });
    expect(await signedIn()).toBe(true);
  });
});

// Construction Round Three item 3 (11/11/2026): the cost code picked on the
// Time Clock page goes with an IN punch only, parks with it, and replays.
describe('the cost code at punch-in', () => {
  afterEach(() => setPunchCostCode(null));

  it('goes with an IN punch and never with an OUT', async () => {
    setPunchCostCode({ jobId: 'job-1', code: 'CC-100' });
    timePunch.mockResolvedValue({ punch: { id: 'p1', kind: 'in' } });
    await run(() => punchDurable({ kind: 'in', tzOffsetMin: 480 }));
    expect(timePunch.mock.calls[0][0]).toMatchObject({ cost_code: 'CC-100', cost_code_job: 'job-1' });
    await run(() => punchDurable({ kind: 'out', tzOffsetMin: 480 }));
    expect(timePunch.mock.calls[1][0].cost_code).toBeUndefined();
  });

  it('parks with a punch that could not be sent and replays with it', async () => {
    setPunchCostCode({ jobId: 'job-1', code: 'CC-200' });
    timePunch.mockRejectedValue(netErr());
    timeStatus.mockRejectedValue(netErr());
    await run(() => punchDurable({ kind: 'in', tzOffsetMin: 480 }));
    expect(readPending()).toMatchObject({ kind: 'in', cost_code: 'CC-200', cost_code_job: 'job-1' });
    setPunchCostCode(null);
    timePunch.mockReset().mockResolvedValue({ punch: { id: 'p2', kind: 'in' } });
    timeStatus.mockReset().mockResolvedValue({ allowed: ['in'] });
    await run(() => replayPending());
    expect(timePunch.mock.calls[0][0]).toMatchObject({ kind: 'in', cost_code: 'CC-200', cost_code_job: 'job-1' });
  });

  it('remembers the last code per person and per job', async () => {
    rememberCode('Pat@Example.com', 'job-1', 'CC-100');
    expect(rememberedCode('pat@example.com', 'job-1')).toBe('CC-100');
    expect(rememberedCode('sam@example.com', 'job-1')).toBe('');
    expect(rememberedCode('pat@example.com', 'job-2')).toBe('');
  });
});

// 01/01/2027: Punch Out at 3:30 PM, the phone locked in the same breath, the
// app opened again at 8:00 PM - the page carried on and the clock-out was
// stamped 8:00 PM. A press past the server's window is never sent as an
// ordinary punch; it goes at its own time, the way a parked one does.
describe('a phone that slept with the punch in flight', () => {
  const MIN = 60000;
  const asleep = (ms) => vi.setSystemTime(Date.now() + ms);
  const open = (extra = {}) => ({ allowed: ['out', 'break_start'], lastPunch: { kind: 'in', at: iso(Date.now() - 300 * MIN) }, ...extra });

  it('every punch carries the moment it was pressed, even with no prompt in front of it', async () => {
    timePunch.mockResolvedValue({ punch: { id: 'p1', kind: 'out' } });
    const at = iso(Date.now());
    await run(() => holdPunch({ kind: 'out', tzOffsetMin: 420 }, (press) => punchDurable({ kind: 'out', tzOffsetMin: 420, clickedAt: press })));
    expect(timePunch.mock.calls[0][0].clicked_at).toBe(at);
  });

  it('asleep during the location wait: recorded at the press, through the saved-punch path', async () => {
    const at = iso(Date.now());
    timeStatus.mockResolvedValue(open());
    timeSelfPunch.mockResolvedValue({ id: 'p1', kind: 'out', at });
    const r = await run(() => holdPunch({ kind: 'out', tzOffsetMin: 420 }, async (press) => {
      asleep(270 * MIN);
      return punchDurable({ kind: 'out', tzOffsetMin: 420, clickedAt: press });
    }));
    expect(timePunch).not.toHaveBeenCalled();
    // queued_at is the press too: the server takes a saved punch only when it was saved as it was pressed.
    expect(timeSelfPunch).toHaveBeenCalledWith(expect.objectContaining({ kind: 'out', at, queued_at: at, offline_queue: true }));
    expect(r).toMatchObject({ ok: true, late: true, punch: { at } });
    expect(readPending()).toBeNull();
  });

  it('asleep between two tries: the second is not sent late either', async () => {
    const at = iso(Date.now());
    timePunch.mockImplementationOnce(async () => { asleep(60 * MIN); throw netErr(); });
    timeStatus.mockResolvedValue(open());
    timeSelfPunch.mockResolvedValue({ id: 'p1', kind: 'out', at });
    const r = await run(() => punchDurable({ kind: 'out', tzOffsetMin: 420, clickedAt: at }));
    expect(timePunch).toHaveBeenCalledTimes(1);
    expect(timeSelfPunch).toHaveBeenCalledWith(expect.objectContaining({ at }));
    expect(r.ok).toBe(true);
  });

  it('still no signal when it wakes: kept at the press, and whoever retries is told', async () => {
    const at = iso(Date.now());
    const heard = []; const off = subscribeParked(() => heard.push(parkedPunch()?.at || ''));
    timeStatus.mockRejectedValue(netErr());
    const r = await run(() => holdPunch({ kind: 'out', tzOffsetMin: 420 }, async (press) => { asleep(60 * MIN); return punchDurable({ kind: 'out', tzOffsetMin: 420, clickedAt: press }); }));
    off();
    expect(r).toMatchObject({ ok: false, unreachable: true, queued: true });
    expect(parkedPunch()).toMatchObject({ kind: 'out', at });
    expect(heard.at(-1)).toBe(at);
  });

  it('a day message that took half an hour to write is not a late punch: it counts from the send, as the server has it', async () => {
    timePunch.mockResolvedValue({ punch: { id: 'p1', kind: 'in' } });
    const pressed = iso(Date.now() - 30 * MIN);
    await run(() => holdPunch({ kind: 'in', clickedAt: pressed, tzOffsetMin: 420 }, (at) => punchDurable({ kind: 'in', tzOffsetMin: 420, clickedAt: at })));
    expect(timePunch.mock.calls[0][0].clicked_at).toBe(iso(Date.now()));
    expect(timeSelfPunch).not.toHaveBeenCalled();
  });
});

describe('a saved punch belongs to the person who pressed it', () => {
  afterEach(() => _setIdentity(undefined));
  it('the next person on a shared tablet neither sees it nor sends it, and it is there when they are back', async () => {
    _setIdentity({ email: 'ana@x.com' });
    timePunch.mockRejectedValue(netErr()); timeStatus.mockRejectedValue(netErr());
    await run(() => punchDurable({ kind: 'in', tzOffsetMin: 420, clickedAt: RECENT }));
    expect(readPending()).toMatchObject({ kind: 'in' });
    _setIdentity({ email: 'ben@x.com' });
    timeStatus.mockResolvedValue({ allowed: ['in'] });
    expect(await run(() => replayPending())).toBeNull();
    expect(readPending()).toBeNull();
    _setIdentity({ email: 'ana@x.com', actAs: 's1' });
    expect(readPending()).toBeNull();
    _setIdentity({ email: 'ana@x.com' });
    expect(readPending()).toMatchObject({ kind: 'in' });
    clearPending();
  });
});

it('a signal too weak to answer never holds the prompt back for long', async () => {
  timeStatus.mockImplementation(() => new Promise(() => {}));
  const p = signedIn();
  await vi.advanceTimersByTimeAsync(2500);
  expect(await p).toBe(true);
});

it('a saved punch the server holds back for its day message says which one, and goes in at its own time after', async () => {
  const at = iso(Date.now() - 3 * 60000);
  timePunch.mockRejectedValue(netErr()); timeStatus.mockRejectedValue(netErr());
  await run(() => punchDurable({ kind: 'in', tzOffsetMin: 420, clickedAt: at }));
  timeStatus.mockResolvedValue({ allowed: ['in'] });
  timePunch.mockReset().mockRejectedValueOnce(Object.assign(new Error('Post your Beginning of Day message before you clock in.'), { status: 409, detail: { code: 'bod_required' } }));
  expect(await run(() => replayPending())).toBeNull();
  expect(readPending()).toMatchObject({ kind: 'in', at, needs: 'bod' });
  expect(parkedText(readPending())).toMatch(/needs your Beginning of Day message/);
  timePunch.mockResolvedValue({ punch: { id: 'p1', at } });
  expect(await run(() => replayPending())).toMatchObject({ restored: true });
});
