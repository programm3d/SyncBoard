import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auth, boot, emit, newUser, next, socketFor } from './helpers.js';

let s: Awaited<ReturnType<typeof boot>>;
beforeAll(async () => {
  s = await boot('syncboard_test_socket', { presenceTimeoutMs: 2000 });
});
afterAll(() => s.close());

async function setup() {
  const owner = await newUser(s.api, 'Owner');
  const editor = await newUser(s.api, 'Editor');
  const viewer = await newUser(s.api, 'Viewer');
  const board = (await s.api.post('/api/boards').set(auth(owner.token)).send({ name: 'B' })).body;
  for (const [u, role] of [[editor, 'editor'], [viewer, 'viewer']] as const)
    await s.api.post(`/api/boards/${board._id}/members`).set(auth(owner.token)).send({ email: u.email, role }).expect(201);
  const columns = (await s.api.get(`/api/boards/${board._id}`).set(auth(owner.token))).body.columns as { _id: string }[];
  return { owner, editor, viewer, boardId: board._id as string, columns };
}

describe('socket auth and rooms', () => {
  it('rejects bad tokens and non-member joins', async () => {
    await expect(socketFor(s.url, 'bad')).rejects.toThrow(/Invalid or expired token/);
    const { boardId } = await setup();
    const outsider = await newUser(s.api, 'Out');
    const sock = await socketFor(s.url, outsider.token);
    expect(await emit(sock, 'board:join', { boardId })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await emit(sock, 'board:join', { boardId: 'x' })).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    sock.close();
  });

  it('rejects viewer mutations over sockets', async () => {
    const { viewer, boardId, columns } = await setup();
    const sock = await socketFor(s.url, viewer.token);
    await emit(sock, 'board:join', { boardId });
    const r = await emit(sock, 'card:create', { boardId, operationId: 'v1', card: { columnId: columns[0]._id, title: 'x' } });
    expect(r).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    sock.close();
  });
});

