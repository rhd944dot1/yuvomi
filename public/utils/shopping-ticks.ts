/**
 * Module: Sending the shopping ticks that waited for a connection
 * Purpose: Takes what utils/shopping-outbox.ts holds, compares it with the list as
 *          the server has it NOW, and writes only what still fits. Not tied to the
 *          shopping page: whoever comes home and opens the overview has sent the
 *          ticks as well (shell/router/offline.ts starts it).
 * Dependencies: /api.js, utils/shopping-outbox.ts
 *
 * THE RULE, per tick, against a fresh answer (never one from the offline cache):
 *   - the item already has the wanted state   -> done, nothing to write
 *   - name, quantity and note are as tapped    -> written
 *   - one of them changed, or the tick is older than a day -> NOT written, and told
 *     by name: "Bread" ticked off is not "Bread, 3 pieces"
 *   - the item is no longer on the list        -> nothing to write to, and told
 * A tick sets a state and does not toggle, so sending one twice (two tabs, an answer
 * that got lost) is the same as sending it once.
 */

import { api } from '/api.js';
import { t } from '/i18n.js';
import { showToast } from '/utils/toast-show.ts';
import {
  dropForeignTicks, isUnanswered, itemFingerprint, keepTick, markSending, notedTicks, removeTick, waitingTicks,
} from '/utils/shopping-outbox.ts';
import type { WaitingTick } from '/utils/shopping-outbox.ts';

/** The list of the next shopping trip is another one: older ticks are only told. */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Fired on window with `detail: TickOutcome[]` once ticks were decided. */
export const TICKS_SENT_EVENT = 'yuvomi:shopping-ticks-sent';

export interface TickOutcome {
  item: number;
  value: 0 | 1;
  /** Whether the server has the wanted state now. */
  saved: boolean;
}

type ListRow = { id: number; name: string; quantity?: string | null; notes?: string | null; is_checked: number | boolean };

let running: Promise<void> | null = null;

/** Sends the user's waiting ticks. One run at a time; without any it asks nothing. */
export function sendWaitingTicks(user: number | null): Promise<void> {
  dropForeignTicks(user);
  if (running) return running;
  if (!waitingTicks(user).length) return Promise.resolve();
  running = run(user).finally(() => { running = null; });
  return running;
}

async function run(user: number | null): Promise<void> {
  const outcomes: TickOutcome[] = [];
  const refused: string[] = [];
  let gone = false;
  const decide = (tick: WaitingTick, saved: boolean) => {
    removeTick(tick);
    outcomes.push({ item: tick.item, value: tick.value, saved });
  };

  try {
    for (const list of new Set(waitingTicks(user).map((e) => e.list))) {
      let rows: ListRow[];
      try {
        const { data, fromCache } = await api.getWithSource(`/shopping/${list}/items`);
        if (fromCache || !Array.isArray(data?.data)) return;
        rows = data.data;
      } catch (err) {
        // Only the server's word that the list is gone decides anything.
        if ((err as { status?: number }).status !== 404) return;
        rows = [];
      }
      // Asked again for each: the user may have tapped the row meanwhile.
      for (const tick of waitingTicks(user).filter((e) => e.list === list)) {
        if (!waitingTicks(user).some((e) => e.id === tick.id)) continue;
        const row = rows.find((r) => r.id === tick.item);
        if (!row) { gone = true; decide(tick, false); continue; }
        if (Number(row.is_checked) === tick.value) { decide(tick, true); continue; }
        const age = Date.now() - tick.at;
        if (age < 0 || age > MAX_AGE_MS || itemFingerprint(row) !== tick.seen) {
          refused.push(row.name);
          decide(tick, false);
          continue;
        }
        markSending(tick);
        try {
          await api.patch(`/shopping/items/${tick.item}`, { is_checked: tick.value });
          decide(tick, true);
        } catch (err) {
          // Not answered, signed out or slowed down: it waits for the next run.
          if (isUnanswered(err) || [401, 429].includes((err as { status?: number }).status as number)) {
            keepTick(tick);
            return;
          }
          refused.push(row.name);
          decide(tick, false);
        }
      }
    }
  } finally {
    // A later tap on the same row speaks for itself.
    const open = new Set(notedTicks(user).map((e) => e.item));
    const told = outcomes.filter((o) => !open.has(o.item));
    if (told.length) window.dispatchEvent(new CustomEvent<TickOutcome[]>(TICKS_SENT_EVENT, { detail: told }));
    if (refused.length) showToast(t('shopping.ticksNotSaved', { names: refused.join(', ') }), 'warning');
    if (gone) showToast(t('shopping.tickItemGone'), 'warning');
  }
}
