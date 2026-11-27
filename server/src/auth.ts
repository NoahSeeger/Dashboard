import type { FastifyReply, FastifyRequest } from 'fastify';
import type { DB } from './db.ts';
import { hashPassword, randomToken, sha256, verifyPassword } from './lib/crypto.ts';
import { logger } from './lib/log.ts';
import type { UserPublic, UserSettings } from './shared/types.ts';

export const SESSION_COOKIE = 'kompass_session';
/** Browsers cap cookie lifetime at 400 days; the session slides forward on use. */
const SESSION_DAYS = 400;
const DAY = 86_400_000;
/** Pairing links are short-lived and work exactly once. */
const PAIR_MINUTES = 10;

export interface UserRow {
  id: number;
  username: string;
  display_name: string;
  password_hash: string;
  is_admin: number;
  settings: string;
  created_at: string;
}

export function toPublicUser(u: UserRow): UserPublic {
  return {
    id: u.id,
    username: u.username,
    displayName: u.display_name,
    isAdmin: Boolean(u.is_admin),
    createdAt: u.created_at,
    settings: JSON.parse(u.settings || '{}') as UserSettings,
  };
}

export function validateUsername(username: unknown): string {
  const u = String(username ?? '').trim();
  if (!/^[a-zA-Z0-9._-]{2,32}$/.test(u)) throw new Error('Benutzername: 2–32 Zeichen, nur Buchstaben, Zahlen, . _ -');
  return u;
}

export function validatePassword(password: unknown): string {
  const p = String(password ?? '');
  if (p.length < 8) throw new Error('Das Passwort muss mindestens 8 Zeichen lang sein');
  return p;
}

export class Auth {
  private failures = new Map<string, { count: number; until: number }>();

  private db: DB;
  constructor(db: DB) {
    this.db = db;
  }

  userCount(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM users').get() as any).n;
  }

  getUser(id: number): UserRow | undefined {
    return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  }

  getUserByName(username: string): UserRow | undefined {
    return this.db.prepare('SELECT * FROM users WHERE username = ?').get(username) as UserRow | undefined;
  }

  listUsers(): UserRow[] {
    return this.db.prepare('SELECT * FROM users ORDER BY is_admin DESC, username').all() as unknown as UserRow[];
  }

  async createUser(username: string, password: string, displayName: string, isAdmin: boolean): Promise<UserRow> {
    const name = validateUsername(username);
    if (this.getUserByName(name)) throw new Error('Dieser Benutzername ist bereits vergeben');
    const hash = await hashPassword(validatePassword(password));
    const r = this.db
      .prepare('INSERT INTO users (username, display_name, password_hash, is_admin) VALUES (?, ?, ?, ?)')
      .run(name, displayName?.trim() || name, hash, isAdmin ? 1 : 0);
    return this.getUser(Number(r.lastInsertRowid))!;
  }

