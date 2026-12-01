import type request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auth, boot, emit, newUser, next, socketFor } from './helpers.js';

let s: Awaited<ReturnType<typeof boot>>;
beforeAll(async () => {
  s = await boot('syncboard_test_features');
});
afterAll(() => s.close());

async function board() {
  const owner = await newUser(s.api, 'Owner');
  const editor = await newUser(s.api, 'Editor');
  const b = (await s.api.post('/api/boards').set(auth(owner.token)).send({ name: 'F' })).body;
  await s.api.post(`/api/boards/${b._id}/members`).set(auth(owner.token)).send({ email: editor.email, role: 'editor' }).expect(201);
  const columns = (await s.api.get(`/api/boards/${b._id}`).set(auth(owner.token))).body.columns as { _id: string }[];
  return { owner, editor, boardId: b._id as string, columns };
}

const cookieOf = (res: request.Response) => (res.headers['set-cookie'] as unknown as string[])[0].split(';')[0];

describe('refresh tokens', () => {
  it('rotates on refresh and revokes the family when an old token is replayed', async () => {
    const email = `r${Date.now()}@test.dev`;
    const reg = await s.api.post('/api/auth/register').send({ name: 'R', email, password: 'password123' }).expect(201);
    expect(reg.headers['set-cookie'][0]).toMatch(/sb_refresh=.+HttpOnly/i);
    const first = cookieOf(reg);

    const r1 = await s.api.post('/api/auth/refresh').set('cookie', first).expect(200);
    expect(r1.body.token).toBeTruthy();
    const second = cookieOf(r1);
    expect(second).not.toBe(first);
    await s.api.get('/api/boards').set(auth(r1.body.token)).expect(200);

    // replaying the rotated token is treated as theft: it fails and kills the newer token too
    await s.api.post('/api/auth/refresh').set('cookie', first).expect(401);
    await s.api.post('/api/auth/refresh').set('cookie', second).expect(401);
  });

  it('logs out by revoking the session', async () => {
    const email = `l${Date.now()}@test.dev`;
    await s.api.post('/api/auth/register').send({ name: 'L', email, password: 'password123' });
    const login = await s.api.post('/api/auth/login').send({ email, password: 'password123' }).expect(200);
    await s.api.post('/api/auth/logout').set('cookie', cookieOf(login)).expect(204);
    await s.api.post('/api/auth/refresh').set('cookie', cookieOf(login)).expect(401);
    await s.api.post('/api/auth/refresh').expect(401);
  });
});

describe('invitations', () => {
  it('invites an unregistered email, previews and accepts once', async () => {
    const { owner, editor, boardId } = await board();
    const email = `new${Date.now()}@test.dev`;
    const inv = (await s.api.post(`/api/boards/${boardId}/members`).set(auth(owner.token)).send({ email, role: 'viewer' }).expect(201)).body;
    expect(inv).toMatchObject({ status: 'invited', emailed: false });
    expect(inv.invitations).toEqual([expect.objectContaining({ email, role: 'viewer' })]);
    expect(JSON.stringify(inv.invitations)).not.toMatch(/hash/);
    const token = new URL(inv.link).searchParams.get('invite') as string;

    // only owners see pending invitations
    expect((await s.api.get(`/api/boards/${boardId}`).set(auth(owner.token))).body.invitations).toHaveLength(1);
    expect((await s.api.get(`/api/boards/${boardId}`).set(auth(editor.token))).body.invitations).toEqual([]);

    expect((await s.api.get(`/api/invitations/${token}`).expect(200)).body).toMatchObject({ boardName: 'F', invitedBy: 'Owner', email, role: 'viewer' });
    const invitee = await newUser(s.api, 'Invitee');
    expect((await s.api.post(`/api/invitations/${token}/accept`).set(auth(invitee.token)).expect(200)).body).toEqual({ boardId });
    const b = (await s.api.get(`/api/boards/${boardId}`).set(auth(invitee.token)).expect(200)).body;
    expect(b.role).toBe('viewer');

    const other = await newUser(s.api, 'Other');
    await s.api.post(`/api/invitations/${token}/accept`).set(auth(other.token)).expect(404);
    await s.api.get(`/api/invitations/${token}`).expect(404);
  });

  it('lets owners revoke invitations', async () => {
    const { owner, editor, boardId } = await board();
    const inv = (await s.api.post(`/api/boards/${boardId}/members`).set(auth(owner.token)).send({ email: `x${Date.now()}@test.dev`, role: 'editor' })).body;
    const token = new URL(inv.link).searchParams.get('invite');
    await s.api.delete(`/api/boards/${boardId}/invitations/${inv.invitations[0]._id}`).set(auth(editor.token)).expect(403);
    expect((await s.api.delete(`/api/boards/${boardId}/invitations/${inv.invitations[0]._id}`).set(auth(owner.token)).expect(200)).body).toEqual([]);
    await s.api.get(`/api/invitations/${token}`).expect(404);
  });
});

