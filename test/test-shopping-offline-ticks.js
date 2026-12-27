/**
 * Tests: ticking shopping items off without a connection
 * Modules: public/utils/shopping-outbox.ts, public/utils/shopping-ticks.ts,
 *          public/pages/shopping/ (toggleShoppingItem, loadItems, applyTickOutcomes)
 *
 * TWO PROMISES, and each case holds one of them: nothing gets lost without a word,
 * and a tick never overwrites what somebody else decided meanwhile. Driven are the
 * real functions against an api stand-in that plays the server (`server.items`).
 *
 * Run: node --loader ./test/test-browser-loader.mjs --test test/test-shopping-offline-ticks.js
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

/** The stand-ins of the browser: open on purpose, the page under test is typed itself. */
const g = /** @type {any} */ (globalThis);
const target = new EventTarget();
g.HTMLElement = class HTMLElement {};
g.customElements = { define() {}, get() { return undefined; } };
g.window = Object.assign(target, { matchMedia: () => ({ matches: false }), yuvomi: {} });
g.document = {
  getElementById: () => null,
  createElement: () => Object.assign(new g.HTMLElement(), {
    style: {}, setAttribute() {}, appendChild() {}, addEventListener() {},
    classList: { add() {}, remove() {}, toggle() {} },
  }),
  addEventListener() {},
  documentElement: { lang: 'en' },
};
/** @type {Map<string, string>} */
const data = new Map();
let storageBlocked = false;
g.localStorage = {
  getItem: (/** @type {string} */ k) => data.get(k) ?? null,
  setItem: (/** @type {string} */ k, /** @type {string} */ v) => { if (storageBlocked) throw new Error('blocked'); data.set(k, String(v)); },
  removeItem: (/** @type {string} */ k) => { data.delete(k); },
};

const { __test } = await import('../public/pages/shopping/index.ts');
const outbox = await import('../public/utils/shopping-outbox.ts');
const { sendWaitingTicks, TICKS_SENT_EVENT } = await import('../public/utils/shopping-ticks.ts');
const { markupOf } = await import('./lit-markup.js');

const ME = 7;
const container = { querySelector: () => null, querySelectorAll: () => [] };
const row = (over = {}) => ({ id: 10, list_id: 1, name: 'Milk', quantity: '1', notes: null, is_checked: 0, category: 'Sonstiges', sort_order: 0, ...over });

/** The server: its items, whether it answers, and what was written. */
/** @type {{ items: any[], down: any, writes: any[], fromCache: boolean }} */
let server;
/** @type {any[]} */
let toasts;
const failure = (/** @type {number} */ status, message = 'x') => Object.assign(new Error(message), { status });

beforeEach(() => {
  data.clear();
  storageBlocked = false;
  outbox.forgetWaitingTicks();
  server = { items: [row()], down: null, writes: [], fromCache: false };
  toasts = [];
  g.window.yuvomi.showToast = (/** @type {string} */ message, /** @type {string} */ tone) => toasts.push([message, tone]);
  __test.intents.clear();
  __test.pendingRemovals.clear();
  __test.resetLoadOrderForTest();
  Object.assign(__test.state, {
    items: [row()], lists: [{ id: 1, name: 'Shop', item_total: 1, item_checked: 0 }], categories: [],
    activeListId: 1, currentUserId: ME, listsError: null, itemsError: null,
  });
  g.__apiStub = {
    getWithSource: async () => {
      if (server.down && !server.fromCache) throw failure(server.down);
      return { data: { data: server.items.map((i) => ({ ...i })) }, fromCache: server.fromCache };
    },
    get: async () => ({ data: [] }),
    patch: async (/** @type {string} */ path, /** @type {any} */ body) => {
      if (server.down) throw failure(server.down === 'offline' ? 0 : server.down);
      server.writes.push([path, body]);
      const item = server.items.find((i) => path.endsWith(`/${i.id}`));
      if (item && 'is_checked' in body) item.is_checked = body.is_checked;
      return { data: item };
    },
  };
});

const shown = () => __test.checkedOf(__test.state.items[0]);
const counter = () => __test.state.lists[0].item_checked;
const offline = () => { server.down = 'offline'; };
const online = () => { server.down = null; };
const tapOffline = async (checked = 0) => { offline(); await __test.toggleShoppingItem(10, checked, container); };