  async setPassword(userId: number, password: string) {
    const hash = await hashPassword(validatePassword(password));
    this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, userId);
  }

  /** Throttle brute force: after 5 failures per IP+user, wait progressively longer. */
  async login(username: string, password: string, ip: string): Promise<UserRow> {
    const key = `${ip}|${String(username).toLowerCase()}`;
    const f = this.failures.get(key);
    if (f && f.until > Date.now()) throw new Error(`Zu viele Versuche – bitte ${Math.ceil((f.until - Date.now()) / 1000)} s warten`);
    const user = this.getUserByName(String(username ?? '').trim());
    const ok = user ? await verifyPassword(String(password ?? ''), user.password_hash) : false;
    if (!user || !ok) {
      const count = (f?.count ?? 0) + 1;
      this.failures.set(key, { count, until: count >= 5 ? Date.now() + Math.min(2 ** (count - 5), 300) * 1000 : 0 });
      if (count === 5) logger('auth').warn(`5 Fehlversuche für "${String(username).slice(0, 40)}" – weitere Versuche werden gebremst`, { ip });
      throw new Error('Benutzername oder Passwort falsch');
    }
    this.failures.delete(key);
    return user;
  }

  createSession(userId: number, userAgent?: string): string {
    const token = randomToken();
    const now = Date.now();
    this.db
      .prepare('INSERT INTO sessions (token_hash, user_id, user_agent, created_at, last_seen, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(sha256(token), userId, userAgent?.slice(0, 200) ?? null, now, now, now + SESSION_DAYS * DAY);
    return token;
  }

  /** Returns the user for a session token and whether the cookie should be refreshed. */
  resolveSession(token: string): { user: UserRow; refresh: boolean } | null {
    const hash = sha256(token);
    const s = this.db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(hash) as any;
    if (!s) return null;
    const now = Date.now();
    if (s.expires_at < now) {
      this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash);
      return null;
    }
    const user = this.getUser(s.user_id);
    if (!user) return null;
    const refresh = now - s.last_seen > DAY;
    if (refresh) this.db.prepare('UPDATE sessions SET last_seen = ?, expires_at = ? WHERE token_hash = ?').run(now, now + SESSION_DAYS * DAY, hash);
    return { user, refresh };
  }

  /** A one-time code (128 bit) that signs in one device as this user, see `kompass pair`. */
  createPairCode(userId: number): string {
    return this.createPairLink(userId).code;
  }

  createPairLink(userId: number): { code: string; expiresAt: number } {
    const code = randomToken(16);
    const now = Date.now();
    const expiresAt = now + PAIR_MINUTES * 60_000;
    this.db.prepare('DELETE FROM pair_codes WHERE expires_at < ?').run(now);
    this.db.prepare('INSERT INTO pair_codes (code_hash, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(code), userId, expiresAt);
    return { code, expiresAt };
  }

  /** Marks the code used – atomically, so it works exactly once – and returns its user if it was still valid. */
  redeemPairCode(code: string, userAgent?: string): UserRow | undefined {
    const row = this.db
      .prepare('UPDATE pair_codes SET used_at = ?, used_by = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at >= ? RETURNING user_id')
      .get(Date.now(), userAgent?.slice(0, 200) ?? '', sha256(code), Date.now()) as { user_id: number } | undefined;
    return row ? this.getUser(row.user_id) : undefined;
  }

  /** For the admin who created the link: still waiting, used (by which browser) or expired. */
  pairStatus(code: string): { status: 'pending' | 'used' | 'expired'; usedBy?: string } {
    const row = this.db.prepare('SELECT expires_at, used_at, used_by FROM pair_codes WHERE code_hash = ?').get(sha256(code)) as
      | { expires_at: number; used_at: number | null; used_by: string | null }
      | undefined;
    if (row?.used_at) return { status: 'used', usedBy: row.used_by ?? '' };
    return { status: row && row.expires_at >= Date.now() ? 'pending' : 'expired' };
  }

  destroySession(token: string) {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  }

  /** Per user: number of signed-in devices and when one was last used. */
  activity(): Map<number, { devices: number; lastSeen: number }> {
    const rows = this.db
      .prepare('SELECT user_id, COUNT(*) AS devices, MAX(last_seen) AS lastSeen FROM sessions WHERE expires_at >= ? GROUP BY user_id')
      .all(Date.now()) as { user_id: number; devices: number; lastSeen: number }[];
    return new Map(rows.map((r) => [r.user_id, { devices: r.devices, lastSeen: r.lastSeen }]));
  }

  /** Signed-in devices of a user; `id` is a prefix of the token hash (never the token). */
  listSessions(userId: number, currentToken?: string) {
    const current = currentToken ? sha256(currentToken) : '';
    const rows = this.db
      .prepare('SELECT token_hash, user_agent, created_at, last_seen FROM sessions WHERE user_id = ? AND expires_at >= ? ORDER BY last_seen DESC')
      .all(userId, Date.now()) as { token_hash: string; user_agent: string | null; created_at: number; last_seen: number }[];
    return rows.map((r) => ({
      id: r.token_hash.slice(0, 16),
      userAgent: r.user_agent ?? '',
      createdAt: r.created_at,
      lastSeen: r.last_seen,
      current: r.token_hash === current,
    }));
  }

  destroySessionById(userId: number, id: string): boolean {
    if (!/^[0-9a-f]{16}$/.test(id)) return false;
    return Number(this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND substr(token_hash, 1, 16) = ?').run(userId, id).changes) > 0;
  }

  destroyUserSessions(userId: number, exceptToken?: string) {
    if (exceptToken) this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(userId, sha256(exceptToken));
    else this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }

  cleanup() {
    this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  }
}

export function setSessionCookie(req: FastifyRequest, reply: FastifyReply, token: string) {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: req.protocol === 'https',
    maxAge: SESSION_DAYS * 86400,
  });
}

export function clearSessionCookie(reply: FastifyReply) {
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
}
