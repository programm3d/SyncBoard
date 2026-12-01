import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auth, boot, newUser } from './helpers.js';

let s: Awaited<ReturnType<typeof boot>>;
beforeAll(async () => {
  s = await boot('syncboard_test_api');
});
afterAll(() => s.close());

async function setup() {
  const owner = await newUser(s.api, 'Owner');
  const editor = await newUser(s.api, 'Editor');
  const viewer = await newUser(s.api, 'Viewer');
  const outsider = await newUser(s.api, 'Outsider');
  const board = (await s.api.post('/api/boards').set(auth(owner.token)).send({ name: 'B' }).expect(201)).body;
  await s.api.post(`/api/boards/${board._id}/members`).set(auth(owner.token)).send({ email: editor.email, role: 'editor' }).expect(201);
  await s.api.post(`/api/boards/${board._id}/members`).set(auth(owner.token)).send({ email: viewer.email, role: 'viewer' }).expect(201);
  const full = (await s.api.get(`/api/boards/${board._id}`).set(auth(owner.token)).expect(200)).body;
  return { owner, editor, viewer, outsider, boardId: board._id as string, columns: full.columns as { _id: string; name: string }[] };
}

describe('auth', () => {
  it('registers, logs in, rejects bad password and duplicate email', async () => {
    const u = await newUser(s.api, 'Ann');
    const ok = await s.api.post('/api/auth/login').send({ email: u.email.toUpperCase(), password: 'password123' }).expect(200);
    expect(ok.body.token).toBeTruthy();
    expect(ok.body.user).not.toHaveProperty('passwordHash');
    await s.api.post('/api/auth/login').send({ email: u.email, password: 'nope' }).expect(401);
    await s.api.post('/api/auth/register').send({ name: 'x', email: u.email, password: 'password123' }).expect(409);
    await s.api.post('/api/auth/register').send({ name: 'x', email: 'bad', password: 'short' }).expect(400);
  });

  it('protects routes', async () => {
    await s.api.get('/api/boards').expect(401);
    await s.api.get('/api/boards').set(auth('garbage')).expect(401);
  });
});

describe('boards and roles', () => {
  it('creates default columns and lists boards with role', async () => {
    const { owner, editor, columns, boardId } = await setup();
    expect(columns.map((c) => c.name)).toEqual(['Backlog', 'To do', 'In progress', 'Review', 'Done']);
    const list = (await s.api.get('/api/boards').set(auth(editor.token)).expect(200)).body;
    expect(list).toEqual([expect.objectContaining({ _id: boardId, role: 'editor' })]);
    const board = (await s.api.get(`/api/boards/${boardId}`).set(auth(owner.token))).body;
    expect(JSON.stringify(board.members)).not.toMatch(/email|passwordHash/);
  });

  it('enforces owner/editor/viewer permissions server-side', async () => {
    const { owner, editor, viewer, outsider, boardId, columns } = await setup();
    const card = { columnId: columns[0]._id, title: 'T' };
    await s.api.post(`/api/boards/${boardId}/cards`).set(auth(viewer.token)).send({ card }).expect(403);
    await s.api.post(`/api/boards/${boardId}/cards`).set(auth(outsider.token)).send({ card }).expect(404);
    await s.api.get(`/api/boards/${boardId}`).set(auth(outsider.token)).expect(404);
    const c = (await s.api.post(`/api/boards/${boardId}/cards`).set(auth(editor.token)).send({ card }).expect(201)).body;
    await s.api.patch(`/api/cards/${c._id}`).set(auth(viewer.token)).send({ expectedVersion: 1, changes: { title: 'x' } }).expect(403);
    await s.api.post(`/api/cards/${c._id}/move`).set(auth(viewer.token)).send({ expectedVersion: 1, columnId: columns[1]._id }).expect(403);
    await s.api.delete(`/api/cards/${c._id}`).set(auth(viewer.token)).expect(403);
    await s.api.post(`/api/cards/${c._id}/comments`).set(auth(viewer.token)).send({ content: 'hi' }).expect(403);
    await s.api.post(`/api/boards/${boardId}/members`).set(auth(editor.token)).send({ email: outsider.email, role: 'viewer' }).expect(403);
    await s.api.patch(`/api/boards/${boardId}/members/${viewer.id}`).set(auth(editor.token)).send({ role: 'editor' }).expect(403);
    await s.api.patch(`/api/boards/${boardId}`).set(auth(editor.token)).send({ name: 'x' }).expect(403);
    await s.api.delete(`/api/boards/${boardId}`).set(auth(editor.token)).expect(403);
    // role changes take effect immediately because membership is re-read per request
    await s.api.patch(`/api/boards/${boardId}/members/${viewer.id}`).set(auth(owner.token)).send({ role: 'editor' }).expect(200);
    await s.api.post(`/api/boards/${boardId}/cards`).set(auth(viewer.token)).send({ card }).expect(201);
  });

  it('keeps at least one owner, rejects duplicates and bad emails', async () => {
    const { owner, editor, boardId } = await setup();
    await s.api.patch(`/api/boards/${boardId}/members/${owner.id}`).set(auth(owner.token)).send({ role: 'editor' }).expect(400);
    await s.api.post(`/api/boards/${boardId}/members`).set(auth(owner.token)).send({ email: editor.email, role: 'viewer' }).expect(409);
    await s.api.post(`/api/boards/${boardId}/members`).set(auth(owner.token)).send({ email: 'not an email', role: 'viewer' }).expect(400);
  });

  it('renames and deletes boards, adds and renames columns', async () => {
    const { owner, editor, boardId, columns } = await setup();
    expect((await s.api.patch(`/api/boards/${boardId}`).set(auth(owner.token)).send({ name: 'New' }).expect(200)).body.name).toBe('New');
    const c = (await s.api.post(`/api/boards/${boardId}/columns`).set(auth(editor.token)).send({ name: 'QA' }).expect(201)).body;
    await s.api.patch(`/api/columns/${c._id}`).set(auth(editor.token)).send({ name: 'Testing' }).expect(200);
    const b = (await s.api.get(`/api/boards/${boardId}`).set(auth(owner.token))).body;
    expect(b.columns.map((x: { name: string }) => x.name)).toEqual([...columns.map((x) => x.name), 'Testing']);
    await s.api.delete(`/api/boards/${boardId}`).set(auth(owner.token)).expect(204);
    await s.api.get(`/api/boards/${boardId}`).set(auth(owner.token)).expect(404);
  });
});

