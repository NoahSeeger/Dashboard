import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.ts';

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'kompass-api-'));
  writeFileSync(join(dir, 'kompass.yaml'), 'services:\n  - id: website\n    type: website\n    name: Router\n    url: http://127.0.0.1:1\n');
  const { app } = await buildApp({ configDir: dir, healthChecks: false, passwordLogin: true });
  return app;
}

function cookieOf(res: { headers: Record<string, any> }) {
  const c = res.headers['set-cookie'];
  return (Array.isArray(c) ? c[0] : c).split(';')[0];
}

test('setup, session cookie, users and per-user dashboards', async () => {
  const app = await setup();
  let r = await app.inject({ url: '/api/auth/state' });
  assert.equal(r.json().setupRequired, true);

  r = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'admin', password: 'kurz' } });
  assert.equal(r.statusCode, 400, 'short passwords are rejected');

  r = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'admin', password: 'geheim123' } });
  assert.equal(r.statusCode, 200);
  const admin = cookieOf(r);
  assert.match(String(r.headers['set-cookie']), /Max-Age=34560000/, 'session survives browser restarts (400 days)');
  assert.match(String(r.headers['set-cookie']), /HttpOnly/);

  r = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'x', password: 'geheim123' } });
  assert.equal(r.statusCode, 409, 'setup only once');

  // unauthenticated access is refused
  assert.equal((await app.inject({ url: '/api/bootstrap' })).statusCode, 401);

  r = await app.inject({ url: '/api/bootstrap', headers: { cookie: admin } });
  assert.equal(r.statusCode, 200);
  const boot = r.json();
  assert.equal(boot.services[0].source, 'file');
  assert.ok(boot.integrations.length > 20);
  assert.equal(boot.dashboard.pages[0].widgets.some((w: any) => w.service === 'website'), true, 'default dashboard contains service widgets');

  // admin creates a regular user
  r = await app.inject({ method: 'POST', url: '/api/users', headers: { cookie: admin }, payload: { username: 'sam', password: 'passwort1' } });
  assert.equal(r.statusCode, 200);
  r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'sam', password: 'passwort1' } });
  const sam = cookieOf(r);
  assert.equal((await app.inject({ url: '/api/users', headers: { cookie: sam } })).statusCode, 403, 'non-admins cannot manage users');
  assert.equal((await app.inject({ method: 'POST', url: '/api/services', headers: { cookie: sam }, payload: {} })).statusCode, 403);

  // dashboards are per user
  const own = { pages: [{ id: 'p', name: 'Meins', widgets: [] }] };
  await app.inject({ method: 'PUT', url: '/api/dashboard', headers: { cookie: sam }, payload: { dashboard: own } });
  assert.equal((await app.inject({ url: '/api/dashboard', headers: { cookie: sam } })).json().dashboard.pages[0].name, 'Meins');
  assert.notEqual((await app.inject({ url: '/api/dashboard', headers: { cookie: admin } })).json().dashboard.pages[0].name, 'Meins');

  // wrong password
  r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'sam', password: 'falsch' } });
  assert.equal(r.statusCode, 400);

  // logout invalidates the session
  await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: sam } });
  assert.equal((await app.inject({ url: '/api/bootstrap', headers: { cookie: sam } })).statusCode, 401);
  await app.close();
});

test('services: secrets are stored encrypted and never returned', async () => {
  const app = await setup();
  const r0 = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'admin', password: 'geheim123' } });
  const cookie = cookieOf(r0);
  let r = await app.inject({
    method: 'POST',
    url: '/api/services',
    headers: { cookie },
    payload: { type: 'sonarr', name: 'Sonarr', url: 'http://sonarr:8989', config: { apiKey: 'topsecret' } },
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().service.config.apiKey, true);
  assert.ok(!r.body.includes('topsecret'));

  // updating with an empty secret keeps the stored one
  r = await app.inject({ method: 'PUT', url: '/api/services/sonarr', headers: { cookie }, payload: { name: 'Sonarr 2', url: 'http://sonarr:8989', config: { apiKey: '' } } });
  assert.equal(r.json().service.config.apiKey, true);

  r = await app.inject({ url: '/api/services/export', headers: { cookie } });
  assert.match(r.body, /SONARR_API_KEY/);
  assert.ok(!r.body.includes('topsecret'));

  // file-managed services cannot be edited in the UI
  r = await app.inject({ method: 'DELETE', url: '/api/services/website', headers: { cookie } });
  assert.equal(r.statusCode, 400);

  // builtin widget works without a service
  r = await app.inject({ method: 'POST', url: '/api/widget', headers: { cookie }, payload: { service: 'clock', builtin: true, widget: 'clock' } });
  assert.equal(r.json().data.blocks[0].type, 'clock');
  await app.close();
});

