/**
 * Module: Shopping ticks waiting for a connection (storage)
 * Purpose: Ticking an item off (or back) is the one write that works without the
 *          server: the shop has no signal exactly where the list is needed. Every
 *          tick is written here BEFORE its request goes out and leaves once the
 *          server has answered - so a request that never gets an answer, or a page
 *          the phone ends meanwhile, loses nothing. What is left is sent by
 *          utils/shopping-ticks.ts.
 * Dependencies: none (api.ts imports this, so it must not import api.ts)
 *
 * WHAT AN ENTRY HOLDS: ids, the wanted state, when, by whom, and a fingerprint of
 * what the row showed (name, quantity, note). No text of the list and no token: the
 * cached lists are deleted with the session, and this must not keep a copy.
 *
 * WHOSE ENTRY IT IS: the user's who tapped. A sign-out deletes them all
 * (`forgetWaitingTicks`, api.ts). A session that EXPIRED keeps them for the same
 * user - nobody chose to discard them -, and another user signing in on the
 * device drops them (`dropForeignTicks`).
 */

const KEY = 'yuvomi:shopping:ticks';

export interface WaitingTick {
  /** One tap: an answer settles its own entry, never the one of a later tap. */
  id: string;
  item: number;
  list: number;
  value: 0 | 1;
  /** `itemFingerprint` of the row the user tapped. */
  seen: string;
  /** Tapped at (ms since the epoch). */
  at: number;
  user: number;
}

/** Taps whose request is on its way from this document. */
const sending = new Set<string>();

function isTick(entry: unknown): entry is WaitingTick {
  const e = entry as WaitingTick | null;
  return Boolean(e) && typeof e!.id === 'string' && Number.isInteger(e!.item) && Number.isInteger(e!.list)
    && (e!.value === 0 || e!.value === 1) && typeof e!.seen === 'string' && Number.isFinite(e!.at) && Number.isInteger(e!.user);
}

// Every row asks while it is drawn; the text is parsed once per change.
let lastRaw: string | null = null;
let lastList: WaitingTick[] = [];

function readAll(): WaitingTick[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === lastRaw) return lastList;
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    lastList = Array.isArray(parsed) ? parsed.filter(isTick) : [];
    lastRaw = raw;
    return lastList;
  } catch {
    return [];
  }
}

/** @returns whether the storage took it */
function writeAll(list: WaitingTick[]): boolean {
  try {
    if (list.length) localStorage.setItem(KEY, JSON.stringify(list));
    else localStorage.removeItem(KEY);
    return true;
  } catch {
    return false;
  }
}

/** What the row says about the item. If it differs later, the tick meant something else. */
export function itemFingerprint(item: { name?: unknown; quantity?: unknown; notes?: unknown }): string {
  const text = JSON.stringify([item.name ?? '', item.quantity ?? '', item.notes ?? '']);
  // cyrb53: short, synchronous (crypto.subtle needs HTTPS), and no secret to keep.
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

/**
 * Notes a tick whose request goes out now, in place of an earlier one of the item.
 * Null when the storage refuses or nobody is signed in: then the tick needs the server.
 */
export function noteTick(tick: Omit<WaitingTick, 'id' | 'user'> & { user: number | null }): WaitingTick | null {
  if (tick.user === null) return null;
  const entry: WaitingTick = {
    ...tick,
    user: tick.user,
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
  };
  if (!writeAll([...readAll().filter((e) => e.item !== entry.item || e.user !== entry.user), entry])) return null;
  sending.add(entry.id);
  return entry;
}

/** The request of a waiting tick goes out (again). */
export function markSending(tick: WaitingTick): void {
  sending.add(tick.id);
}

/** No answer: the tick stays and waits. */
export function keepTick(tick: WaitingTick): void {
  sending.delete(tick.id);
}

/** The tick is decided: its entry goes, a later tap's stays. */
export function removeTick(tick: WaitingTick): void {
  sending.delete(tick.id);
  const list = readAll();
  if (list.some((e) => e.id === tick.id)) writeAll(list.filter((e) => e.id !== tick.id));
}

/** The item is gone, or its state was written another way: nothing waits for it. */
export function removeTickOf(item: number, user: number | null): void {
  const list = readAll();
  if (list.some((e) => e.item === item && e.user === user)) writeAll(list.filter((e) => e.item !== item || e.user !== user));
}

/** The user's entries, those on their way included. */
export function notedTicks(user: number | null): WaitingTick[] {
  return user === null ? [] : readAll().filter((e) => e.user === user);
}

/** The user's entries nobody is sending. */
export function waitingTicks(user: number | null): WaitingTick[] {
  return notedTicks(user).filter((e) => !sending.has(e.id));
}

export function isTickWaiting(item: number, user: number | null): boolean {
  return waitingTicks(user).some((e) => e.item === item);
}

/** Entries of another user on this device: dropped. */
export function dropForeignTicks(user: number | null): void {
  if (user === null) return;
  const list = readAll();
  if (list.some((e) => e.user !== user)) writeAll(list.filter((e) => e.user === user));
}

/** At a sign-out. */
export function forgetWaitingTicks(): void {
  sending.clear();
  writeAll([]);
}

/**
 * No answer from Yuvomi: no connection (0), or a proxy in front of a server that is
 * down or restarting. Anything else is an answer, and a refusal is one.
 */
export function isUnanswered(err: unknown): boolean {
  return [0, 502, 503, 504].includes((err as { status?: number } | null)?.status as number);
}
