import { randomBytes } from 'node:crypto';
import { ObjectId } from 'mongodb';
import type { Server } from 'socket.io';
import { z } from 'zod';
import { type AuthUser, sha256 } from './auth.js';
import { type Activity, type Card, type Role, col } from './db.js';
import { sendInvite } from './mail.js';

export class AppError extends Error {
  constructor(public status: number, public code: string, message: string, public data?: unknown) {
    super(message);
  }
}

// --- realtime fan-out (set once by the server; REST and socket mutations share it) ---
let io: Server | undefined;
export const setIo = (s: Server) => { io = s; };
export const room = (boardId: ObjectId | string) => `board:${boardId}`;
const emit = (boardId: ObjectId, event: string, payload: unknown) => io?.to(room(boardId)).emit(event, payload);

/** Presence is derived from live sockets in the room (across instances via the adapter); nothing is persisted. */
export async function presence(boardId: ObjectId | string) {
  if (!io) return;
  const sockets = await io.in(room(boardId)).fetchSockets();
  const users = new Map<string, { userId: string; name: string; sessions: number }>();
  for (const s of sockets) {
    const user = s.data.user as AuthUser;
    const k = user.id.toString();
    users.set(k, { userId: k, name: user.name, sessions: (users.get(k)?.sessions ?? 0) + 1 });
  }
  io.to(room(boardId)).emit('presence:update', { boardId, users: [...users.values()] });
}

// --- validation ---
export const id = z.string().regex(/^[a-f\d]{24}$/i, 'invalid id').transform((s) => new ObjectId(s));
const opId = z.string().min(1).max(64);
const version = z.number().int().min(1);
const fields = {
  title: z.string().trim().min(1).max(200),
  description: z.string().max(5000),
  priority: z.enum(['low', 'medium', 'high']),
  assigneeId: id.nullable(),
  labels: z.array(z.string().trim().min(1).max(30)).max(10),
  dueDate: z.coerce.date().nullable(),
};
export const schemas = {
  name: z.object({ name: z.string().trim().min(1).max(100) }),
  createCard: z.object({
    boardId: id,
    operationId: opId.optional(),
    card: z.object({ columnId: id, ...fields }).partial({
      description: true, priority: true, assigneeId: true, labels: true, dueDate: true,
    }).strict(),
  }),
  updateCard: z.object({ cardId: id, expectedVersion: version, operationId: opId.optional(), changes: z.object(fields).partial().strict() }),
  moveCard: z.object({ cardId: id, expectedVersion: version, operationId: opId.optional(), columnId: id, beforeId: id.nullable().optional() }),
  deleteCard: z.object({ cardId: id, expectedVersion: version.optional(), operationId: opId.optional() }),
  member: z.object({ email: z.email().max(200).transform((e) => e.toLowerCase()), role: z.enum(['editor', 'viewer', 'owner']) }),
  role: z.object({ role: z.enum(['owner', 'editor', 'viewer']) }),
  comment: z.object({ content: z.string().trim().min(1).max(2000) }),
};

// --- authorization: membership is always read from the database ---
const rank: Record<Role, number> = { viewer: 0, editor: 1, owner: 2 };
export async function requireRole(boardId: ObjectId, user: AuthUser, min: Role) {
  const m = await col.members().findOne({ boardId, userId: user.id });
  if (!m) throw new AppError(404, 'NOT_FOUND', 'Board not found'); // don't reveal boards to non-members
  if (rank[m.role] < rank[min]) throw new AppError(403, 'FORBIDDEN', `Requires ${min} role`);
  return m;
}

async function findCard(cardId: ObjectId) {
  const card = await col.cards().findOne({ _id: cardId });
  if (!card) throw new AppError(404, 'NOT_FOUND', 'Card not found');
  return card;
}

async function checkColumn(boardId: ObjectId, columnId: ObjectId) {
  const c = await col.columns().findOne({ _id: columnId, boardId });
  if (!c) throw new AppError(400, 'INVALID_COLUMN', 'Column does not belong to this board');
  return c;
}

async function checkAssignee(boardId: ObjectId, assigneeId: ObjectId | null | undefined) {
  if (assigneeId && !(await col.members().findOne({ boardId, userId: assigneeId })))
    throw new AppError(400, 'INVALID_ASSIGNEE', 'Assignee is not a board member');
}

