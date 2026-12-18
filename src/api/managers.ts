// Who the records managers are, and who else gets every deposit notice.
//
// The stored list is the only authority. The `ManagerEmails` install setting is a seed: it
// fills the list only while the list is empty (a new install, or the first run after this
// list was added), so the managers of the day carry over with no data step. After that,
// managers add and remove each other on the page; nobody can remove themselves or the last
// manager. If every listed manager is gone, the AWS administrator sets `ManagerRecovery`,
// which replaces the list once with the addresses it names (see `ensureList`).
//
// Index items (none is ever deleted: a removed address keeps its item, marked removed)
//   managers / manager#<address>         a records manager
//   managers / notice#<address>          an address that gets every deposit notice, with no rights
//   managers / seeded                    written once, when the list was filled from the seed
//   managers / recovery#<hash>           written once for each recovery list applied

import { createHash } from 'node:crypto';
import { recordChange, requireManager } from './admin';
import { cleanDomain, inDomain } from '../shared/email';
import { ApiError, type Deps, type IndexItem, type MailState, type Session } from './ports';

type Kind = 'manager' | 'notice';

export interface AddressItem extends IndexItem {
  kind: 'manager' | 'notice-address';
  email: string;
  /** 'install' for the seed, 'recovery' for the recovery setting, 'page' for one added on the page. */
  from: 'install' | 'recovery' | 'page';
  addedBy: string;
  addedAt: string;
  removedBy: string | null;
  removedAt: string | null;
}

export interface AddressView {
  email: string;
  from: AddressItem['from'];
  addedBy: string;
  addedAt: string;
  /** The person looking, for a manager. */
  you?: boolean;
  /** Only while the email service is in its sandbox: whether this address can be sent email yet. */
  mail?: MailState;
}

export interface ManagersView {
  managers: AddressView[];
  notices: AddressView[];
  /** True while only confirmed addresses can be sent email; null when that could not be checked. */
  sandbox: boolean | null;
}

const PK = 'managers';
const skOf = (kind: Kind, email: string) => `${kind}#${email}`;
const itemKind = (kind: Kind): AddressItem['kind'] => (kind === 'manager' ? 'manager' : 'notice-address');
const clean = (email: string) => email.trim().toLowerCase();
const INSTALL: Session = { role: 'manager', name: 'Install settings', email: 'install settings', verified: true };

/** For each set of dependencies, the recovery list last applied, so the checks run once per container. */
const ensured = new WeakMap<Deps, string>();

function item(kind: Kind, email: string, from: AddressItem['from'], by: string, at: string): AddressItem {
  return { pk: PK, sk: skOf(kind, email), kind: itemKind(kind), email, from, addedBy: by, addedAt: at, removedBy: null, removedAt: null };
}

async function stored(deps: Deps, kind: Kind): Promise<AddressItem[]> {
  return (await deps.index.query(PK, `${kind}#`)) as AddressItem[];
}

const active = (items: AddressItem[]) => items.filter((i) => i.removedAt === null);

/**
 * Fills the list from the seed while it is empty, and applies the recovery setting once for
 * each different list it holds. Both write an audit entry. Neither can be set off from the
 * page: only by the install settings.
 */
export async function ensureList(deps: Deps): Promise<void> {
  const recovery = [...new Set(deps.config.managerRecovery.map(clean).filter(Boolean))].sort();
  const signature = recovery.join(',');
  if (ensured.get(deps) === signature) return;
  const at = deps.clock.now().toISOString();

  const managers = await stored(deps, 'manager');
  if (managers.length === 0) {
    const seed = [...new Set(deps.config.managerEmails.map(clean).filter(Boolean))];
    // The seed is what the install settings already said, so it is noted in the index (the
    // `seeded` item, and each address marked 'install') rather than in the change log.
    for (const email of seed) await deps.index.put(item('manager', email, 'install', 'install settings', at));
    await deps.index.putIfAbsent({ pk: PK, sk: 'seeded', kind: 'manager', at, addresses: seed });
  }

  if (recovery.length > 0) {
    const hash = createHash('sha256').update(signature).digest('hex').slice(0, 32);
    if (await deps.index.putIfAbsent({ pk: PK, sk: `recovery#${hash}`, kind: 'manager', at, addresses: recovery })) {
      const now = await stored(deps, 'manager');
      const removed: string[] = [];
      for (const m of active(now)) {
        if (recovery.includes(m.email)) continue;
        await deps.index.put({ ...m, removedBy: 'recovery setting', removedAt: at });
        removed.push(m.email);
      }
      for (const email of recovery) {
        const existing = now.find((m) => m.email === email);
        if (!existing || existing.removedAt !== null) await deps.index.put(item('manager', email, 'recovery', 'recovery setting', at));
      }
      await recordChange(deps, INSTALL, 'managers.recovered', { addresses: recovery, removed });
    }
  }
  ensured.set(deps, signature);
}

/** Whether an address is a records manager now. One read of the index once the list is in place. */
export async function isManager(deps: Deps, email: string): Promise<boolean> {
  await ensureList(deps);
  const found = (await deps.index.get(PK, skOf('manager', clean(email)))) as AddressItem | null;
  return found !== null && found.removedAt === null;
}

