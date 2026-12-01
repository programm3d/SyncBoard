// Pure board state logic: optimistic updates, reconciliation with server events, ordering.

export type Role = 'owner' | 'editor' | 'viewer';
export interface Card {
  _id: string; boardId: string; columnId: string; title: string; description: string; position: number;
  priority: 'low' | 'medium' | 'high'; assigneeId: string | null; labels: string[]; dueDate: string | null;
  createdBy: string; createdAt: string; updatedAt: string; version: number;
}
export interface Column { _id: string; boardId: string; name: string; position: number }
export interface Member { userId: string; name: string; role: Role }
export interface Activity { _id: string; actorName: string; action: string; meta: Record<string, unknown>; createdAt: string }

export interface Cards { byId: Record<string, Card>; deleted: Set<string> }

export const fromList = (list: Card[]): Cards => ({ byId: Object.fromEntries(list.map((c) => [c._id, c])), deleted: new Set() });

/** Apply a canonical server card unless we already hold a newer version or saw it deleted. Idempotent. */
export function applyServer(s: Cards, card: Card, operationId?: string): Cards {
  if (s.deleted.has(card._id)) return s;
  const cur = s.byId[card._id];
  if (cur && cur.version > card.version) return s;
  const byId = { ...s.byId, [card._id]: card };
  if (operationId) delete byId[tempId(operationId)]; // our optimistic create is now real
  return { ...s, byId };
}

export function applyDelete(s: Cards, cardId: string): Cards {
  const byId = { ...s.byId };
  delete byId[cardId];
  return { byId, deleted: new Set(s.deleted).add(cardId) };
}

/** Optimistic local change: keeps the old version so the server's canonical copy always wins. */
export const applyLocal = (s: Cards, card: Card): Cards => ({ ...s, byId: { ...s.byId, [card._id]: card } });

/** Undo an optimistic change, unless a newer canonical version already replaced it. */
export function rollback(s: Cards, prev: Card | null, optimisticId: string): Cards {
  const byId = { ...s.byId };
  if (!prev) delete byId[optimisticId]; // failed create: drop the temp card
  else if (s.deleted.has(prev._id) || (byId[prev._id]?.version ?? 0) > prev.version) return s;
  else byId[prev._id] = prev;
  return { ...s, byId };
}

export const tempId = (operationId: string) => `tmp-${operationId}`;

export const columnCards = (s: Cards, columnId: string) =>
  Object.values(s.byId).filter((c) => c.columnId === columnId).sort((a, b) => a.position - b.position);

/** Position key for dropping into `index` of an already-sorted list (the moved card excluded). */
export function positionAt(sorted: { position: number }[], index: number): number {
  const before = sorted[index - 1]?.position;
  const after = sorted[index]?.position;
  if (before === undefined && after === undefined) return 1000;
  if (before === undefined) return (after as number) - 1000;
  if (after === undefined) return before + 1000;
  return (before + after) / 2;
}

export const newOpId = (): string => crypto.randomUUID();
