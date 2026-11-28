import type { FastifyInstance, FastifyReply } from 'fastify';
import { requireAdmin, requireUser, type AppContext } from '../app.ts';
import { SESSION_COOKIE, clearSessionCookie, setSessionCookie, toPublicUser, validateUsername } from '../auth.ts';
import { randomToken, verifyPassword } from '../lib/crypto.ts';
import type { UserSettings } from '../shared/types.ts';
import { logger } from '../lib/log.ts';
import { effectiveSettings } from './dashboard.ts';

const log = logger('auth');

function sanitizeSettings(input: any, previous: UserSettings): UserSettings {
  const out: UserSettings = { ...previous };
  if (typeof input?.theme === 'string') out.theme = input.theme.slice(0, 64);
  if (Array.isArray(input?.customThemes)) out.customThemes = input.customThemes.slice(0, 30);
  if (typeof input?.searchEngine === 'string') out.searchEngine = input.searchEngine.slice(0, 64);
  if (typeof input?.openLinksInNewTab === 'boolean') out.openLinksInNewTab = input.openLinksInNewTab;
  if (typeof input?.greeting === 'boolean') out.greeting = input.greeting;
  if (JSON.stringify(out).length > 200_000) throw new Error('Einstellungen zu groß');
  return out;
}

export const authRoutes = (ctx: AppContext) => async (app: FastifyInstance) => {
  const { auth } = ctx;

  app.get('/auth/state', async (req) => ({
    setupRequired: auth.userCount() === 0,
    passwordLogin: ctx.passwordLogin,
    // the name chosen under "Allgemein", so the sign-in screen does not say "Kompass" after a rename
    title: effectiveSettings(ctx).title,
    user: req.user ? toPublicUser(req.user) : null,
  }));

  const passwordLoginOff = async (_req: unknown, reply: FastifyReply) => {
    if (!ctx.passwordLogin) return reply.status(403).send({ error: 'Anmeldung per Passwort ist deaktiviert – koppel das Gerät mit „kompass pair“ auf dem Server' });
  };

  app.post('/auth/setup', { preHandler: passwordLoginOff }, async (req, reply) => {
    if (auth.userCount() > 0) return reply.status(409).send({ error: 'Ersteinrichtung bereits abgeschlossen' });
    const b = req.body as any;
    const user = await auth.createUser(b?.username, b?.password, b?.displayName, true);
    log.info(`Ersteinrichtung abgeschlossen, Administrator "${user.username}" angelegt`, { ip: req.ip });
    setSessionCookie(req, reply, auth.createSession(user.id, req.headers['user-agent']));
    return { user: toPublicUser(user) };
  });

  app.post('/auth/login', { preHandler: passwordLoginOff }, async (req, reply) => {
    const b = req.body as any;
    let user;
    try {
      user = await auth.login(b?.username, b?.password, req.ip);
    } catch (err) {
      log.warn(`Anmeldung fehlgeschlagen für "${String(b?.username ?? '').slice(0, 40)}": ${(err as Error).message}`, { ip: req.ip });
      throw err;
    }
    log.info(`"${user.username}" hat sich angemeldet`, { ip: req.ip, secure: req.protocol === 'https' });
    setSessionCookie(req, reply, auth.createSession(user.id, req.headers['user-agent']));
    return { user: toPublicUser(user) };
  });

  app.post('/auth/pair', async (req, reply) => {
    const code = String((req.body as any)?.code ?? '');
    const user = code ? auth.redeemPairCode(code, req.headers['user-agent']) : undefined;
    if (!user) {
      log.warn('Kopplung mit ungültigem oder abgelaufenem Link', { ip: req.ip });
      throw new Error('Der Link ist ungültig, abgelaufen oder wurde schon benutzt – lass dir einen neuen erzeugen');
    }
    // A device that was signed in before (maybe as someone else) drops that session.
    const previous = req.cookies[SESSION_COOKIE];
    if (previous) auth.destroySession(previous);
    log.info(`Neues Gerät für "${user.username}" gekoppelt`, { ip: req.ip, browser: req.headers['user-agent']?.slice(0, 160) });
    setSessionCookie(req, reply, auth.createSession(user.id, req.headers['user-agent']));
    return { user: toPublicUser(user) };
  });

  app.post('/auth/logout', async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) auth.destroySession(token);
    if (req.user) log.info(`"${req.user.username}" hat sich abgemeldet`);
    clearSessionCookie(reply);
    return { ok: true };
  });

  // ----- own account -----

  app.put('/me', { preHandler: requireUser }, async (req) => {
    const b = req.body as any;
    const u = req.user!;
    const displayName = typeof b?.displayName === 'string' && b.displayName.trim() ? b.displayName.trim().slice(0, 64) : u.display_name;
    const settings = sanitizeSettings(b?.settings ?? {}, JSON.parse(u.settings || '{}'));
    ctx.db.prepare('UPDATE users SET display_name = ?, settings = ? WHERE id = ?').run(displayName, JSON.stringify(settings), u.id);
    return { user: toPublicUser(auth.getUser(u.id)!) };
  });

  app.put('/me/password', { preHandler: requireUser }, async (req) => {
    const b = req.body as any;
    if (!(await verifyPassword(String(b?.current ?? ''), req.user!.password_hash))) throw new Error('Aktuelles Passwort ist falsch');
    await auth.setPassword(req.user!.id, b?.next);
    auth.destroyUserSessions(req.user!.id, req.cookies[SESSION_COOKIE]);
    log.info(`"${req.user!.username}" hat das Passwort geändert`);
    return { ok: true };
  });

  app.get('/me/sessions', { preHandler: requireUser }, async (req) => ({ sessions: auth.listSessions(req.user!.id, req.cookies[SESSION_COOKIE]) }));

  app.delete('/me/sessions/:id', { preHandler: requireUser }, async (req) => {
    if (!auth.destroySessionById(req.user!.id, String((req.params as any).id))) throw new Error('Gerät nicht gefunden');
    log.info(`"${req.user!.username}" hat ein Gerät abgemeldet`);
    return { ok: true };
  });

  app.post('/me/logout-others', { preHandler: requireUser }, async (req) => {
    auth.destroyUserSessions(req.user!.id, req.cookies[SESSION_COOKIE]);
    return { ok: true };
  });

  // ----- user management (admin) -----

  app.get('/users', { preHandler: requireAdmin }, async () => {
    const activity = auth.activity();
    return { users: auth.listUsers().map((u) => ({ ...toPublicUser(u), ...(activity.get(u.id) ?? { devices: 0 }) })) };
  });

  app.post('/users', { preHandler: requireAdmin }, async (req) => {
    const b = req.body as any;
    // Without password sign-in, new users only get devices via `kompass pair` – no password needed.
    const password = !ctx.passwordLogin && !b?.password ? randomToken() : b?.password;
    const user = await auth.createUser(b?.username, password, b?.displayName, Boolean(b?.isAdmin));
    log.info(`Benutzer "${user.username}" angelegt${user.is_admin ? ' (Admin)' : ''} von "${req.user!.username}"`);
    return { user: toPublicUser(user) };
  });

  app.put('/users/:id', { preHandler: requireAdmin }, async (req) => {
    const id = Number((req.params as any).id);
    const b = req.body as any;
    const user = auth.getUser(id);
    if (!user) throw new Error('Benutzer nicht gefunden');
    const admins = auth.listUsers().filter((u) => u.is_admin).length;
    const isAdmin = typeof b?.isAdmin === 'boolean' ? b.isAdmin : Boolean(user.is_admin);
    if (user.is_admin && !isAdmin && admins <= 1) throw new Error('Es muss mindestens einen Administrator geben');
    const username = b?.username ? validateUsername(b.username) : user.username;
    if (username.toLowerCase() !== user.username.toLowerCase() && auth.getUserByName(username)) throw new Error('Benutzername bereits vergeben');
    ctx.db
      .prepare('UPDATE users SET username = ?, display_name = ?, is_admin = ? WHERE id = ?')
      .run(username, String(b?.displayName ?? user.display_name).trim() || username, isAdmin ? 1 : 0, id);
    log.info(`Benutzer "${username}" geändert von "${req.user!.username}"`, { admin: isAdmin, passwordReset: Boolean(b?.password) });
    if (b?.password) {
      await auth.setPassword(id, b.password);
      auth.destroyUserSessions(id, id === req.user!.id ? req.cookies[SESSION_COOKIE] : undefined);
    }
    return { user: toPublicUser(auth.getUser(id)!) };
  });

  // Same one-time link as `kompass pair`, for admins who are already signed in somewhere.
  app.post('/users/:id/pair', { preHandler: requireAdmin }, async (req) => {
    const user = auth.getUser(Number((req.params as any).id));
    if (!user) throw new Error('Benutzer nicht gefunden');
    log.info(`"${req.user!.username}" hat einen Kopplungs-Link für "${user.username}" erzeugt`);
    return auth.createPairLink(user.id);
  });

  // An admin sees and signs out any user's devices (e.g. a family member's lost phone).
  app.get('/users/:id/sessions', { preHandler: requireAdmin }, async (req) => ({
    sessions: auth.listSessions(Number((req.params as any).id), req.cookies[SESSION_COOKIE]),
  }));

  app.delete('/users/:id/sessions/:sid', { preHandler: requireAdmin }, async (req) => {
    const { id, sid } = req.params as any;
    if (!auth.destroySessionById(Number(id), String(sid))) throw new Error('Gerät nicht gefunden');
    log.info(`"${req.user!.username}" hat ein Gerät von Benutzer ${id} abgemeldet`);
    return { ok: true };
  });

  app.post('/pair-status', { preHandler: requireAdmin }, async (req) => auth.pairStatus(String((req.body as any)?.code ?? '')));

  app.delete('/users/:id', { preHandler: requireAdmin }, async (req) => {
    const id = Number((req.params as any).id);
    if (id === req.user!.id) throw new Error('Du kannst dich nicht selbst löschen');
    const victim = auth.getUser(id);
    ctx.db.prepare('DELETE FROM users WHERE id = ?').run(id);
    if (victim) log.info(`Benutzer "${victim.username}" gelöscht von "${req.user!.username}"`);
    return { ok: true };
  });
};
