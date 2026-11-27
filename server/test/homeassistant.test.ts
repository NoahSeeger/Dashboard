import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.ts';

const STATES = [
  {
    entity_id: 'light.schlafzimmer_hauptlampe',
    state: 'on',
    attributes: {
      friendly_name: 'Schlafzimmer Hauptlampe',
      brightness: 128,
      supported_color_modes: ['color_temp', 'hs'],
      min_color_temp_kelvin: 2500,
      max_color_temp_kelvin: 6500,
      effect_list: ['Aurora', 'Kerze'],
    },
  },
  { entity_id: 'light.flur', state: 'off', attributes: { friendly_name: 'Flur', supported_color_modes: ['onoff'] } },
  { entity_id: 'select.hauptlampe_voreinstellung', state: 'Lesen', attributes: { friendly_name: 'Hauptlampe Voreinstellung', options: ['Lesen', 'Entspannen'] } },
];

/** Answers /api/states and records every service call. */
function fakeHomeAssistant(): Promise<{ port: number; calls: { path: string; body: any }[]; close: () => void }> {
  const calls: { path: string; body: any }[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/api/states') return res.end(JSON.stringify(STATES));
      if (req.url?.startsWith('/api/services/')) calls.push({ path: req.url, body: JSON.parse(raw || '{}') });
      if (req.url === '/api/conversation/process') {
        calls.push({ path: req.url, body: JSON.parse(raw) });
        return res.end(JSON.stringify({ response: { response_type: 'action_done', speech: { plain: { speech: 'Helligkeit erhöht' } } } }));
      }
      res.end('[]');
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as AddressInfo).port, calls, close: () => server.close() })),
  );
}

test('Home Assistant: controls come from what each entity supports', async () => {
  const ha = await fakeHomeAssistant();
  const dir = mkdtempSync(join(tmpdir(), 'kompass-ha-'));
  writeFileSync(join(dir, 'kompass.yaml'), `services:\n  - { id: ha, type: homeassistant, url: "http://127.0.0.1:${ha.port}", token: "t" }\n`);
  const { app, ctx } = await buildApp({ configDir: dir, healthChecks: false });
  try {
    const u = await ctx.auth.createUser('nowisch', 'egal-lang-1', '', true);
    const cookie = String((await app.inject({ method: 'POST', url: '/api/auth/pair', payload: { code: ctx.auth.createPairCode(u.id) } })).headers['set-cookie']).split(';')[0];
    const search = async (q: string) =>
      (await app.inject({ url: `/api/search?q=${encodeURIComponent(q)}`, headers: { cookie } })).body
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .flatMap((e) => (e.type === 'results' ? e.results : []));

    const lamp = (await search('hauptlampe')).find((r: any) => r.id === 'ha:light.schlafzimmer_hauptlampe');
    assert.equal(lamp.toggle.color.presets.length, 8);
    assert.deepEqual([lamp.toggle.kelvin.min, lamp.toggle.kelvin.max], [2500, 6500], "the lamp's own range");
    assert.deepEqual(lamp.toggle.choices.map((c: any) => c.label), ['Effekt']);
    assert.equal(lamp.toggle.choices[0].options[1].value, 'Kerze');

    const flur = (await search('flur')).find((r: any) => r.id === 'ha:light.flur');
    assert.equal(flur.toggle.color, undefined, 'on/off lights get no colour controls');
    assert.equal(flur.toggle.kelvin, undefined);

    const preset = (await search('voreinstellung')).find((r: any) => r.id === 'ha:select.hauptlampe_voreinstellung');
    assert.deepEqual(preset.toggle.choices[0].options.map((o: any) => o.value), ['Lesen', 'Entspannen']);

    const act = async (params: Record<string, unknown>) =>
      (await app.inject({ method: 'POST', url: '/api/actions', headers: { cookie }, payload: { service: 'ha', action: 'set', params } })).json();
    assert.equal((await act({ entity_id: 'light.schlafzimmer_hauptlampe', attr: 'rgb', value: '#ff8000' })).ok, true);
    assert.equal((await act({ entity_id: 'select.hauptlampe_voreinstellung', attr: 'option', value: 'Entspannen' })).ok, true);
    assert.equal((await act({ entity_id: 'light.flur', attr: 'hvac_mode', value: 'heat' })).ok, false, 'attribute must fit the entity');
    // The switch sends the wanted state: "on" for a lamp that is already on stays on (a toggle would turn it off).
    const power = async (params: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: '/api/actions', headers: { cookie }, payload: { service: 'ha', action: 'power', params } });
    await power({ entity_id: 'light.schlafzimmer_hauptlampe', on: true });
    await power({ entity_id: 'light.schlafzimmer_hauptlampe' });
    assert.deepEqual(ha.calls, [
      { path: '/api/services/light/turn_on', body: { entity_id: 'light.schlafzimmer_hauptlampe', rgb_color: [255, 128, 0] } },
      { path: '/api/services/select/select_option', body: { entity_id: 'select.hauptlampe_voreinstellung', option: 'Entspannen' } },
      { path: '/api/services/light/turn_on', body: { entity_id: 'light.schlafzimmer_hauptlampe' } },
      { path: '/api/services/light/turn_off', body: { entity_id: 'light.schlafzimmer_hauptlampe' } },
    ]);
  } finally {
    await app.close();
    ha.close();
  }
});