test('AI search: claude.ai mode by default, API key is stored but never returned', async () => {
  const app = await setup();
  const r0 = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'admin', password: 'geheim123' } });
  const cookie = cookieOf(r0);
  let r = await app.inject({ url: '/api/bootstrap', headers: { cookie } });
  assert.equal(r.json().ai.mode, 'website', 'works with an existing Claude plan out of the box');
  assert.equal(r.json().ai.available, false);
  r = await app.inject({ method: 'POST', url: '/api/ai/ask', headers: { cookie }, payload: { question: 'hallo' } });
  assert.equal(r.statusCode, 403, 'no API calls in website mode');

  r = await app.inject({ method: 'PUT', url: '/api/ai/settings', headers: { cookie }, payload: { ai: { mode: 'api', apiKey: 'sk-ant-supersecret', model: 'claude-opus-5-5' } } });
  assert.equal(r.json().ai.hasKey, true);
  assert.equal(r.json().ai.keySource, 'ui');
  assert.ok(!r.body.includes('supersecret'));
  r = await app.inject({ url: '/api/bootstrap', headers: { cookie } });
  assert.equal(r.json().ai.available, true);
  assert.ok(!r.body.includes('supersecret'));

  // unknown models are ignored
  r = await app.inject({ method: 'PUT', url: '/api/ai/settings', headers: { cookie }, payload: { ai: { model: 'gpt-x' } } });
  assert.equal(r.json().ai.model, 'claude-opus-5-5');
  await app.close();
});

test('X-Forwarded-For is ignored unless a proxy is trusted (login throttle cannot be dodged)', async () => {
  const app = await setup();
  await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'admin', password: 'geheim123' } });
  const attempt = (ip: string) =>
    app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'x-forwarded-for': ip }, payload: { username: 'admin', password: 'falsch' } });
  for (let i = 1; i <= 5; i++) await attempt(`203.0.113.${i}`);
  assert.match((await attempt('203.0.113.99')).json().error, /Zu viele Versuche/);
  await app.close();
});

test('unexpected errors become a 500 without internals; validation errors stay 400', async () => {
  const app = await setup();
  app.get('/api/boom', async () => (undefined as any).secretInternals);
  app.get('/api/invalid', async () => {
    throw new Error('Name fehlt');
  });
  let r = await app.inject({ url: '/api/boom' });
  assert.equal(r.statusCode, 500);
  assert.doesNotMatch(r.body, /secretInternals|undefined/);
  r = await app.inject({ url: '/api/invalid' });
  assert.equal(r.statusCode, 400);
  assert.equal(r.json().error, 'Name fehlt');
  await app.close();
});

test('without a session only the bare minimum answers; security headers are set', async () => {
  const app = await setup();
  assert.equal((await app.inject({ url: '/api/icons/jellyfin' })).statusCode, 401, 'icons trigger downloads – login only');
  assert.equal((await app.inject({ method: 'POST', url: '/api/client-error', payload: { message: 'spam' } })).statusCode, 401);
  const r = await app.inject({ url: '/healthz' });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['x-frame-options'], 'DENY');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.match(String(r.headers['content-security-policy']), /script-src 'self'/);
  await app.close();
});