async function record(boardId: ObjectId, user: AuthUser, action: string, entityId: ObjectId, meta: Record<string, unknown> = {}) {
  const a: Activity = { _id: new ObjectId(), boardId, actorId: user.id, actorName: user.name, action, entityId, meta, createdAt: new Date() };
  await col.activities().insertOne(a);
  emit(boardId, 'activity:new', a);
}

/** Runs a mutation at most once per (user, operationId); duplicates get the stored result without re-applying or re-broadcasting. */
async function once<T>(user: AuthUser, boardId: ObjectId, operationId: string | undefined, fn: () => Promise<T>): Promise<T> {
  if (!operationId) return fn();
  const key = { userId: user.id, operationId };
  try {
    await col.ops().insertOne({ _id: new ObjectId(), ...key, boardId, result: null, createdAt: new Date() });
  } catch (e) {
    if ((e as { code?: number }).code !== 11000) throw e;
    const prev = (await col.ops().findOne(key))?.result as { data?: T; error?: AppError } | null;
    if (!prev) throw new AppError(409, 'DUPLICATE_IN_PROGRESS', 'Operation is already being processed');
    if (prev.error) throw new AppError(prev.error.status, prev.error.code, prev.error.message, prev.error.data);
    return prev.data as T;
  }
  try {
    const data = await fn();
    await col.ops().updateOne(key, { $set: { result: { data } } });
    return data;
  } catch (e) {
    if (e instanceof AppError) {
      await col.ops().updateOne(key, { $set: { result: { error: { status: e.status, code: e.code, message: e.message, data: e.data } } } });
    } else {
      await col.ops().deleteOne(key); // unexpected failure: allow a retry with the same id
    }
    throw e;
  }
}

// --- boards ---
const DEFAULT_COLUMNS = ['Backlog', 'To do', 'In progress', 'Review', 'Done'];

export async function createBoard(user: AuthUser, body: unknown) {
  const { name } = schemas.name.parse(body);
  const now = new Date();
  const board = { _id: new ObjectId(), name, ownerId: user.id, createdAt: now, updatedAt: now };
  await col.boards().insertOne(board);
  await col.members().insertOne({ _id: new ObjectId(), boardId: board._id, userId: user.id, role: 'owner', joinedAt: now });
  await col.columns().insertMany(DEFAULT_COLUMNS.map((n, i) => ({ _id: new ObjectId(), boardId: board._id, name: n, position: (i + 1) * 1000 })));
  await record(board._id, user, 'board.created', board._id, { name });
  return board;
}

export async function listBoards(user: AuthUser) {
  const ms = await col.members().find({ userId: user.id }).toArray();
  const boards = await col.boards().find({ _id: { $in: ms.map((m) => m.boardId) } }).sort({ createdAt: -1 }).toArray();
  return boards.map((b) => ({ ...b, role: ms.find((m) => m.boardId.equals(b._id))?.role }));
}

async function membersOf(boardId: ObjectId) {
  const ms = await col.members().find({ boardId }).toArray();
  const users = await col.users().find({ _id: { $in: ms.map((m) => m.userId) } }, { projection: { name: 1 } }).toArray();
  return ms.map((m) => ({ userId: m.userId, role: m.role, name: users.find((u) => u._id.equals(m.userId))?.name ?? '?' }));
}

export async function getBoard(user: AuthUser, boardId: ObjectId) {
  const m = await requireRole(boardId, user, 'viewer');
  const [board, columns, cards, members, invitations] = await Promise.all([
    col.boards().findOne({ _id: boardId }),
    col.columns().find({ boardId }).sort({ position: 1 }).toArray(),
    col.cards().find({ boardId }).sort({ position: 1 }).toArray(),
    membersOf(boardId),
    m.role === 'owner' ? invitationsOf(boardId) : [],
  ]);
  return { board, role: m.role, columns, cards, members, invitations };
}