/** The records managers now, with how each came to be one. For the list of people (people.ts). */
export async function activeManagers(deps: Deps): Promise<AddressItem[]> {
  await ensureList(deps);
  return active(await stored(deps, 'manager'));
}

/** Every address a deposit notice goes to besides the sender and the liaison: managers and notice addresses. */
export async function noticeAddresses(deps: Deps): Promise<string[]> {
  await ensureList(deps);
  const [managers, notices] = await Promise.all([stored(deps, 'manager'), stored(deps, 'notice')]);
  return [...active(managers), ...active(notices)].map((i) => i.email);
}

async function mailState(deps: Deps, email: string): Promise<MailState> {
  try {
    return await deps.mailCheck.state(email);
  } catch (error) {
    console.error('Could not check whether an address can receive email', error);
    return 'unknown';
  }
}

export async function listManagers(deps: Deps, who: Session): Promise<ManagersView> {
  requireManager(who);
  await ensureList(deps);
  const [managers, notices] = await Promise.all([stored(deps, 'manager'), stored(deps, 'notice')]);
  let sandbox: boolean | null;
  try {
    sandbox = await deps.mailCheck.sandboxed();
  } catch (error) {
    console.error('Could not check whether email can go to any address', error);
    sandbox = null;
  }
  const view = async (i: AddressItem, you?: boolean): Promise<AddressView> => ({
    email: i.email,
    from: i.from,
    addedBy: i.addedBy,
    addedAt: i.addedAt,
    ...(you === undefined ? {} : { you }),
    ...(sandbox === true ? { mail: await mailState(deps, i.email) } : sandbox === null ? { mail: 'unknown' as const } : {}),
  });
  return {
    managers: await Promise.all(active(managers).map((m) => view(m, m.email === clean(who.email)))),
    notices: await Promise.all(active(notices).map((n) => view(n))),
    sandbox,
  };
}

/** In the sandbox, asks for the confirmation link to be sent to a new address. Never fails the add. */
async function askIfNeeded(deps: Deps, email: string): Promise<void> {
  try {
    if ((await deps.mailCheck.sandboxed()) !== true) return;
    if ((await deps.mailCheck.state(email)) === 'can-receive') return;
    await deps.mailCheck.askToConfirm(email, false);
  } catch (error) {
    console.error('Could not ask for a confirmation link', error);
  }
}

const WORDS: Record<Kind, { one: string; added: string; removed: string }> = {
  manager: { one: 'records manager', added: 'manager.added', removed: 'manager.removed' },
  notice: { one: 'address for deposit notices', added: 'notice.added', removed: 'notice.removed' },
};

export async function addAddress(deps: Deps, who: Session, kind: Kind, address: string): Promise<void> {
  requireManager(who);
  await ensureList(deps);
  const email = clean(address);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new ApiError(400, 'Enter an email address, like name@example.edu.');
  const domain = cleanDomain(deps.config.allowedEmailDomain);
  if (kind === 'manager' && domain && !inDomain(email, domain)) {
    throw new ApiError(400, `A records manager must use an email address at ${domain}.`);
  }
  const existing = (await deps.index.get(PK, skOf(kind, email))) as AddressItem | null;
  if (existing && existing.removedAt === null) throw new ApiError(409, `${email} is already on the list.`);
  const at = deps.clock.now().toISOString();
  await deps.index.put(item(kind, email, 'page', who.email, at));
  await recordChange(deps, who, WORDS[kind].added, { email });
  await askIfNeeded(deps, email);
}

export async function removeAddress(deps: Deps, who: Session, kind: Kind, address: string): Promise<void> {
  requireManager(who);
  await ensureList(deps);
  const email = clean(address);
  const existing = (await deps.index.get(PK, skOf(kind, email))) as AddressItem | null;
  if (!existing || existing.removedAt !== null) throw new ApiError(404, `${email} is not on the list.`);
  if (kind === 'manager') {
    if (email === clean(who.email)) throw new ApiError(400, 'You cannot remove yourself. Ask another records manager to do it.');
    if (active(await stored(deps, 'manager')).length <= 1) {
      throw new ApiError(409, 'This is the last records manager, so they cannot be removed. Add another first.');
    }
  }
  await deps.index.put({ ...existing, removedBy: who.email, removedAt: deps.clock.now().toISOString() });
  await recordChange(deps, who, WORDS[kind].removed, { email, from: existing.from });
}

/** Sends the confirmation link again to an address on either list. */
export async function sendLinkAgain(deps: Deps, who: Session, address: string): Promise<void> {
  requireManager(who);
  const email = clean(address);
  const listed = await Promise.all((['manager', 'notice'] as const).map((k) => deps.index.get(PK, skOf(k, email))));
  if (!listed.some((i) => i !== null && i.removedAt === null)) throw new ApiError(404, `${email} is not on either list.`);
  try {
    await deps.mailCheck.askToConfirm(email, true);
  } catch (error) {
    console.error('Could not send the confirmation link again', error);
    throw new ApiError(502, 'The link could not be sent. Try again in a minute.');
  }
}