test('without a connection the tick stays, waits, says so - and goes out later', async () => {
  await tapOffline();
  assert.equal(shown(), 1, 'the row stays ticked');
  assert.equal(counter(), 1);
  assert.deepEqual(toasts, [], 'nothing failed, so nothing is reported');
  assert.match(markupOf(__test.renderItem(__test.state.items[0])), /data-tick-waiting[\s\S]*shopping\.tickWaiting/);

  await sendWaitingTicks(ME);
  assert.equal(outbox.waitingTicks(ME).length, 1, 'still no connection: it keeps waiting');

  online();
  await sendWaitingTicks(ME);
  assert.deepEqual(server.writes, [['/shopping/items/10', { is_checked: 1 }]]);
  assert.equal(outbox.notedTicks(ME).length, 0);
  assert.doesNotMatch(markupOf(__test.renderItem(__test.state.items[0])), /data-tick-waiting/);
});

test('the tick is in the storage BEFORE the request goes out: a page the phone ends loses nothing', () => {
  g.__apiStub.patch = () => new Promise(() => {});
  __test.toggleShoppingItem(10, 0, container);
  const stored = JSON.parse(String(data.get('yuvomi:shopping:ticks')));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].value, 1);
  assert.equal(outbox.waitingTicks(ME).length, 0, 'but this page does not send it twice');
  assert.doesNotMatch(String(data.get('yuvomi:shopping:ticks')), /Milk/, 'no text of the list is kept');
});

test('an answered tick leaves nothing behind', async () => {
  await __test.toggleShoppingItem(10, 0, container);
  assert.equal(data.has('yuvomi:shopping:ticks'), false);
});

for (const status of [502, 503, 504]) {
  test(`a proxy in front of a server that is down (${status}) is no refusal`, async () => {
    server.down = status;
    await __test.toggleShoppingItem(10, 0, container);
    assert.equal(shown(), 1);
    assert.equal(outbox.waitingTicks(ME).length, 1);
  });
}

test('a refusal still rolls the row back and reports it', async () => {
  server.down = 403;
  await __test.toggleShoppingItem(10, 0, container);
  assert.equal(shown(), 0);
  assert.equal(counter(), 0);
  assert.equal(outbox.notedTicks(ME).length, 0);
  assert.equal(toasts.length, 1);
});

test('without storage the tick needs the server, as before', async () => {
  storageBlocked = true;
  await tapOffline();
  assert.equal(shown(), 0, 'a tick that could get lost is not shown as kept');
  assert.equal(toasts.length, 1);
});

test('a second tap replaces the waiting one: back to open writes nothing', async () => {
  await tapOffline(0);
  await tapOffline(1);
  assert.equal(shown(), 0);
  assert.equal(counter(), 0);
  assert.equal(outbox.waitingTicks(ME).length, 1);
  online();
  await sendWaitingTicks(ME);
  assert.deepEqual(server.writes, []);
});

test('after a restart without a connection the cached list shows the waiting tick, counted once', async () => {
  await tapOffline();
  // The page is built anew: nothing in memory, the list from the worker's cache.
  __test.intents.clear();
  __test.resetLoadOrderForTest();
  __test.state.items = [];
  __test.state.lists = [{ id: 1, name: 'Shop', item_total: 1, item_checked: 0 }];
  server.fromCache = true;
  await __test.loadItems(1);
  assert.equal(shown(), 1);
  assert.equal(counter(), 1);
  await __test.loadItems(1);
  assert.equal(counter(), 1, 'a second load does not count it again');
});

test('a fresh answer without the tick does not turn a waiting one back', async () => {
  // Ticked with a connection first: the server confirmed THAT tap, not the next.
  await __test.toggleShoppingItem(10, 0, container);
  await tapOffline(1);
  online();
  await __test.loadItems(1);
  assert.equal(shown(), 0, 'the later tap (open again) still stands');
  assert.equal(outbox.waitingTicks(ME).length, 1);
});

test('the offline cache decides nothing', async () => {
  await tapOffline();
  online();
  server.fromCache = true;
  server.items[0].is_checked = 1;
  await sendWaitingTicks(ME);
  assert.equal(outbox.waitingTicks(ME).length, 1);
});

test('conflict: somebody ticked it off as well - nothing to write, nothing to say', async () => {
  await tapOffline();
  online();
  server.items[0].is_checked = 1;
  await sendWaitingTicks(ME);
  assert.deepEqual(server.writes, []);
  assert.deepEqual(toasts, []);
  assert.equal(outbox.notedTicks(ME).length, 0);
});

