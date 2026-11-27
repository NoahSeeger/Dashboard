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

/**
 * Answers /api/states and records every service call. Like a real Wi-Fi bulb, a call is
 * acknowledged at once but the new state only shows up a moment later (REPORT_MS).
 */
const REPORT_MS = 300;
function fakeHomeAssistant(): Promise<{ port: number; calls: { path: string; body: any }[]; close: () => void }> {
  const calls: { path: string; body: any }[] = [];
  const states = structuredClone(STATES);
  const report = (id: string, change: (e: any) => void) =>
    setTimeout(() => {
      const e = states.find((x) => x.entity_id === id);
      if (e) change(e);
    }, REPORT_MS);
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/api/states') return res.end(JSON.stringify(states));
      if (req.url?.startsWith('/api/states/')) return res.end(JSON.stringify(states.find((e) => e.entity_id === req.url!.slice(12)) ?? {}));
      if (req.url?.startsWith('/api/services/')) {
        const body = JSON.parse(raw || '{}');
        calls.push({ path: req.url, body });
        const a: any = (e: any) => e.attributes;
        if (req.url === '/api/services/light/turn_off') report(body.entity_id, (e) => ((e.state = 'off'), (a(e).brightness = null)));
        if (req.url === '/api/services/light/turn_on')
          report(body.entity_id, (e) => {
            e.state = 'on';
            if (body.brightness_pct) a(e).brightness = Math.round((body.brightness_pct / 100) * 255);
            if (body.rgb_color) a(e).rgb_color = body.rgb_color;
          });
        if (req.url === '/api/services/select/select_option') report(body.entity_id, (e) => (e.state = body.option));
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
    await power({ entity_id: 'light.schlafzimmer_hauptlampe', on: false });
    assert.equal((await power({ entity_id: 'light.schlafzimmer_hauptlampe' })).json().ok, false, 'no "toggle" without a wanted state');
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

test('after switching, everything read next shows the new state, even from a slow bulb', async () => {
  const ha = await fakeHomeAssistant();
  const dir = mkdtempSync(join(tmpdir(), 'kompass-hasettle-'));
  writeFileSync(join(dir, 'kompass.yaml'), `services:\n  - { id: ha, type: homeassistant, url: "http://127.0.0.1:${ha.port}", token: "t" }\n`);
  const { app, ctx } = await buildApp({ configDir: dir, healthChecks: false });
  try {
    const u = await ctx.auth.createUser('nowisch', 'egal-lang-1', '', true);
    const cookie = String((await app.inject({ method: 'POST', url: '/api/auth/pair', payload: { code: ctx.auth.createPairCode(u.id) } })).headers['set-cookie']).split(';')[0];
    const widget = async () =>
      JSON.stringify((await app.inject({ method: 'POST', url: '/api/widget', headers: { cookie }, payload: { service: 'ha', widget: 'entities', options: { entities: ['light.schlafzimmer_hauptlampe'] } } })).json());
    assert.match(await widget(), /"on":true/);

    const power = (on: boolean) => app.inject({ method: 'POST', url: '/api/actions', headers: { cookie }, payload: { service: 'ha', action: 'power', params: { entity_id: 'light.schlafzimmer_hauptlampe', on } } });
    const t0 = Date.now();
    assert.equal((await power(false)).json().ok, true);
    assert.ok(Date.now() - t0 >= REPORT_MS, 'the action waits for the bulb to report');
    assert.match(await widget(), /"on":false/, 'no stale "an · 100 %" from a cache');

    const bright = await app.inject({ method: 'POST', url: '/api/actions', headers: { cookie }, payload: { service: 'ha', action: 'brightness', params: { entity_id: 'light.schlafzimmer_hauptlampe', value: 30 } } });
    assert.equal(bright.json().ok, true);
    assert.match(await widget(), /"value":30/);
  } finally {
    await app.close();
    ha.close();
  }
});