describe('member removal', () => {
  it('owner removes, member leaves, last owner stays, cards are unassigned', async () => {
    const { owner, editor, boardId, columns } = await board();
    const viewer = await newUser(s.api, 'Viewer');
    await s.api.post(`/api/boards/${boardId}/members`).set(auth(owner.token)).send({ email: viewer.email, role: 'viewer' });
    const card = (await s.api.post(`/api/boards/${boardId}/cards`).set(auth(owner.token)).send({ card: { columnId: columns[0]._id, title: 'A', assigneeId: editor.id } })).body;

    await s.api.delete(`/api/boards/${boardId}/members/${viewer.id}`).set(auth(editor.token)).expect(403);
    await s.api.delete(`/api/boards/${boardId}/members/${owner.id}`).set(auth(owner.token)).expect(400);

    const sock = await socketFor(s.url, editor.token);
    await emit(sock, 'board:join', { boardId });
    const kicked = next(sock, 'board:removed');
    const members = (await s.api.delete(`/api/boards/${boardId}/members/${editor.id}`).set(auth(owner.token)).expect(200)).body;
    expect(members.map((m: { name: string }) => m.name).sort()).toEqual(['Owner', 'Viewer']);
    expect(await kicked).toEqual({ boardId });
    await s.api.get(`/api/boards/${boardId}`).set(auth(editor.token)).expect(404);
    const after = (await s.api.get(`/api/boards/${boardId}`).set(auth(owner.token))).body.cards.find((c: { _id: string }) => c._id === card._id);
    expect(after).toMatchObject({ assigneeId: null, version: 2 });
    // the removed user's socket no longer receives board events
    let leaked = false;
    sock.on('card:changed', () => { leaked = true; });
    await s.api.post(`/api/boards/${boardId}/cards`).set(auth(owner.token)).send({ card: { columnId: columns[0]._id, title: 'B' } });
    await new Promise((r) => setTimeout(r, 300));
    expect(leaked).toBe(false);
    sock.close();

    await s.api.delete(`/api/boards/${boardId}/members/${viewer.id}`).set(auth(viewer.token)).expect(200); // leave
    const feed = (await s.api.get(`/api/boards/${boardId}/activity`).set(auth(owner.token))).body.map((a: { action: string }) => a.action);
    expect(feed).toEqual(expect.arrayContaining(['member.removed', 'member.left']));
  });
});

describe('columns', () => {
  it('deletes only empty columns and never the last one', async () => {
    const { owner, editor, boardId, columns } = await board();
    await s.api.post(`/api/boards/${boardId}/cards`).set(auth(owner.token)).send({ card: { columnId: columns[0]._id, title: 'A' } });
    expect((await s.api.delete(`/api/columns/${columns[0]._id}`).set(auth(editor.token)).expect(409)).body.code).toBe('COLUMN_NOT_EMPTY');
    for (const c of columns.slice(1)) await s.api.delete(`/api/columns/${c._id}`).set(auth(editor.token)).expect(204);
    const left = (await s.api.get(`/api/boards/${boardId}`).set(auth(owner.token))).body.columns;
    expect(left.map((c: { _id: string }) => c._id)).toEqual([columns[0]._id]);
    // card removed, column still refused because it is the last one
    const card = (await s.api.get(`/api/boards/${boardId}`).set(auth(owner.token))).body.cards[0];
    await s.api.delete(`/api/cards/${card._id}`).set(auth(owner.token)).expect(204);
    expect((await s.api.delete(`/api/columns/${columns[0]._id}`).set(auth(editor.token)).expect(400)).body.code).toBe('LAST_COLUMN');
  });
});

describe('ordering', () => {
  it('places cards before a target and reindexes when midpoints run out', async () => {
    const { owner, boardId, columns } = await board();
    const col = columns[0]._id;
    const make = async (title: string) => (await s.api.post(`/api/boards/${boardId}/cards`).set(auth(owner.token)).send({ card: { columnId: col, title } })).body;
    const a = await make('A');
    const z = await make('Z');
    const order = async () =>
      (await s.api.get(`/api/boards/${boardId}`).set(auth(owner.token))).body.cards
        .filter((c: { columnId: string }) => c.columnId === col)
        .sort((x: { position: number }, y: { position: number }) => x.position - y.position);

    // Insert 80 cards, each directly before Z: halves the A..Z gap 80 times, far past float precision.
    for (let i = 0; i < 80; i++) {
      const c = await make(`n${i}`);
      const cur = (await order()).find((x: { _id: string }) => x._id === c._id);
      await s.api.post(`/api/cards/${c._id}/move`).set(auth(owner.token)).send({ expectedVersion: cur.version, columnId: col, beforeId: z._id }).expect(200);
    }
    const final = await order();
    expect(final.map((c: { title: string }) => c.title)).toEqual(['A', ...Array.from({ length: 80 }, (_, i) => `n${i}`), 'Z']);
    expect(new Set(final.map((c: { position: number }) => c.position)).size).toBe(final.length);
    expect(final[0]._id).toBe(a._id);
  });
});