describe('cards', () => {
  it('updates with versions, rejects stale writes and dedupes operations', async () => {
    const { editor, owner, boardId, columns } = await setup();
    const create = { columnId: columns[0]._id, title: 'A', labels: ['x'], priority: 'high', dueDate: '2027-01-01T00:00:00Z' };
    const c = (await s.api.post(`/api/boards/${boardId}/cards`).set(auth(editor.token)).send({ operationId: 'create-1', card: create }).expect(201)).body;
    expect(c).toMatchObject({ version: 1, priority: 'high', labels: ['x'], dueDate: '2027-01-01T00:00:00.000Z' });
    const dup = (await s.api.post(`/api/boards/${boardId}/cards`).set(auth(editor.token)).send({ operationId: 'create-1', card: create }).expect(201)).body;
    expect(dup._id).toBe(c._id);

    const u = (await s.api.patch(`/api/cards/${c._id}`).set(auth(editor.token))
      .send({ expectedVersion: 1, operationId: 'u1', changes: { title: 'B', assigneeId: owner.id } }).expect(200)).body;
    expect(u).toMatchObject({ version: 2, title: 'B', assigneeId: owner.id });
    const stale = await s.api.patch(`/api/cards/${c._id}`).set(auth(editor.token)).send({ expectedVersion: 1, changes: { title: 'C' } }).expect(409);
    expect(stale.body).toMatchObject({ code: 'CONFLICT', card: { version: 2, title: 'B' } });

    const m = (await s.api.post(`/api/cards/${c._id}/move`).set(auth(editor.token)).send({ expectedVersion: 2, columnId: columns[2]._id }).expect(200)).body;
    expect(m).toMatchObject({ version: 3, columnId: columns[2]._id, position: 1000 });

    await s.api.delete(`/api/cards/${c._id}?expectedVersion=1`).set(auth(editor.token)).expect(409);
    await s.api.delete(`/api/cards/${c._id}?expectedVersion=3`).set(auth(editor.token)).expect(204);
    expect((await s.api.get(`/api/boards/${boardId}`).set(auth(editor.token))).body.cards).toHaveLength(0);
  });

  it('validates payloads', async () => {
    const { editor, owner, boardId, columns } = await setup();
    const post = (card: unknown) => s.api.post(`/api/boards/${boardId}/cards`).set(auth(editor.token)).send({ card });
    await post({ columnId: columns[0]._id, title: '' }).expect(400);
    await post({ columnId: 'nope', title: 'x' }).expect(400);
    await post({ columnId: columns[0]._id, title: 'x', priority: 'urgent' }).expect(400);
    await post({ columnId: columns[0]._id, title: 'x', version: 99 }).expect(400);
    await post({ columnId: columns[0]._id, title: 'x'.repeat(201) }).expect(400);
    await post({ columnId: columns[0]._id, title: 'x', assigneeId: '0123456789abcdef01234567' }).expect(400);
    const other = (await s.api.post('/api/boards').set(auth(owner.token)).send({ name: 'Other' })).body;
    const otherCol = (await s.api.get(`/api/boards/${other._id}`).set(auth(owner.token))).body.columns[0]._id;
    await post({ columnId: otherCol, title: 'x' }).expect(400);
    await s.api.post(`/api/boards/${boardId}/cards`).set(auth(editor.token)).set('content-type', 'application/json').send('{bad').expect(400);
    await post({ columnId: columns[0]._id, title: 'x', description: 'y'.repeat(20000) }).expect(413);
  });

  it('records activity and comments without private fields', async () => {
    const { editor, owner, boardId, columns } = await setup();
    const c = (await s.api.post(`/api/boards/${boardId}/cards`).set(auth(editor.token)).send({ card: { columnId: columns[0]._id, title: 'A' } })).body;
    await s.api.post(`/api/cards/${c._id}/comments`).set(auth(editor.token)).send({ content: 'hello' }).expect(201);
    const comments = (await s.api.get(`/api/cards/${c._id}/comments`).set(auth(owner.token)).expect(200)).body;
    expect(comments).toEqual([expect.objectContaining({ content: 'hello', authorName: 'Editor' })]);
    const feed = (await s.api.get(`/api/boards/${boardId}/activity`).set(auth(owner.token)).expect(200)).body;
    expect(feed.map((a: { action: string }) => a.action)).toEqual(['comment.added', 'card.created', 'member.added', 'member.added', 'board.created']);
    expect(JSON.stringify(feed)).not.toMatch(/email|passwordHash/);
  });
});