describe('live sync', () => {
  it('delivers create/update/move/delete and activity to other clients', async () => {
    const { owner, editor, boardId, columns } = await setup();
    const a = await socketFor(s.url, editor.token);
    const b = await socketFor(s.url, owner.token);
    await emit(a, 'board:join', { boardId });
    await emit(b, 'board:join', { boardId });

    const created = next(b, 'card:changed');
    const activity = next(b, 'activity:new', (x) => x.action === 'card.created');
    const r = await emit(a, 'card:create', { boardId, operationId: 'op-c', card: { columnId: columns[0]._id, title: 'Live' } });
    expect(r.ok).toBe(true);
    expect(await created).toMatchObject({ type: 'created', operationId: 'op-c', card: { title: 'Live', version: 1 } });
    expect(await activity).toMatchObject({ actorName: 'Editor', meta: { title: 'Live' } });

    const cardId = r.data._id;
    const moved = next(b, 'card:changed', (x) => x.type === 'moved');
    await emit(a, 'card:move', { cardId, expectedVersion: 1, operationId: 'op-m', columnId: columns[3]._id });
    expect(await moved).toMatchObject({ card: { columnId: columns[3]._id, version: 2 } });

    const deleted = next(b, 'card:changed', (x) => x.type === 'deleted');
    expect((await emit(a, 'card:delete', { cardId, expectedVersion: 2, operationId: 'op-d' })).ok).toBe(true);
    expect(await deleted).toMatchObject({ cardId });
    a.close();
    b.close();
  });

  it('accepts exactly one of two simultaneous writes at the same version', async () => {
    const { owner, editor, boardId, columns } = await setup();
    const a = await socketFor(s.url, editor.token);
    const b = await socketFor(s.url, owner.token);
    await Promise.all([emit(a, 'board:join', { boardId }), emit(b, 'board:join', { boardId })]);
    const card = (await emit(a, 'card:create', { boardId, card: { columnId: columns[0]._id, title: 'Race' } })).data;
    const [ra, rb] = await Promise.all([
      emit(a, 'card:update', { cardId: card._id, expectedVersion: 1, operationId: 'ra', changes: { title: 'A wins' } }),
      emit(b, 'card:move', { cardId: card._id, expectedVersion: 1, operationId: 'rb', columnId: columns[1]._id }),
    ]);
    expect([ra.ok, rb.ok].sort()).toEqual([false, true]);
    const loser = ra.ok ? rb : ra;
    expect(loser.error).toMatchObject({ code: 'CONFLICT', card: { version: 2 } });
    const final = (await s.api.get(`/api/boards/${boardId}`).set(auth(owner.token))).body.cards[0];
    expect(final.version).toBe(2);
    a.close();
    b.close();
  });

  it('applies a duplicate operation once and broadcasts once', async () => {
    const { owner, editor, boardId, columns } = await setup();
    const a = await socketFor(s.url, editor.token);
    const b = await socketFor(s.url, owner.token);
    await Promise.all([emit(a, 'board:join', { boardId }), emit(b, 'board:join', { boardId })]);
    let broadcasts = 0;
    b.on('card:changed', () => broadcasts++);
    const payload = { boardId, operationId: 'dup-1', card: { columnId: columns[0]._id, title: 'Once' } };
    const [r1, r2] = await Promise.all([emit(a, 'card:create', payload), emit(a, 'card:create', payload)]);
    const r3 = await emit(a, 'card:create', payload);
    const ok = [r1, r2, r3].filter((r) => r.ok);
    expect(new Set(ok.map((r) => r.data._id)).size).toBe(1);
    expect([r1, r2, r3].filter((r) => !r.ok).every((r) => r.error.code === 'DUPLICATE_IN_PROGRESS')).toBe(true);
    expect(r3.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(broadcasts).toBe(1);
    expect((await s.api.get(`/api/boards/${boardId}`).set(auth(owner.token))).body.cards).toHaveLength(1);
    a.close();
    b.close();
  });

  it('validates socket payloads', async () => {
    const { editor, boardId } = await setup();
    const a = await socketFor(s.url, editor.token);
    await emit(a, 'board:join', { boardId });
    expect(await emit(a, 'card:update', { cardId: 'x', expectedVersion: 'one', changes: {} })).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    expect(await emit(a, 'card:create', null)).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    a.close();
  });
});

describe('presence and typing', () => {
  it('tracks multiple sessions, typing, disconnects and stale connections', async () => {
    const { owner, editor, boardId } = await setup();
    const watcher = await socketFor(s.url, owner.token);
    await emit(watcher, 'board:join', { boardId });
    const users = (p: { users: { name: string; sessions: number }[] }) => Object.fromEntries(p.users.map((u) => [u.name, u.sessions]));

    const e1 = await socketFor(s.url, editor.token);
    let upd = next(watcher, 'presence:update', (p) => users(p).Editor === 1);
    await emit(e1, 'board:join', { boardId });
    await upd;
    const e2 = await socketFor(s.url, editor.token);
    upd = next(watcher, 'presence:update', (p) => users(p).Editor === 2);
    await emit(e2, 'board:join', { boardId });
    await upd;

    const typing = next(watcher, 'typing:update');
    e1.emit('typing:start', { boardId, cardId: 'c1' });
    expect(await typing).toMatchObject({ name: 'Editor', cardId: 'c1', typing: true });

    upd = next(watcher, 'presence:update', (p) => users(p).Editor === 1);
    e1.close();
    await upd;

    // A client that silently stops answering heartbeats is expired after the presence timeout.
    // biome-ignore lint/suspicious/noExplicitAny: reach into engine.io to drop pongs
    (e2.io.engine as any)._sendPacket = () => {};
    upd = next(watcher, 'presence:update', (p) => users(p).Editor === undefined, 8000);
    expect(users(await upd)).toEqual({ Owner: 1 });
    watcher.close();
  });
});