test('commands in the search: word order and filler words do not matter', async () => {
  const { parseCommand } = await import('../src/integrations/ha-command.ts');
  for (const q of ['hauptlampe rot', 'Hauptlampe auf rot', 'mach die Hauptlampe rot', 'rot hauptlampe', 'Hauptlampe rot machen'])
    assert.deepEqual(parseCommand(q), { rest: 'hauptlampe', intent: { kind: 'color', value: '#ff3b30', label: 'Rot' } }, q);
  assert.equal(parseCommand('wohnzimmer 30 %')?.intent.kind, 'brightness');
  assert.equal(parseCommand('schalte das Licht im Flur aus')?.rest, 'licht flur');
  assert.equal(parseCommand('hauptlampe'), null, 'no command word');
  assert.equal(parseCommand('rot'), null, 'no device');

  const ha = await fakeHomeAssistant();
  const dir = mkdtempSync(join(tmpdir(), 'kompass-hacmd-'));
  writeFileSync(join(dir, 'kompass.yaml'), `services:\n  - { id: ha, type: homeassistant, url: "http://127.0.0.1:${ha.port}", token: "t" }\n`);
  const { app, ctx } = await buildApp({ configDir: dir, healthChecks: false });
  try {
    const u = await ctx.auth.createUser('nowisch', 'egal-lang-1', '', true);
    const cookie = String((await app.inject({ method: 'POST', url: '/api/auth/pair', payload: { code: ctx.auth.createPairCode(u.id) } })).headers['set-cookie']).split(';')[0];
    const first = async (q: string) =>
      (await app.inject({ url: `/api/search?q=${encodeURIComponent(q)}`, headers: { cookie } })).body
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .flatMap((e) => (e.type === 'results' ? e.results : []))[0];

    const red = await first('mach die hauptlampe rot');
    assert.equal(red.id, 'ha:light.schlafzimmer_hauptlampe', 'the normal row, not a separate result');
    assert.ok(red.toggle, 'with its usual controls');
    assert.equal(red.enter.label, 'Rot');
    assert.deepEqual(red.enter.action.params, { entity_id: 'light.schlafzimmer_hauptlampe', attr: 'rgb', value: '#ff3b30' });

    const kalt = await first('hauptlampe kalt');
    assert.equal(kalt.enter.action.params.value, 6500, "kalt = the lamp's coldest white");

    assert.equal((await first('flur rot'))?.enter, undefined, 'an on/off light cannot turn red');
    const off = await first('flur aus');
    assert.equal(off.id, 'ha:light.flur');
    await app.inject({ method: 'POST', url: '/api/actions', headers: { cookie }, payload: off.enter.action });
    assert.deepEqual(ha.calls.at(-1), { path: '/api/services/light/turn_off', body: { entity_id: 'light.flur' } });
  } finally {
    await app.close();
    ha.close();
  }
});

test('Assist: sentences about the home go to Home Assistant, web searches do not', async () => {
  const ha = await fakeHomeAssistant();
  const dir = mkdtempSync(join(tmpdir(), 'kompass-assist-'));
  writeFileSync(join(dir, 'kompass.yaml'), `services:\n  - { id: ha, type: homeassistant, url: "http://127.0.0.1:${ha.port}", token: "t" }\n`);
  const { app, ctx } = await buildApp({ configDir: dir, healthChecks: false });
  try {
    const u = await ctx.auth.createUser('nowisch', 'egal-lang-1', '', true);
    const cookie = String((await app.inject({ method: 'POST', url: '/api/auth/pair', payload: { code: ctx.auth.createPairCode(u.id) } })).headers['set-cookie']).split(';')[0];
    const results = async (q: string) =>
      (await app.inject({ url: `/api/search?q=${encodeURIComponent(q)}`, headers: { cookie } })).body
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
        .flatMap((e) => (e.type === 'results' ? e.results : []));

    const assist = (await results('hauptlampe etwas heller')).find((r: any) => r.id === 'ha-assist');
    assert.ok(assist, 'mentions a device');
    assert.equal((await results('wetter morgen stuttgart')).some((r: any) => r.id === 'ha-assist'), false, 'not every web search');
    assert.equal((await results('hauptlampe rot')).some((r: any) => r.id === 'ha-assist'), false, 'own command wins');

    const r = (await app.inject({ method: 'POST', url: '/api/actions', headers: { cookie }, payload: assist.enter.action })).json();
    assert.deepEqual(r, { ok: true, message: 'Helligkeit erhöht' });
    assert.deepEqual(ha.calls.at(-1), { path: '/api/conversation/process', body: { text: 'hauptlampe etwas heller', language: 'de' } });
  } finally {
    await app.close();
    ha.close();
  }
});
