import { createHash, randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { ObjectId } from 'mongodb';
import { z } from 'zod';
import { col } from './db.js';
import { AppError } from './service.js';

export interface AuthUser { id: ObjectId; name: string }

const ACCESS_TTL = '15m';
const REFRESH_DAYS = 30;
const COOKIE = 'sb_refresh';

const secret = () => {
  const s = process.env.JWT_SECRET;
  if (!s) throw new Error('JWT_SECRET is required');
  return s;
};

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const registerSchema = z.object({
  name: z.string().trim().min(1).max(80),
  email: z.email().max(200).transform((e) => e.toLowerCase()),
  password: z.string().min(8).max(200),
});
const loginSchema = z.object({ email: z.string().max(200).transform((e) => e.toLowerCase()), password: z.string().max(200) });

/** Issues a 15-minute access token and a rotating 30-day refresh token (httpOnly cookie, stored hashed). */
async function issue(res: Response, u: { _id: ObjectId; name: string }, family = new ObjectId()) {
  const refresh = randomBytes(32).toString('base64url');
  await col.refreshTokens().insertOne({
    _id: new ObjectId(), userId: u._id, family, hash: sha256(refresh), revokedAt: null,
    expiresAt: new Date(Date.now() + REFRESH_DAYS * 86400_000),
  });
  // Same-origin deploys use Strict; a split Netlify/Render deploy needs COOKIE_SAMESITE=none (which forces Secure).
  const sameSite = (process.env.COOKIE_SAMESITE ?? 'strict') as 'strict' | 'lax' | 'none';
  res.cookie(COOKIE, refresh, {
    httpOnly: true, sameSite, secure: sameSite === 'none' || process.env.COOKIE_SECURE === 'true',
    path: '/api/auth', maxAge: REFRESH_DAYS * 86400_000,
  });
  return {
    token: jwt.sign({ name: u.name }, secret(), { subject: u._id.toHexString(), expiresIn: ACCESS_TTL }),
    user: { id: u._id, name: u.name },
  };
}

const readCookie = (req: Request) =>
  req.headers.cookie?.split(';').map((c) => c.trim().split('=')).find(([k]) => k === COOKIE)?.[1];

export async function register(req: Request, res: Response) {
  const { name, email, password } = registerSchema.parse(req.body);
  const user = { _id: new ObjectId(), name, email, passwordHash: await bcrypt.hash(password, 12) };
  try {
    await col.users().insertOne(user);
  } catch (e) {
    if ((e as { code?: number }).code === 11000) throw new AppError(409, 'EMAIL_TAKEN', 'That email is already registered. Log in instead.');
    throw e;
  }
  return issue(res, user);
}

export async function login(req: Request, res: Response) {
  const { email, password } = loginSchema.parse(req.body);
  const user = await col.users().findOne({ email });
  if (!user || !(await bcrypt.compare(password, user.passwordHash))) throw new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is wrong.');
  return issue(res, user);
}

/** Rotates the refresh token. Presenting an already-rotated token revokes the whole family (likely theft). */
export async function refresh(req: Request, res: Response) {
  const raw = readCookie(req);
  const rt = raw ? await col.refreshTokens().findOne({ hash: sha256(raw) }) : null;
  if (!rt || rt.expiresAt < new Date()) throw new AppError(401, 'UNAUTHORIZED', 'Session expired. Log in again.');
  const now = new Date();
  const claimed = await col.refreshTokens().updateOne({ _id: rt._id, revokedAt: null }, { $set: { revokedAt: now } });
  if (!claimed.modifiedCount) {
    await col.refreshTokens().updateMany({ family: rt.family, revokedAt: null }, { $set: { revokedAt: now } });
    throw new AppError(401, 'UNAUTHORIZED', 'Session expired. Log in again.');
  }
  const user = await col.users().findOne({ _id: rt.userId });
  if (!user) throw new AppError(401, 'UNAUTHORIZED', 'Session expired. Log in again.');
  return issue(res, user, rt.family);
}

export async function logout(req: Request, res: Response) {
  const raw = readCookie(req);
  const rt = raw ? await col.refreshTokens().findOne({ hash: sha256(raw) }) : null;
  if (rt) await col.refreshTokens().updateMany({ family: rt.family, revokedAt: null }, { $set: { revokedAt: new Date() } });
  res.clearCookie(COOKIE, { path: '/api/auth' });
}

export function verifyToken(token: unknown): AuthUser {
  try {
    const p = jwt.verify(String(token), secret()) as jwt.JwtPayload;
    return { id: new ObjectId(p.sub), name: p.name };
  } catch {
    throw new AppError(401, 'UNAUTHORIZED', 'Invalid or expired token');
  }
}

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const h = req.headers.authorization;
  if (!h?.startsWith('Bearer ')) throw new AppError(401, 'UNAUTHORIZED', 'Missing token');
  res.locals.user = verifyToken(h.slice(7));
  next();
}