test('pairing links sign in a device exactly once and expire', async () => {
  const { app, ctx } = await buildApp({ configDir: mkdtempSync(join(tmpdir(), 'kompass-pair-')), healthChecks: false });
  const user = await ctx.auth.createUser('nowisch', 'egal-lang-1', 'Noah', true);

  const code = ctx.auth.createPairCode(user.id);
  let r = await app.inject({ method: 'POST', url: '/api/auth/pair', payload: { code } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().user.username, 'nowisch');
  assert.equal((await app.inject({ url: '/api/bootstrap', headers: { cookie: cookieOf(r) } })).statusCode, 200);

  const first = cookieOf(r);
  r = await app.inject({ method: 'POST', url: '/api/auth/pair', headers: { cookie: first }, payload: { code: ctx.auth.createPairCode(user.id) } });
  assert.equal((await app.inject({ url: '/api/bootstrap', headers: { cookie: first } })).statusCode, 401, 'pairing again replaces the old session');
  assert.equal(ctx.auth.listSessions(user.id).length, 1);

  r = await app.inject({ method: 'POST', url: '/api/auth/pair', payload: { code } });
  assert.equal(r.statusCode, 400, 'a link works only once');
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/pair', payload: {} })).statusCode, 400);

  const old = ctx.auth.createPairCode(user.id);
  ctx.db.prepare('UPDATE pair_codes SET expires_at = 0').run();
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/pair', payload: { code: old } })).statusCode, 400, 'expired');
  await app.close();
});

test('password login is off by default: no setup, no login, only pairing', async () => {
  const { app, ctx } = await buildApp({ configDir: mkdtempSync(join(tmpdir(), 'kompass-nopw-')), healthChecks: false });
  assert.equal((await app.inject({ url: '/api/auth/state' })).json().passwordLogin, false);
  let r = await app.inject({ method: 'POST', url: '/api/auth/setup', payload: { username: 'eve', password: 'geheim123' } });
  assert.equal(r.statusCode, 403, 'nobody can claim a fresh install from the network');
  assert.equal(ctx.auth.userCount(), 0);
  await ctx.auth.createUser('nowisch', 'geheim123', '', true);
  r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'nowisch', password: 'geheim123' } });
  assert.equal(r.statusCode, 403, 'even the right password is refused');
  assert.equal(r.headers['set-cookie'], undefined);
  await app.close();
});