for (const [what, change] of [['name', { name: 'Oat milk' }], ['quantity', { quantity: '3' }], ['note', { notes: 'lactose-free' }]]) {
  test(`conflict: the ${what} changed meanwhile - not written, and told by name`, async () => {
    await tapOffline();
    online();
    Object.assign(server.items[0], change);
    await sendWaitingTicks(ME);
    assert.deepEqual(server.writes, [], 'the changed item stays open');
    assert.equal(toasts.length, 1);
    assert.match(toasts[0][0], new RegExp(`ticksNotSaved.*${server.items[0].name}`));
    assert.equal(outbox.notedTicks(ME).length, 0, 'told once');
  });
}

test('moving the item in the list is no conflict', async () => {
  await tapOffline();
  online();
  Object.assign(server.items[0], { sort_order: 9, updated_at: '2026-12-27T10:00:00Z' });
  await sendWaitingTicks(ME);
  assert.equal(server.writes.length, 1);
});

test('conflict: the item is gone - told, not written', async () => {
  await tapOffline();
  online();
  server.items = [];
  await sendWaitingTicks(ME);
  assert.deepEqual(server.writes, []);
  assert.match(toasts[0][0], /tickItemGone/);
});

test('conflict: the whole list is gone (404) - told', async () => {
  await tapOffline();
  server.down = 404;
  await sendWaitingTicks(ME);
  assert.match(toasts[0][0], /tickItemGone/);
  assert.equal(outbox.notedTicks(ME).length, 0);
});

test('a tick from more than a day ago is told, not written', async () => {
  await tapOffline();
  const [old] = JSON.parse(String(data.get('yuvomi:shopping:ticks')));
  data.set('yuvomi:shopping:ticks', JSON.stringify([{ ...old, at: Date.now() - 25 * 60 * 60 * 1000 }]));
  online();
  await sendWaitingTicks(ME);
  assert.deepEqual(server.writes, []);
  assert.match(toasts[0][0], /ticksNotSaved/);
});

test('slowed down or cut off while sending: the rest waits for the next run', async () => {
  await tapOffline();
  online();
  const { patch } = g.__apiStub;
  for (const status of [429, 0, 401]) {
    g.__apiStub.patch = async () => { throw failure(status); };
    await sendWaitingTicks(ME);
    assert.equal(outbox.waitingTicks(ME).length, 1, `${status}`);
  }
  assert.deepEqual(toasts, []);
  g.__apiStub.patch = patch;
  await sendWaitingTicks(ME);
  assert.equal(server.writes.length, 1);
});

test('a tap while the run is reading the list wins over the older one', async () => {
  await tapOffline();
  online();
  let release = () => {};
  const gate = new Promise((/** @type {(v?: any) => void} */ resolve) => { release = resolve; });
  const { getWithSource } = g.__apiStub;
  g.__apiStub.getWithSource = async (/** @type {any[]} */ ...a) => { await gate; return getWithSource(...a); };
  const run = sendWaitingTicks(ME);
  await __test.toggleShoppingItem(10, 1, container);
  release();
  await run;
  assert.deepEqual(server.writes, [['/shopping/items/10', { is_checked: 0 }]]);
  assert.equal(shown(), 0);
});

test('the page takes over what the run decided', async () => {
  /** @type {any[]} */
  const decided = [];
  window.addEventListener(TICKS_SENT_EVENT, (/** @type {any} */ e) => { decided.push(...e.detail); __test.applyTickOutcomes(container, e.detail); }, { once: true });
  await tapOffline();
  online();
  server.items[0].quantity = '3';
  await sendWaitingTicks(ME);
  assert.deepEqual(decided, [{ item: 10, value: 1, saved: false }]);
  assert.equal(shown(), 0, 'open again, as the server has it');
  assert.equal(counter(), 0);
  assert.equal(__test.intents.size, 0);
});

test('an expired session keeps the ticks for the same user', async () => {
  server.down = 401;
  await __test.toggleShoppingItem(10, 0, container);
  assert.equal(outbox.waitingTicks(ME).length, 1);
});

test('another user on the device neither sees nor sends them', async () => {
  await tapOffline();
  online();
  __test.state.currentUserId = 8;
  __test.dropWaitingIntents();
  assert.equal(__test.intents.size, 0);
  await sendWaitingTicks(8);
  assert.deepEqual(server.writes, []);
  assert.equal(outbox.notedTicks(ME).length, 0);
});