export async function renameBoard(user: AuthUser, boardId: ObjectId, body: unknown) {
  const { name } = schemas.name.parse(body);
  await requireRole(boardId, user, 'owner');
  const board = await col.boards().findOneAndUpdate({ _id: boardId }, { $set: { name, updatedAt: new Date() } }, { returnDocument: 'after' });
  emit(boardId, 'board:changed', board);
  await record(boardId, user, 'board.renamed', boardId, { name });
  return board;
}

export async function deleteBoard(user: AuthUser, boardId: ObjectId) {
  await requireRole(boardId, user, 'owner');
  await Promise.all([
    col.boards().deleteOne({ _id: boardId }),
    ...[col.members(), col.columns(), col.cards(), col.comments(), col.activities(), col.invitations()].map((c) => c.deleteMany({ boardId } as never)),
  ]);
  emit(boardId, 'board:deleted', { boardId });
  io?.in(room(boardId)).socketsLeave(room(boardId));
}

export async function addMember(user: AuthUser, boardId: ObjectId, body: unknown) {
  const { email, role } = schemas.member.parse(body);
  await requireRole(boardId, user, 'owner');
  const target = await col.users().findOne({ email });
  if (!target) return invite(user, boardId, email, role);
  try {
    await col.members().insertOne({ _id: new ObjectId(), boardId, userId: target._id, role, joinedAt: new Date() });
  } catch (e) {
    if ((e as { code?: number }).code === 11000) throw new AppError(409, 'ALREADY_MEMBER', 'User is already a member');
    throw e;
  }
  const members = await membersOf(boardId);
  emit(boardId, 'member:changed', { boardId, members });
  await record(boardId, user, 'member.added', target._id, { name: target.name, role });
  return { status: 'added' as const, members };
}

// --- invitations: for people without an account yet. Single-use token, stored hashed, 7-day expiry. ---
const invitationsOf = (boardId: ObjectId) =>
  col.invitations().find({ boardId, acceptedBy: null, expiresAt: { $gt: new Date() } }, { projection: { hash: 0 } }).sort({ createdAt: -1 }).toArray();

async function invite(user: AuthUser, boardId: ObjectId, email: string, role: Role) {
  const token = randomBytes(24).toString('base64url');
  const now = new Date();
  // Re-inviting the same address replaces the earlier link.
  await col.invitations().deleteMany({ boardId, email, acceptedBy: null });
  const inv = {
    _id: new ObjectId(), boardId, email, role, hash: sha256(token), invitedBy: user.id,
    createdAt: now, expiresAt: new Date(now.getTime() + 7 * 86400_000), acceptedBy: null,
  };
  await col.invitations().insertOne(inv);
  const board = await col.boards().findOne({ _id: boardId });
  const link = `${process.env.APP_URL ?? 'http://localhost:8080'}/?invite=${token}`;
  const emailed = await sendInvite({ to: email, from: user.name, board: board?.name ?? 'a board', role, link });
  await record(boardId, user, 'member.invited', inv._id, { role });
  return { status: 'invited' as const, emailed, link, invitations: await invitationsOf(boardId) };
}

export async function revokeInvitation(user: AuthUser, boardId: ObjectId, invitationId: ObjectId) {
  await requireRole(boardId, user, 'owner');
  await col.invitations().deleteOne({ _id: invitationId, boardId, acceptedBy: null });
  return invitationsOf(boardId);
}

const INVITE_GONE = 'This invitation link has expired or was already used.';
const liveInvitation = async (token: string) => {
  const inv = await col.invitations().findOne({ hash: sha256(token), acceptedBy: null, expiresAt: { $gt: new Date() } });
  if (!inv) throw new AppError(404, 'INVITE_INVALID', INVITE_GONE);
  return inv;
};

/** Unauthenticated preview so the landing screen can say which board the link is for. */
export async function previewInvitation(token: string) {
  const inv = await liveInvitation(token);
  const [board, by] = await Promise.all([col.boards().findOne({ _id: inv.boardId }), col.users().findOne({ _id: inv.invitedBy })]);
  return { boardName: board?.name, invitedBy: by?.name, email: inv.email, role: inv.role };
}

