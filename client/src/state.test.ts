import { describe, expect, it } from 'vitest';
import { type Card, applyDelete, applyLocal, applyServer, fromList, positionAt, rollback, tempId } from './state';

const card = (o: Partial<Card> = {}): Card => ({
  _id: 'c1', boardId: 'b', columnId: 'col1', title: 'T', description: '', position: 1000, priority: 'medium',
  assigneeId: null, labels: [], dueDate: null, createdBy: 'u', createdAt: '', updatedAt: '', version: 1, ...o,
});

describe('reconciliation', () => {
  it('server copy replaces optimistic state and duplicates are idempotent', () => {
    let s = fromList([card()]);
    s = applyLocal(s, card({ columnId: 'col2' })); // optimistic move, still version 1
    const canonical = card({ columnId: 'col2', version: 2 });
    s = applyServer(s, canonical); // ack
    s = applyServer(s, canonical); // broadcast of the same op
    expect(s.byId.c1).toEqual(canonical);
    s = applyServer(s, card({ version: 1 })); // late, older event is ignored
    expect(s.byId.c1.version).toBe(2);
  });

  it('rolls back failures unless a newer version already arrived', () => {
    const prev = card();
    let s = applyLocal(fromList([prev]), card({ title: 'mine' }));
    expect(rollback(s, prev, 'c1').byId.c1.title).toBe('T');
    s = applyServer(s, card({ title: 'theirs', version: 2 }));
    expect(rollback(s, prev, 'c1').byId.c1.title).toBe('theirs');
  });

  it('replaces a temp card on create and drops it on failure', () => {
    const s = applyLocal(fromList([]), card({ _id: tempId('op1') }));
    expect(Object.keys(applyServer(s, card({ _id: 'real' }), 'op1').byId)).toEqual(['real']);
    expect(rollback(s, null, tempId('op1')).byId).toEqual({});
  });

  it('never resurrects deleted cards', () => {
    const s = applyDelete(fromList([card()]), 'c1');
    expect(applyServer(s, card({ version: 5 })).byId).toEqual({});
  });
});

describe('positionAt', () => {
  const list = [{ position: 1000 }, { position: 2000 }];
  it('computes keys at the start, middle, end and in empty columns', () => {
    expect(positionAt([], 0)).toBe(1000);
    expect(positionAt(list, 0)).toBe(0);
    expect(positionAt(list, 1)).toBe(1500);
    expect(positionAt(list, 2)).toBe(3000);
  });
});