test('devices: list own sessions and sign out a single one', async () => {
  const { app, ctx } = await buildApp({ configDir: mkdtempSync(join(tmpdir(), 'kompass-dev-')), healthChecks: false });
  const me = await ctx.auth.createUser('nowisch', 'egal-lang-1', '', true);
  const other = await ctx.auth.createUser('sam', 'egal-lang-1', '', false);
  const pair = async (id: number, ua: string) =>
    cookieOf(await app.inject({ method: 'POST', url: '/api/auth/pair', headers: { 'user-agent': ua }, payload: { code: ctx.auth.createPairCode(id) } }));
  const laptop = await pair(me.id, 'Laptop');
  const phone = await pair(me.id, 'Phone');
  const sams = await pair(other.id, 'Sam');

  const list = (await app.inject({ url: '/api/me/sessions', headers: { cookie: laptop } })).json().sessions;
  assert.equal(list.length, 2, 'only own devices');
  assert.deepEqual(list.map((d: any) => [d.userAgent, d.current]).sort(), [['Laptop', true], ['Phone', false]]);
  const phoneId = list.find((d: any) => d.userAgent === 'Phone').id;

  const samsId = (await app.inject({ url: '/api/me/sessions', headers: { cookie: sams } })).json().sessions[0].id;
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/me/sessions/${samsId}`, headers: { cookie: laptop } })).statusCode, 400, 'not someone else\'s');
  assert.equal((await app.inject({ url: '/api/bootstrap', headers: { cookie: sams } })).statusCode, 200);

  assert.equal((await app.inject({ method: 'DELETE', url: `/api/me/sessions/${phoneId}`, headers: { cookie: laptop } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/bootstrap', headers: { cookie: phone } })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/bootstrap', headers: { cookie: laptop } })).statusCode, 200);
  await app.close();
});

test('without password sign-in, admins create users without a password', async () => {
  const { app, ctx } = await buildApp({ configDir: mkdtempSync(join(tmpdir(), 'kompass-nopwuser-')), healthChecks: false });
  const admin = await ctx.auth.createUser('nowisch', 'egal-lang-1', '', true);
  const r0 = await app.inject({ method: 'POST', url: '/api/auth/pair', payload: { code: ctx.auth.createPairCode(admin.id) } });
  const r = await app.inject({ method: 'POST', url: '/api/users', headers: { cookie: cookieOf(r0) }, payload: { username: 'sam' } });
  assert.equal(r.statusCode, 200);
  assert.ok(ctx.auth.getUserByName('sam')?.password_hash.startsWith('scrypt$'));
  await app.close();
});

test('admins can create pairing links in the UI, regular users cannot', async () => {
  const { app, ctx } = await buildApp({ configDir: mkdtempSync(join(tmpdir(), 'kompass-uipair-')), healthChecks: false });
  const admin = await ctx.auth.createUser('nowisch', 'egal-lang-1', '', true);
  const sam = await ctx.auth.createUser('sam', 'egal-lang-1', '', false);
  const signIn = async (id: number) => cookieOf(await app.inject({ method: 'POST', url: '/api/auth/pair', payload: { code: ctx.auth.createPairCode(id) } }));
  const adminCookie = await signIn(admin.id);
  const samCookie = await signIn(sam.id);

  assert.equal((await app.inject({ method: 'POST', url: `/api/users/${admin.id}/pair`, headers: { cookie: samCookie } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `/api/users/${admin.id}/pair` })).statusCode, 401);

  const { code } = (await app.inject({ method: 'POST', url: `/api/users/${sam.id}/pair`, headers: { cookie: adminCookie } })).json();
  const r = await app.inject({ method: 'POST', url: '/api/auth/pair', payload: { code } });
  assert.equal(r.json().user.username, 'sam');
  const list = (await app.inject({ url: '/api/users', headers: { cookie: adminCookie } })).json().users;
  assert.equal(list.find((u: any) => u.username === 'sam').devices, 2, 'activity per user');
  assert.ok(list.find((u: any) => u.username === 'sam').lastSeen > 0);
  await app.close();
});

test('place search needs a session and ignores too short queries', async () => {
  const { app, ctx } = await buildApp({ configDir: mkdtempSync(join(tmpdir(), 'kompass-geo-')), healthChecks: false });
  assert.equal((await app.inject({ url: '/api/geocode?q=Stuttgart' })).statusCode, 401);
  const u = await ctx.auth.createUser('nowisch', 'egal-lang-1', '', true);
  const cookie = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/pair', payload: { code: ctx.auth.createPairCode(u.id) } }));
  assert.deepEqual((await app.inject({ url: '/api/geocode?q=S', headers: { cookie } })).json(), { places: [] });
  await app.close();
});

test('the admin who created a pairing link sees when and by whom it was used', async () => {
  const { app, ctx } = await buildApp({ configDir: mkdtempSync(join(tmpdir(), 'kompass-pairstatus-')), healthChecks: false });
  const admin = await ctx.auth.createUser('nowisch', 'egal-lang-1', '', true);
  const cookie = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/pair', payload: { code: ctx.auth.createPairCode(admin.id) } }));
  const { code, expiresAt } = (await app.inject({ method: 'POST', url: `/api/users/${admin.id}/pair`, headers: { cookie } })).json();
  assert.ok(expiresAt > Date.now());
  const status = async () => (await app.inject({ method: 'POST', url: '/api/pair-status', headers: { cookie }, payload: { code } })).json();
  assert.deepEqual(await status(), { status: 'pending' });

  await app.inject({ method: 'POST', url: '/api/auth/pair', headers: { 'user-agent': 'Mozilla/5.0 (iPhone) Safari/604.1' }, payload: { code } });
  assert.deepEqual(await status(), { status: 'used', usedBy: 'Mozilla/5.0 (iPhone) Safari/604.1' });
  assert.equal((await app.inject({ method: 'POST', url: '/api/auth/pair', payload: { code } })).statusCode, 400, 'still only once');

  assert.equal((await app.inject({ method: 'POST', url: '/api/pair-status', payload: { code } })).statusCode, 401);
  assert.deepEqual((await app.inject({ method: 'POST', url: '/api/pair-status', headers: { cookie }, payload: { code: 'unbekannt' } })).json(), { status: 'expired' });
  await app.close();
});

test('service status remembers since when it is unreachable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kompass-since-'));
  writeFileSync(join(dir, 'kompass.yaml'), 'services:\n  - id: website\n    type: website\n    name: Router\n    url: http://127.0.0.1:1\n');
  const { app, ctx } = await buildApp({ configDir: dir, healthChecks: false });
  const svc = ctx.services.get('website')!;
  const first = await ctx.services.check(svc);
  assert.equal(first.ok, false);
  const second = await ctx.services.check(svc);
  assert.equal(second.since, first.since, 'still the moment it went down');
  await app.close();
});

test("admins see and sign out other users' devices, others cannot", async () => {
  const { app, ctx } = await buildApp({ configDir: mkdtempSync(join(tmpdir(), 'kompass-admindev-')), healthChecks: false });
  const admin = await ctx.auth.createUser('nowisch', 'egal-lang-1', '', true);
  const sam = await ctx.auth.createUser('sam', 'egal-lang-1', '', false);
  const pair = async (id: number) => cookieOf(await app.inject({ method: 'POST', url: '/api/auth/pair', payload: { code: ctx.auth.createPairCode(id) } }));
  const adminCookie = await pair(admin.id);
  const samCookie = await pair(sam.id);

  const list = (await app.inject({ url: `/api/users/${sam.id}/sessions`, headers: { cookie: adminCookie } })).json().sessions;
  assert.equal(list.length, 1);
  assert.equal((await app.inject({ url: `/api/users/${admin.id}/sessions`, headers: { cookie: samCookie } })).statusCode, 403);

  assert.equal((await app.inject({ method: 'DELETE', url: `/api/users/${sam.id}/sessions/${list[0].id}`, headers: { cookie: adminCookie } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/bootstrap', headers: { cookie: samCookie } })).statusCode, 401, 'lost phone is signed out');
  await app.close();
});

test('admin-only actions: others neither see the buttons nor can run them', async () => {
  const { createServer } = await import('node:http');
  const calls: string[] = [];
  const docker = createServer((req, res) => {
    calls.push(`${req.method} ${req.url?.split('?')[0]}`);
    if (req.url?.startsWith('/containers/jellyfin/logs')) {
      // Docker's framed format: stream (1 = stdout, 2 = stderr), 3 zero bytes, length, payload
      const frame = (stream: number, text: string) => {
        const head = Buffer.alloc(8);
        head[0] = stream;
        head.writeUInt32BE(Buffer.byteLength(text), 4);
        return Buffer.concat([head, Buffer.from(text)]);
      };
      const parts = [frame(1, '2026-11-28T10:00:00.000000000Z \x1b[32mStarted\x1b[0m\n'), frame(2, '2026-11-28T10:00:01.000000000Z ERROR disk full\n')];
      return res.end(Buffer.concat(parts));
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(req.url?.startsWith('/containers/json') ? JSON.stringify([{ Id: 'abc', Names: ['/jellyfin'], Image: 'jf', State: 'running', Status: 'Up 2 hours', Labels: {} }]) : '{}');
  });
  await new Promise<void>((r) => docker.listen(0, '127.0.0.1', r));
  const port = (docker.address() as any).port;
  const dir = mkdtempSync(join(tmpdir(), 'kompass-adminact-'));
  writeFileSync(join(dir, 'kompass.yaml'), `services:\n  - id: docker\n    type: docker\n    name: Docker\n    endpoint: http://127.0.0.1:${port}\n`);
  const { app, ctx } = await buildApp({ configDir: dir, healthChecks: false });
  const admin = await ctx.auth.createUser('nowisch', 'egal-lang-1', '', true);
  const sam = await ctx.auth.createUser('sam', 'egal-lang-1', '', false);
  const signIn = async (id: number) => cookieOf(await app.inject({ method: 'POST', url: '/api/auth/pair', payload: { code: ctx.auth.createPairCode(id) } }));
  const widget = async (cookie: string) =>
    (await app.inject({ method: 'POST', url: '/api/widget', headers: { cookie }, payload: { service: 'docker', widget: 'containers', options: { stats: false } } })).json().data.blocks[0].items[0];

  const samCookie = await signIn(sam.id);
  const adminCookie = await signIn(admin.id);
  assert.deepEqual((await widget(samCookie)).actions, [], 'no buttons for regular users');
  assert.equal((await widget(adminCookie)).actions.length, 2, 'admins: restart + stop');

  const logs = (cookie: string) => app.inject({ method: 'POST', url: '/api/widget', headers: { cookie }, payload: { service: 'docker', widget: 'logs', options: { containers: 'jellyfin' } } });
  assert.equal((await logs(samCookie)).statusCode, 403, 'logs are admin-only');
  assert.deepEqual(
    (await logs(adminCookie)).json().data.blocks[0].lines.map((l: any) => [l.text, l.tone ?? null]),
    [
      ['Started', null],
      ['ERROR disk full', 'bad'],
    ],
  );

  const stop = (cookie: string) => app.inject({ method: 'POST', url: '/api/actions', headers: { cookie }, payload: { service: 'docker', action: 'stop', params: { id: 'abc', name: 'jellyfin' } } });
  assert.equal((await stop(samCookie)).json().ok, false);
  assert.ok(!calls.includes('POST /containers/abc/stop'), 'never reached Docker');
  const ok = (await stop(adminCookie)).json();
  assert.deepEqual(ok, { ok: true, message: 'jellyfin gestoppt' });
  assert.ok(calls.includes('POST /containers/abc/stop'));
  await app.close();
  docker.closeAllConnections();
  docker.close();
});