/** Whoever holds the emailed token joins; the account email may differ from the invited address. */
export async function acceptInvitation(user: AuthUser, token: string) {
  const inv = await liveInvitation(token);
  const claimed = await col.invitations().updateOne({ _id: inv._id, acceptedBy: null }, { $set: { acceptedBy: user.id } });
  if (!claimed.modifiedCount) throw new AppError(404, 'INVITE_INVALID', INVITE_GONE);
  const joined = await col.members().updateOne(
    { boardId: inv.boardId, userId: user.id },
    { $setOnInsert: { _id: new ObjectId(), role: inv.role, joinedAt: new Date() } },
    { upsert: true },
  );
  if (joined.upsertedCount) {
    emit(inv.boardId, 'member:changed', { boardId: inv.boardId, members: await membersOf(inv.boardId) });
    await record(inv.boardId, user, 'member.joined', user.id, { role: inv.role });
  }
  return { boardId: inv.boardId };
}

/** Owners remove anyone; any member may remove themselves (leave). Their cards are unassigned. */
export async function removeMember(user: AuthUser, boardId: ObjectId, userId: ObjectId) {
  const self = user.id.equals(userId);
  await requireRole(boardId, user, self ? 'viewer' : 'owner');
  const target = await col.members().findOne({ boardId, userId });
  if (!target) throw new AppError(404, 'NOT_FOUND', 'Member not found');
  if (target.role === 'owner' && (await col.members().countDocuments({ boardId, role: 'owner' })) === 1)
    throw new AppError(400, 'LAST_OWNER', 'A board needs at least one owner. Make someone else owner first.');
  const name = (await col.users().findOne({ _id: userId }))?.name;
  await col.members().deleteOne({ _id: target._id });
  const assigned = await col.cards().find({ boardId, assigneeId: userId }).toArray();
  for (const c of assigned) {
    const card = await col.cards().findOneAndUpdate(
      { _id: c._id }, { $set: { assigneeId: null, updatedAt: new Date() }, $inc: { version: 1 } }, { returnDocument: 'after' },
    );
    if (card) emit(boardId, 'card:changed', { type: 'updated', card });
  }
  for (const s of (await io?.in(room(boardId)).fetchSockets()) ?? []) {
    if (!(s.data.user as AuthUser).id.equals(userId)) continue;
    s.emit('board:removed', { boardId });
    s.leave(room(boardId));
  }
  const members = await membersOf(boardId);
  emit(boardId, 'member:changed', { boardId, members });
  await record(boardId, user, self ? 'member.left' : 'member.removed', userId, { name });
  await presence(boardId);
  return members;
}

export async function changeRole(user: AuthUser, boardId: ObjectId, userId: ObjectId, body: unknown) {
  const { role } = schemas.role.parse(body);
  await requireRole(boardId, user, 'owner');
  const target = await col.members().findOne({ boardId, userId });
  if (!target) throw new AppError(404, 'NOT_FOUND', 'Member not found');
  if (target.role === 'owner' && role !== 'owner' && (await col.members().countDocuments({ boardId, role: 'owner' })) === 1)
    throw new AppError(400, 'LAST_OWNER', 'A board needs at least one owner');
  await col.members().updateOne({ _id: target._id }, { $set: { role } });
  const members = await membersOf(boardId);
  emit(boardId, 'member:changed', { boardId, members });
  await record(boardId, user, 'member.role_changed', userId, { name: members.find((m) => m.userId.equals(userId))?.name, role });
  return members;
}

export async function activity(user: AuthUser, boardId: ObjectId) {
  await requireRole(boardId, user, 'viewer');
  return col.activities().find({ boardId }).sort({ createdAt: -1, _id: -1 }).limit(50).toArray();
}

// --- columns ---
export async function addColumn(user: AuthUser, boardId: ObjectId, body: unknown) {
  const { name } = schemas.name.parse(body);
  await requireRole(boardId, user, 'editor');
  const last = await col.columns().find({ boardId }).sort({ position: -1 }).limit(1).next();
  const column = { _id: new ObjectId(), boardId, name, position: (last?.position ?? 0) + 1000 };
  await col.columns().insertOne(column);
  emit(boardId, 'column:changed', { type: 'created', column });
  await record(boardId, user, 'column.created', column._id, { name });
  return column;
}

