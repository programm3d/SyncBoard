import type { AddressInfo } from 'node:net';
import { io as connect, type Socket } from 'socket.io-client';
import request from 'supertest';
import { client, connectDb, db } from '../src/db.js';
import { createServer } from '../src/server.js';

// Base URL without a database name; each test file uses its own database.
export const MONGO = process.env.TEST_MONGO_URL ?? 'mongodb://localhost:27017';
export const REDIS = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379';
export const mongoDb = (name: string) => `${MONGO}/${name}`;

/** Boots one in-process server against a fresh database. */
export async function boot(dbName: string, opts: { presenceTimeoutMs?: number } = {}) {
  await connectDb(mongoDb(dbName));
  await db.dropDatabase();
  await client.close();
  await connectDb(mongoDb(dbName)); // recreate indexes after the drop
  const s = createServer(opts);
  await new Promise<void>((r) => s.http.listen(0, r));
  const url = `http://localhost:${(s.http.address() as AddressInfo).port}`;
  const close = async () => {
    await s.io.close();
    await client.close();
  };
  return { ...s, url, api: request(s.app), close };
}

let n = 0;
export async function newUser(api: ReturnType<typeof request>, name = 'User') {
  const email = `${name.toLowerCase()}${++n}-${Date.now()}@test.dev`;
  const res = await api.post('/api/auth/register').send({ name, email, password: 'password123' }).expect(201);
  return { token: res.body.token as string, id: res.body.user.id as string, name, email };
}

export const auth = (t: string) => ({ authorization: `Bearer ${t}` });

export function socketFor(url: string, token: string): Promise<Socket> {
  const s = connect(url, { auth: { token }, transports: ['websocket'], forceNew: true, reconnection: false });
  return new Promise((resolve, reject) => {
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
  });
}

// biome-ignore lint/suspicious/noExplicitAny: test ack payloads are loosely typed
export const emit = (s: Socket, event: string, payload: unknown): Promise<any> => s.emitWithAck(event, payload);

/** Resolves with the next `event` payload that matches. */
// biome-ignore lint/suspicious/noExplicitAny: test event payloads are loosely typed
export const next = <T = any>(s: Socket, event: string, match: (p: T) => boolean = () => true, ms = 5000): Promise<T> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), ms);
    const h = (p: T) => {
      if (!match(p)) return;
      clearTimeout(t);
      s.off(event, h);
      resolve(p);
    };
    s.on(event, h);
  });
