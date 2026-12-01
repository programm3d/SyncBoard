import { randomUUID } from 'node:crypto';
import { createServer as createHttp } from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { ObjectId } from 'mongodb';
import { Server, type Socket } from 'socket.io';
import { ZodError, z } from 'zod';
import { type AuthUser, login, logout, refresh, register, requireAuth, verifyToken } from './auth.js';
import { db } from './db.js';
import { log } from './log.js';
import * as svc from './service.js';
import { AppError, id, presence, room } from './service.js';

export { log };

const errorBody = (e: unknown) => {
  if (e instanceof AppError) return { status: e.status, body: { code: e.code, message: e.message, ...(e.data ?? {}) } };
  if (e instanceof ZodError) return { status: 400, body: { code: 'VALIDATION', message: 'Invalid payload', issues: e.issues } };
  const s = (e as { status?: number }).status; // body-parser: malformed JSON / payload too large
  if (s === 400 || s === 413) return { status: s, body: { code: s === 413 ? 'PAYLOAD_TOO_LARGE' : 'BAD_JSON', message: (e as Error).message } };
  return { status: 500, body: { code: 'INTERNAL', message: 'Internal error' } };
};

export function createServer(opts: { corsOrigin?: string; presenceTimeoutMs?: number } = {}) {
  const app = express();
  app.use(express.json({ limit: '16kb' }));
  app.use((req, res, next) => {
    const requestId = req.get('x-request-id') ?? randomUUID();
    res.set('x-request-id', requestId);
    if (opts.corsOrigin) {
      res.set({
        'access-control-allow-origin': opts.corsOrigin, 'access-control-allow-credentials': 'true', vary: 'Origin',
        'access-control-allow-headers': 'authorization, content-type, x-operation-id', 'access-control-allow-methods': 'GET,POST,PATCH,DELETE',
      });
      if (req.method === 'OPTIONS') return void res.sendStatus(204);
    }
    res.on('finish', () => log('info', 'http', { requestId, method: req.method, path: req.originalUrl.split('?')[0], status: res.statusCode }));
    next();
  });

  app.get('/health', async (_req, res) => {
    await db.command({ ping: 1 });
    res.json({ ok: true });
  });

  app.post('/api/auth/register', async (req, res) => void res.status(201).json(await register(req, res)));
  app.post('/api/auth/login', async (req, res) => void res.json(await login(req, res)));
  app.post('/api/auth/refresh', async (req, res) => void res.json(await refresh(req, res)));
  app.post('/api/auth/logout', async (req, res) => {
    await logout(req, res);
    res.status(204).end();
  });
  app.get('/api/invitations/:token', async (req, res) => void res.json(await svc.previewInvitation(req.params.token)));

  const api = express.Router();
  api.use(requireAuth);
  const u = (res: Response) => res.locals.user as AuthUser;
  const p = (v: string | string[]) => id.parse(v) as ObjectId;

  api.post('/boards', async (req, res) => void res.status(201).json(await svc.createBoard(u(res), req.body)));
  api.get('/boards', async (_req, res) => void res.json(await svc.listBoards(u(res))));
  api.get('/boards/:id', async (req, res) => void res.json(await svc.getBoard(u(res), p(req.params.id))));
  api.patch('/boards/:id', async (req, res) => void res.json(await svc.renameBoard(u(res), p(req.params.id), req.body)));
  api.delete('/boards/:id', async (req, res) => {
    await svc.deleteBoard(u(res), p(req.params.id));
    res.status(204).end();
  });
  api.post('/boards/:id/members', async (req, res) => void res.status(201).json(await svc.addMember(u(res), p(req.params.id), req.body)));
  api.patch('/boards/:id/members/:userId', async (req, res) =>
    void res.json(await svc.changeRole(u(res), p(req.params.id), p(req.params.userId), req.body)));
  api.delete('/boards/:id/members/:userId', async (req, res) => void res.json(await svc.removeMember(u(res), p(req.params.id), p(req.params.userId))));
  api.delete('/boards/:id/invitations/:inviteId', async (req, res) =>
    void res.json(await svc.revokeInvitation(u(res), p(req.params.id), p(req.params.inviteId))));
  api.post('/invitations/:token/accept', async (req, res) => void res.json(await svc.acceptInvitation(u(res), req.params.token)));
  api.get('/boards/:id/activity', async (req, res) => void res.json(await svc.activity(u(res), p(req.params.id))));
  api.post('/boards/:id/columns', async (req, res) => void res.status(201).json(await svc.addColumn(u(res), p(req.params.id), req.body)));
  api.patch('/columns/:id', async (req, res) => void res.json(await svc.renameColumn(u(res), p(req.params.id), req.body)));
  api.delete('/columns/:id', async (req, res) => {
    await svc.deleteColumn(u(res), p(req.params.id));
    res.status(204).end();
  });
  api.post('/boards/:id/cards', async (req, res) =>
    void res.status(201).json(await svc.createCard(u(res), { boardId: req.params.id, operationId: req.body?.operationId, card: req.body?.card })));
  api.patch('/cards/:id', async (req, res) => void res.json(await svc.updateCard(u(res), { ...req.body, cardId: req.params.id })));
  api.post('/cards/:id/move', async (req, res) => void res.json(await svc.moveCard(u(res), { ...req.body, cardId: req.params.id })));
  api.delete('/cards/:id', async (req, res) => {
    const v = req.query.expectedVersion;
    await svc.deleteCard(u(res), { cardId: req.params.id, expectedVersion: v ? Number(v) : undefined, operationId: req.get('x-operation-id') });
    res.status(204).end();
  });
  api.get('/cards/:id/comments', async (req, res) => void res.json(await svc.listComments(u(res), p(req.params.id))));
  api.post('/cards/:id/comments', async (req, res) => void res.status(201).json(await svc.addComment(u(res), p(req.params.id), req.body)));
  app.use('/api', api);

  app.use((e: unknown, req: Request, res: Response, _next: NextFunction) => {
    const { status, body } = errorBody(e);
    if (status === 500) log('error', 'unhandled', { path: req.path, err: String((e as Error)?.stack ?? e) });
    res.status(status).json(body);
  });

  const http = createHttp(app);
  const timeout = opts.presenceTimeoutMs ?? 20000;
  const io = new Server(http, {
    // WebSocket-only: no long-polling, so multiple instances need no sticky sessions.
    transports: ['websocket'],
    cors: opts.corsOrigin ? { origin: opts.corsOrigin, credentials: true } : undefined,
    maxHttpBufferSize: 16 * 1024,
    pingInterval: Math.max(1000, Math.floor(timeout / 2)),
    pingTimeout: Math.max(1000, Math.ceil(timeout / 2)),
  });
  svc.setIo(io);

  io.use((socket, next) => {
    try {
      socket.data.user = verifyToken(socket.handshake.auth?.token);
      next();
    } catch (e) {
      next(e as Error);
    }
  });

  const boardIdSchema = z.object({ boardId: id });
  const typingSchema = z.object({ boardId: id, cardId: z.string().max(24).optional() });

  io.on('connection', (socket: Socket) => {
    const user = socket.data.user as AuthUser;
    let windowStart = Date.now();
    let count = 0;
    // shortcut: fixed 1s window per socket; move to a shared Redis limiter if abuse spans connections.
    const limited = () => {
      if (Date.now() - windowStart > 1000) [windowStart, count] = [Date.now(), 0];
      return ++count > 30;
    };

    const handle = (event: string, fn: (payload: unknown) => Promise<unknown>) =>
      socket.on(event, async (payload: unknown, ack?: unknown) => {
        const reply = typeof ack === 'function' ? (ack as (r: unknown) => void) : () => {};
        if (limited()) return reply({ ok: false, error: { code: 'RATE_LIMITED', message: 'Too many events' } });
        const operationId = (payload as { operationId?: string })?.operationId;
        try {
          reply({ ok: true, data: await fn(payload) });
          log('info', 'socket', { event, userId: user.id, operationId, ok: true });
        } catch (e) {
          const { status, body } = errorBody(e);
          if (status === 500) log('error', 'socket unhandled', { event, err: String((e as Error)?.stack ?? e) });
          log('info', 'socket', { event, userId: user.id, operationId, ok: false, code: body.code });
          reply({ ok: false, error: body });
        }
      });

    handle('board:join', async (payload) => {
      const { boardId } = boardIdSchema.parse(payload);
      await svc.requireRole(boardId, user, 'viewer');
      await socket.join(room(boardId));
      await presence(boardId.toString());
      return { boardId };
    });
    handle('board:leave', async (payload) => {
      const { boardId } = boardIdSchema.parse(payload);
      await socket.leave(room(boardId));
      await presence(boardId.toString());
      return { boardId };
    });
    handle('card:create', (p) => svc.createCard(user, p));
    handle('card:update', (p) => svc.updateCard(user, p));
    handle('card:move', (p) => svc.moveCard(user, p));
    handle('card:delete', (p) => svc.deleteCard(user, p));

    for (const [event, typing] of [['typing:start', true], ['typing:stop', false]] as const) {
      socket.on(event, (payload: unknown) => {
        const r = typingSchema.safeParse(payload);
        if (limited() || !r.success || !socket.rooms.has(room(r.data.boardId))) return;
        socket.to(room(r.data.boardId)).emit('typing:update', { boardId: r.data.boardId, cardId: r.data.cardId, userId: user.id, name: user.name, typing });
      });
    }

    socket.on('disconnecting', () => {
      const boards = [...socket.rooms].filter((r) => r.startsWith('board:')).map((r) => r.slice(6));
      socket.once('disconnect', () => {
        for (const b of boards) {
          io.to(room(b)).emit('typing:update', { boardId: b, userId: user.id, name: user.name, typing: false });
          presence(b).catch((e) => log('error', 'presence', { err: String(e) }));
        }
      });
    });
  });

  return { app, http, io };
}
