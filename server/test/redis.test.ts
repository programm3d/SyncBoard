import { type ChildProcess, spawn } from 'node:child_process';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { MONGO, REDIS, emit, next, socketFor } from './helpers.js';

// Two real server processes sharing MongoDB and Redis: a change on one must reach clients on the other.
const procs: ChildProcess[] = [];
const ports = [4101, 4102];

function start(port: number) {
  const p = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: { ...process.env, PORT: String(port), MONGO_URL: `${MONGO}/syncboard_test_redis`, REDIS_URL: REDIS, JWT_SECRET: 'test-secret' },
  });
  procs.push(p);
  return new Promise<void>((resolve, reject) => {
    p.stdout?.on('data', (d) => String(d).includes('"listening"') && resolve());
    p.stderr?.on('data', (d) => console.error(String(d)));
    p.once('exit', (code) => reject(new Error(`server exited ${code}`)));
  });
}

beforeAll(() => Promise.all(ports.map(start)));
afterAll(() => {
  for (const p of procs) p.kill();
});

const post = async (port: number, path: string, body: unknown, token?: string) => {
  const r = await fetch(`http://localhost:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return r.json();
};

it('broadcasts card changes and presence across two instances', async () => {
  const email = `x${Date.now()}@test.dev`;
  const { token } = await post(ports[0], '/api/auth/register', { name: 'X', email, password: 'password123' });
  const board = await post(ports[0], '/api/boards', { name: 'Scale' }, token);
  const columns = (await (await fetch(`http://localhost:${ports[1]}/api/boards/${board._id}`, { headers: { authorization: `Bearer ${token}` } })).json()).columns;

  const a = await socketFor(`http://localhost:${ports[0]}`, token);
  const b = await socketFor(`http://localhost:${ports[1]}`, token);
  await emit(b, 'board:join', { boardId: board._id });
  const presence = next(b, 'presence:update', (p) => p.users[0]?.sessions === 2);
  await emit(a, 'board:join', { boardId: board._id });
  await presence; // sessions on both instances are counted together

  const changed = next(b, 'card:changed');
  const r = await emit(a, 'card:create', { boardId: board._id, operationId: 'x-1', card: { columnId: columns[0]._id, title: 'Cross' } });
  expect(r.ok).toBe(true);
  expect(await changed).toMatchObject({ type: 'created', card: { title: 'Cross' } });
  a.close();
  b.close();
});
