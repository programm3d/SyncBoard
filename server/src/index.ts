import { createAdapter } from '@socket.io/redis-adapter';
import { createClient } from 'redis';
import { client, connectDb } from './db.js';
import { createServer, log } from './server.js';

const env = process.env;
if (!env.JWT_SECRET) throw new Error('JWT_SECRET is required');
await connectDb(env.MONGO_URL ?? 'mongodb://localhost:27017/syncboard');

const { http, io } = createServer({ corsOrigin: env.CORS_ORIGIN, presenceTimeoutMs: Number(env.PRESENCE_TIMEOUT_MS) || undefined });

// Redis only fans out broadcasts between instances; MongoDB stays the source of truth.
const redis = env.REDIS_URL ? [createClient({ url: env.REDIS_URL }), createClient({ url: env.REDIS_URL })] : [];
if (redis.length) {
  await Promise.all(redis.map((r) => r.connect()));
  io.adapter(createAdapter(redis[0], redis[1]));
}

const port = Number(env.PORT) || 4000;
http.listen(port, () => log('info', 'listening', { port, instance: env.INSTANCE_ID, redis: !!redis.length }));

const shutdown = async (signal: string) => {
  log('info', 'shutting down', { signal });
  await io.close(); // disconnects sockets and closes the HTTP server
  await Promise.all(redis.map((r) => r.quit()));
  await client.close();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
