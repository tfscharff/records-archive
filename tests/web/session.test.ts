import { describe, expect, it } from 'vitest';
import { sharedToken, type TabChannel, type TokenStorage } from '../../src/web/session';

/** Stands in for BroadcastChannel: delivers later, to every other tab on the same hub, never to the sender. */
class Hub {
  private readonly tabs: { listener: (event: { data: unknown }) => void }[] = [];
  channel(): TabChannel {
    const me = { listener: (_event: { data: unknown }) => {} };
    this.tabs.push(me);
    return {
      postMessage: (message) => {
        const copy = structuredClone(message);
        for (const tab of this.tabs) if (tab !== me) setTimeout(() => tab.listener({ data: copy }), 1);
      },
      addEventListener: (_type, listener) => {
        me.listener = listener;
      },
    };
  }
}

/** sessionStorage for one tab. */
function storage(): TokenStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) };
}

const KEY = 'records-archive.token';
const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

function tab(hub: Hub, clock = { t: 1000 }, askMs = 60) {
  return sharedToken({ storage: storage(), channel: hub.channel(), key: KEY, askMs, graceMs: 10, now: () => clock.t });
}

describe('sharedToken', () => {
  it('gives a new tab the sign-in another open tab holds', async () => {
    const hub = new Hub();
    const first = tab(hub);
    first.set('token-a');
    const second = tab(hub);
    const started = Date.now();
    await second.ready();
    expect(second.get()).toBe('token-a');
    expect(Date.now() - started).toBeLessThan(60); // an answer ends the wait early
  });

  it('starts a first tab signed out once nobody answers, promptly', async () => {
    const hub = new Hub();
    const lone = tab(hub);
    const started = Date.now();
    await lone.ready();
    expect(lone.get()).toBeNull();
    expect(Date.now() - started).toBeLessThan(500);
    // With no channel at all (an old browser) it does not wait.
    const alone = sharedToken({ storage: storage(), channel: null, key: KEY });
    await alone.ready();
    expect(alone.get()).toBeNull();
  });

  it('takes the newest sign-in when two tabs answer', async () => {
    const hub = new Hub();
    const clock = { t: 1000 };
    const older = tab(hub, clock);
    older.set('department-token');
    clock.t = 5000;
    const newer = tab(hub, clock);
    newer.set('manager-token');
    const third = tab(hub, clock);
    await third.ready();
    expect(third.get()).toBe('manager-token');
  });

  it('signs every tab out when one signs out, and tells each page', async () => {
    const hub = new Hub();
    const a = tab(hub);
    a.set('token-a');
    const b = tab(hub);
    await b.ready();
    let told = 0;
    a.onSignedOut(() => told++);
    b.signOut();
    await settle();
    expect(a.get()).toBeNull();
    expect(b.get()).toBeNull();
    expect(told).toBe(1);
    // A new tab now finds nobody signed in.
    const c = tab(hub);
    await c.ready();
    expect(c.get()).toBeNull();
  });

  it('drops a refused token in every tab that holds it, and only that token', async () => {
    const hub = new Hub();
    const clock = { t: 1000 };
    const a = tab(hub, clock);
    a.set('old-token');
    const b = tab(hub, clock);
    await b.ready();
    const other = tab(hub, clock);
    other.set('someone-else');
    let told = 0;
    a.onSignedOut(() => told++);
    b.expired();
    await settle();
    expect(b.get()).toBeNull();
    expect(a.get()).toBeNull();
    expect(other.get()).toBe('someone-else');
    expect(told).toBe(0); // the page finds out on its next call
  });

  it('sets a token aside in one tab without signing the others out', async () => {
    const hub = new Hub();
    const a = tab(hub);
    a.set('department-token');
    const b = tab(hub);
    await b.ready();
    b.forget();
    await settle();
    expect(b.get()).toBeNull();
    expect(a.get()).toBe('department-token');
  });

  it('keeps a sign-in made while it was asking', async () => {
    const hub = new Hub();
    const a = tab(hub);
    a.set('from-another-tab');
    const b = tab(hub);
    const waiting = b.ready();
    b.set('signed-in-here');
    await waiting;
    expect(b.get()).toBe('signed-in-here');
  });
});
