// One sign-in for every open tab of the site in one browser, and none once they are all closed.
//
// Each tab keeps the token in its own sessionStorage, which the browser throws away with the
// tab. A tab that starts with no token asks the other open tabs of the same site over a
// BroadcastChannel (same origin only), and takes the newest answer; if nobody answers within
// a moment, it starts signed out. Signing out in one tab signs every tab out. A token the
// service refused (it ran out) is dropped by every tab that holds that same token.
//
// Nothing is kept anywhere that outlives the last tab: no localStorage, no cookie.

export interface TabChannel {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
}

export interface TokenStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

type Message =
  | { type: 'ask'; id: string }
  | { type: 'answer'; id: string; token: string; since: number }
  | { type: 'signed-out' }
  | { type: 'expired'; token: string };

export interface SharedToken {
  get(): string | null;
  /** Keeps a token got by signing in, here; other tabs get it when they ask. */
  set(token: string): void;
  /** Drops the token in this tab only, such as a department session the manager page will not use. */
  forget(): void;
  /** Drops the token in every tab, and tells each page so. */
  signOut(): void;
  /** The service refused this token: drops it here and in every tab that holds the same one. */
  expired(): void;
  /** Resolves once this tab has a token from another tab, or has waited long enough for one. */
  ready(): Promise<void>;
  /** Called when another tab signs out. */
  onSignedOut(listener: () => void): void;
}

export interface SharedTokenOptions {
  storage: TokenStorage;
  /** Null where the browser has no BroadcastChannel: the token then stays in its tab. */
  channel: TabChannel | null;
  key: string;
  /** How long a tab with no token waits for an answer before starting signed out. */
  askMs?: number;
  /** After the first answer, how long to wait for others, to take the newest sign-in. */
  graceMs?: number;
  now?: () => number;
  newId?: () => string;
}

export function sharedToken(options: SharedTokenOptions): SharedToken {
  const { storage, channel, key } = options;
  const askMs = options.askMs ?? 300;
  const graceMs = options.graceMs ?? 30;
  const now = options.now ?? (() => Date.now());
  const newId = options.newId ?? (() => Math.random().toString(36).slice(2));
  const sinceKey = `${key}.since`;
  const listeners: (() => void)[] = [];
  let asking: { id: string; answers: { token: string; since: number }[]; settle: () => void } | null = null;

  const get = () => storage.getItem(key);
  const keep = (token: string, since: number) => {
    storage.setItem(key, token);
    storage.setItem(sinceKey, String(since));
  };
  const forget = () => {
    storage.removeItem(key);
    storage.removeItem(sinceKey);
  };
  const post = (message: Message) => channel?.postMessage(message);

  channel?.addEventListener('message', ({ data }) => {
    const message = data as Message;
    if (!message || typeof message !== 'object') return;
    switch (message.type) {
      case 'ask': {
        const token = get();
        if (token) post({ type: 'answer', id: message.id, token, since: Number(storage.getItem(sinceKey) ?? 0) });
        break;
      }
      case 'answer':
        if (asking && message.id === asking.id && typeof message.token === 'string') {
          asking.answers.push({ token: message.token, since: Number(message.since) || 0 });
          if (asking.answers.length === 1) setTimeout(asking.settle, graceMs);
        }
        break;
      case 'signed-out':
        forget();
        for (const listener of listeners) listener();
        break;
      case 'expired':
        if (get() === message.token) forget();
        break;
    }
  });

  return {
    get,
    set: (token) => keep(token, now()),
    forget,
    signOut() {
      forget();
      post({ type: 'signed-out' });
    },
    expired() {
      const token = get();
      forget();
      if (token) post({ type: 'expired', token });
    },
    ready() {
      if (get() || !channel) return Promise.resolve();
      return new Promise<void>((resolve) => {
        let done = false;
        const id = newId();
        const settle = () => {
          if (done) return;
          done = true;
          const current = asking;
          asking = null;
          // A sign-in made in this tab while it waited wins over any answer.
          const newest = current?.answers.sort((a, b) => b.since - a.since)[0];
          if (newest && !get()) keep(newest.token, newest.since);
          resolve();
        };
        asking = { id, answers: [], settle };
        setTimeout(settle, askMs);
        post({ type: 'ask', id });
      });
    },
    onSignedOut(listener) {
      listeners.push(listener);
    },
  };
}