test('changing a service type keeps name and address and moves its widgets to the new type', async () => {
  const { app, ctx } = await buildApp({ configDir: mkdtempSync(join(tmpdir(), 'kompass-retype-')), healthChecks: false });
  const admin = await ctx.auth.createUser('nowisch', 'egal-lang-1', '', true);
  const cookie = cookieOf(await app.inject({ method: 'POST', url: '/api/auth/pair', payload: { code: ctx.auth.createPairCode(admin.id) } }));
  const { service } = (await app.inject({ method: 'POST', url: '/api/services', headers: { cookie }, payload: { type: 'website', name: 'qBittorrent', url: 'http://127.0.0.1:1', config: {} } })).json();
  const dash = (await app.inject({ url: '/api/dashboard', headers: { cookie } })).json().dashboard;
  dash.pages[0].widgets = [
    { id: 'a', service: service.id, widget: 'status', w: 3 },
    { id: 'b', service: 'clock', builtin: true, widget: 'clock', w: 3 },
  ];
  await app.inject({ method: 'PUT', url: '/api/dashboard', headers: { cookie }, payload: dash });

  const r = await app.inject({ method: 'PUT', url: `/api/services/${service.id}`, headers: { cookie }, payload: { type: 'qbittorrent', name: 'qBittorrent', url: 'http://127.0.0.1:1', config: { apiKey: 'k' } } });
  assert.equal(r.json().service.type, 'qbittorrent');
  const after = (await app.inject({ url: '/api/dashboard', headers: { cookie } })).json().dashboard.pages[0].widgets;
  assert.deepEqual(Object.fromEntries(after.map((w: any) => [w.service, w.widget])), { [service.id]: 'transfer', clock: 'clock' });
  await app.close();
});

test('bookmarks only link to web addresses', async () => {
  const { bookmarks } = await import('../src/integrations/builtin.ts');
  const d = await bookmarks.widgets!.links.fetch({} as any, { links: 'A = javascript://%0aalert(1)\nB = example.org\nC = http://192.168.178.1' });
  assert.deepEqual((d.blocks[0] as any).items.map((i: any) => i.url), ['https://%0aalert(1)', 'https://example.org', 'http://192.168.178.1']);
});