export async function renameColumn(user: AuthUser, columnId: ObjectId, body: unknown) {
  const { name } = schemas.name.parse(body);
  const existing = await col.columns().findOne({ _id: columnId });
  if (!existing) throw new AppError(404, 'NOT_FOUND', 'Column not found');
  await requireRole(existing.boardId, user, 'editor');
  const column = await col.columns().findOneAndUpdate({ _id: columnId }, { $set: { name } }, { returnDocument: 'after' });
  emit(existing.boardId, 'column:changed', { type: 'updated', column });
  await record(existing.boardId, user, 'column.renamed', columnId, { from: existing.name, name });
  return column;
}

/** Only empty columns can be deleted, so no card is ever lost with its column. */
export async function deleteColumn(user: AuthUser, columnId: ObjectId) {
  const column = await col.columns().findOne({ _id: columnId });
  if (!column) throw new AppError(404, 'NOT_FOUND', 'Column not found');
  await requireRole(column.boardId, user, 'editor');
  if (await col.cards().countDocuments({ columnId }, { limit: 1 }))
    throw new AppError(409, 'COLUMN_NOT_EMPTY', 'Move or delete its cards first.');
  if ((await col.columns().countDocuments({ boardId: column.boardId })) === 1)
    throw new AppError(400, 'LAST_COLUMN', 'A board needs at least one column.');
  await col.columns().deleteOne({ _id: columnId });
  emit(column.boardId, 'column:changed', { type: 'deleted', columnId });
  await record(column.boardId, user, 'column.deleted', columnId, { name: column.name });
}

// --- cards ---
export async function createCard(user: AuthUser, input: unknown) {
  const { boardId, operationId, card: c } = schemas.createCard.parse(input);
  await requireRole(boardId, user, 'editor');
  return once(user, boardId, operationId, async () => {
    await checkColumn(boardId, c.columnId);
    await checkAssignee(boardId, c.assigneeId);
    const position = await placeIn(boardId, c.columnId, null, null);
    const now = new Date();
    const card: Card = {
      _id: new ObjectId(), boardId, columnId: c.columnId, title: c.title, description: c.description ?? '',
      position, priority: c.priority ?? 'medium', assigneeId: c.assigneeId ?? null,
      labels: c.labels ?? [], dueDate: c.dueDate ?? null, createdBy: user.id, createdAt: now, updatedAt: now, version: 1,
    };
    await col.cards().insertOne(card);
    emit(boardId, 'card:changed', { type: 'created', card, operationId });
    await record(boardId, user, 'card.created', card._id, { title: card.title });
    return card;
  });
}

const MIN_GAP = 1e-6;

/** Position key that puts a card before `beforeId` (or at the end), reindexing the column when the gap runs out. */
async function placeIn(boardId: ObjectId, columnId: ObjectId, movingId: ObjectId | null, beforeId: ObjectId | null): Promise<number> {
  for (let attempt = 0; ; attempt++) {
    const list = await col.cards().find({ boardId, columnId, ...(movingId && { _id: { $ne: movingId } }) }).sort({ position: 1, _id: 1 }).toArray();
    const found = beforeId ? list.findIndex((c) => c._id.equals(beforeId)) : -1;
    const i = found < 0 ? list.length : found;
    const before = list[i - 1]?.position;
    const after = list[i]?.position;
    if (after === undefined) return (before ?? 0) + 1000;
    if (before === undefined) return after - 1000;
    if (after - before > MIN_GAP || attempt > 0) return (before + after) / 2;
    await reindex(list); // midpoints exhausted (or two cards share a key): respace 1000 apart, then retry once
  }
}

async function reindex(list: Card[]) {
  await col.cards().bulkWrite(list.map((c, i) => ({
    updateOne: { filter: { _id: c._id }, update: { $set: { position: (i + 1) * 1000, updatedAt: new Date() }, $inc: { version: 1 } } },
  })));
  const updated = await col.cards().find({ _id: { $in: list.map((c) => c._id) } }).toArray();
  for (const card of updated) emit(card.boardId, 'card:changed', { type: 'moved', card });
}

