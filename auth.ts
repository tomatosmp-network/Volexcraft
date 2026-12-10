import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { config } from '../config';
import { store, UserRecord } from './store';

export interface TokenPayload {
  userId: string;
  username: string;
  isGuest: boolean;
  issuedAt: number;
  expiresAt: number;
}

export interface AuthedRequest extends Request {
  user?: UserRecord;
  token?: string;
}

const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const revokedTokens = new Set<string>();

function sign(payloadB64: string): string {
  return crypto
    .createHmac('sha256', config.sessionSecret)
    .update(payloadB64)
    .digest('base64url');
}

export function signSessionToken(user: UserRecord): string {
  const now = Date.now();
  const payload: TokenPayload = {
    userId: user.id,
    username: user.username,
    isGuest: user.isGuest,
    issuedAt: now,
    expiresAt: now + TOKEN_TTL_MS,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${payloadB64}.${sign(payloadB64)}`;
}

export function verifySessionToken(token: unknown): TokenPayload | null {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  if (revokedTokens.has(token)) return null;
  const [payloadB64, sig] = token.split('.');
  if (!payloadB64 || !sig) return null;

  const expected = sign(payloadB64);
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as TokenPayload;
    if (!parsed.userId || Date.now() > parsed.expiresAt) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function revokeSessionToken(token: string): void {
  revokedTokens.add(token);
}

export function formatPublicUser(user: UserRecord) {
  return {
    id: user.id,
    playerId: user.id,
    username: user.username,
    friendCode: user.friendCode,
    isGuest: user.isGuest,
    skinId: user.skinId,
    coins: user.coins,
    settings: user.settings,
    stats: user.stats,
    unlockedPacks: user.unlockedPacks,
    lastSeen: user.lastSeen,
  };
}

export async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): Promise<void> {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const payload = verifySessionToken(token);
  if (!payload) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  const user = await store.getUserById(payload.userId);
  if (!user) {
    res.status(401).json({ error: 'Session user no longer exists' });
    return;
  }
  req.user = user;
  req.token = token;
  next();
}