/** Atomic compare-and-set on (id, version); a stale version yields 409 CONFLICT with the latest card. */
async function casCard(card: Card, expectedVersion: number, set: Partial<Card>) {
  const updated = await col.cards().findOneAndUpdate(
    { _id: card._id, version: expectedVersion },
    { $set: { ...set, updatedAt: new Date() }, $inc: { version: 1 } },
    { returnDocument: 'after' },
  );
  if (updated) return updated;
  const latest = await col.cards().findOne({ _id: card._id });
  if (!latest) throw new AppError(404, 'NOT_FOUND', 'Card not found');
  throw new AppError(409, 'CONFLICT', `Card is at version ${latest.version}, expected ${expectedVersion}`, { card: latest });
}

export async function updateCard(user: AuthUser, input: unknown) {
  const { cardId, expectedVersion, operationId, changes } = schemas.updateCard.parse(input);
  const card = await findCard(cardId);
  await requireRole(card.boardId, user, 'editor');
  return once(user, card.boardId, operationId, async () => {
    await checkAssignee(card.boardId, changes.assigneeId);
    const updated = await casCard(card, expectedVersion, changes);
    emit(card.boardId, 'card:changed', { type: 'updated', card: updated, operationId });
    const action = 'assigneeId' in changes ? 'card.assigned' : 'card.updated';
    await record(card.boardId, user, action, cardId, { title: updated.title, fields: Object.keys(changes) });
    return updated;
  });
}

export async function moveCard(user: AuthUser, input: unknown) {
  const { cardId, expectedVersion, operationId, columnId, beforeId } = schemas.moveCard.parse(input);
  const card = await findCard(cardId);
  await requireRole(card.boardId, user, 'editor');
  return once(user, card.boardId, operationId, async () => {
    const [from, to] = await Promise.all([checkColumn(card.boardId, card.columnId), checkColumn(card.boardId, columnId)]);
    const position = await placeIn(card.boardId, columnId, cardId, beforeId ?? null);
    const updated = await casCard(card, expectedVersion, { columnId, position });
    emit(card.boardId, 'card:changed', { type: 'moved', card: updated, operationId });
    await record(card.boardId, user, 'card.moved', cardId, { title: updated.title, from: from.name, to: to.name });
    return updated;
  });
}

export async function deleteCard(user: AuthUser, input: unknown) {
  const { cardId, expectedVersion, operationId } = schemas.deleteCard.parse(input);
  const card = await findCard(cardId);
  await requireRole(card.boardId, user, 'editor');
  return once(user, card.boardId, operationId, async () => {
    const r = await col.cards().deleteOne(expectedVersion ? { _id: cardId, version: expectedVersion } : { _id: cardId });
    if (!r.deletedCount) {
      const latest = await col.cards().findOne({ _id: cardId });
      if (!latest) throw new AppError(404, 'NOT_FOUND', 'Card not found');
      throw new AppError(409, 'CONFLICT', `Card is at version ${latest.version}, expected ${expectedVersion}`, { card: latest });
    }
    await col.comments().deleteMany({ cardId });
    emit(card.boardId, 'card:changed', { type: 'deleted', cardId, operationId });
    await record(card.boardId, user, 'card.deleted', cardId, { title: card.title });
    return { cardId };
  });
}

// --- comments ---
export async function listComments(user: AuthUser, cardId: ObjectId) {
  const card = await findCard(cardId);
  await requireRole(card.boardId, user, 'viewer');
  const comments = await col.comments().find({ cardId }).sort({ createdAt: 1 }).toArray();
  const authors = await col.users().find({ _id: { $in: comments.map((c) => c.authorId) } }, { projection: { name: 1 } }).toArray();
  return comments.map((c) => ({ ...c, authorName: authors.find((a) => a._id.equals(c.authorId))?.name ?? '?' }));
}

export async function addComment(user: AuthUser, cardId: ObjectId, body: unknown) {
  const { content } = schemas.comment.parse(body);
  const card = await findCard(cardId);
  await requireRole(card.boardId, user, 'editor'); // policy: viewers are read-only, including comments
  const comment = { _id: new ObjectId(), boardId: card.boardId, cardId, authorId: user.id, content, createdAt: new Date() };
  await col.comments().insertOne(comment);
  emit(card.boardId, 'comment:new', { ...comment, authorName: user.name });
  await record(card.boardId, user, 'comment.added', cardId, { title: card.title });
  return { ...comment, authorName: user.name };
}
