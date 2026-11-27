import { defineIntegration } from './types.ts';
import type { Context } from './types.ts';
import { bestScore, normalize } from '../lib/match.ts';
import { COLOR_PRESETS, parseCommand, type Intent } from './ha-command.ts';
import type { ActionRef, ChoiceRow, FieldDef, SearchResult, StatItem, ToggleItem } from '../shared/types.ts';

/** Words people type in German/English, mapped to Home Assistant domains. */
const DOMAIN_ALIASES: Record<string, string[]> = {
  light: ['licht', 'lichter', 'lampe', 'lampen', 'leuchte', 'light', 'lights', 'beleuchtung'],
  switch: ['schalter', 'steckdose', 'switch', 'plug'],
  cover: ['rollladen', 'rolladen', 'rollo', 'jalousie', 'markise', 'cover', 'blinds', 'garage', 'tor'],
  climate: ['heizung', 'thermostat', 'klima', 'temperatur', 'climate', 'heating'],
  lock: ['schloss', 'tuer', 'tur', 'lock', 'door'],
  fan: ['ventilator', 'luefter', 'fan'],
  media_player: ['tv', 'fernseher', 'lautsprecher', 'speaker', 'musik', 'media'],
  scene: ['szene', 'scene', 'stimmung'],
  script: ['skript', 'script'],
  automation: ['automation', 'automatisierung'],
  vacuum: ['staubsauger', 'saugroboter', 'vacuum'],
  input_boolean: ['helfer', 'toggle'],
  sensor: ['sensor', 'temperatur', 'luftfeuchtigkeit', 'verbrauch', 'strom'],
};

const TOGGLEABLE = new Set(['light', 'switch', 'fan', 'input_boolean', 'automation', 'media_player', 'climate', 'cover', 'lock', 'vacuum']);
/** No on/off, but a list of options (e.g. Tapo "Lichtvoreinstellung"). */
const CHOOSABLE = new Set(['select', 'input_select']);
const SEARCHABLE = new Set([...TOGGLEABLE, ...CHOOSABLE, 'scene', 'script', 'sensor', 'binary_sensor', 'person', 'button', 'input_button']);

const HVAC_LABEL: Record<string, string> = { off: 'Aus', heat: 'Heizen', cool: 'Kühlen', heat_cool: 'Auto', auto: 'Auto', dry: 'Entfeuchten', fan_only: 'Lüften' };

const DOMAIN_LABEL: Record<string, string> = {
  light: 'Licht',
  switch: 'Schalter',
  fan: 'Ventilator',
  cover: 'Abdeckung',
  climate: 'Klima',
  lock: 'Schloss',
  media_player: 'Medien',
  scene: 'Szene',
  script: 'Skript',
  automation: 'Automation',
  sensor: 'Sensor',
  binary_sensor: 'Sensor',
  input_boolean: 'Helfer',
  person: 'Person',
  vacuum: 'Staubsauger',
  button: 'Taste',
  input_button: 'Taste',
};

const STATE_LABEL: Record<string, string> = {
  on: 'An',
  off: 'Aus',
  open: 'Offen',
  closed: 'Geschlossen',
  opening: 'Öffnet',
  closing: 'Schließt',
  locked: 'Verriegelt',
  unlocked: 'Entriegelt',
  home: 'Zuhause',
  not_home: 'Unterwegs',
  playing: 'Spielt',
  paused: 'Pausiert',
  idle: 'Bereit',
  heat: 'Heizen',
  cool: 'Kühlen',
  auto: 'Automatik',
  docked: 'Angedockt',
  cleaning: 'Saugt',
  unavailable: 'Nicht verfügbar',
  unknown: 'Unbekannt',
};

const byName = (a: any, b: any) => String(a.attributes?.friendly_name ?? a.entity_id).localeCompare(String(b.attributes?.friendly_name ?? b.entity_id), 'de');

function domainOf(entityId: string) {
  return entityId.split('.')[0];
}

function isOn(e: any) {
  const d = domainOf(e.entity_id);
  if (d === 'cover') return e.state === 'open' || e.state === 'opening';
  if (d === 'lock') return e.state === 'locked';
  if (d === 'climate') return e.state !== 'off';
  if (d === 'media_player') return !['off', 'standby', 'unavailable'].includes(e.state);
  if (d === 'vacuum') return e.state === 'cleaning';
  return e.state === 'on';
}

function stateText(e: any) {
  const a = e.attributes ?? {};
  const d = domainOf(e.entity_id);
  let s = STATE_LABEL[e.state] ?? e.state;
  if (a.unit_of_measurement) s = `${e.state} ${a.unit_of_measurement}`;
  if (d === 'light' && e.state === 'on' && a.brightness != null) s += ` · ${Math.round((a.brightness / 255) * 100)} %`;
  if (d === 'climate') {
    if (a.current_temperature != null) s = `${a.current_temperature} °C`;
    if (a.temperature != null) s += ` → ${a.temperature} °C`;
  }
  if (d === 'cover' && a.current_position != null) s += ` · ${a.current_position} %`;
  if (d === 'media_player' && a.media_title) s += ` · ${a.media_title}`;
  return s;
}

function toggleAction(ctx: Context, e: any): ActionRef | undefined {
  const d = domainOf(e.entity_id);
  if (d === 'scene' || d === 'script' || d === 'button' || d === 'input_button') {
    return { service: ctx.service.id, action: 'activate', params: { entity_id: e.entity_id }, label: 'Ausführen', tone: 'accent' };
  }
  if (!TOGGLEABLE.has(d)) return undefined;
  return { service: ctx.service.id, action: 'toggle', params: { entity_id: e.entity_id }, label: isOn(e) ? 'Ausschalten' : 'Einschalten' };
}

function toToggle(ctx: Context, e: any): ToggleItem {
  const d = domainOf(e.entity_id);
  const a = e.attributes ?? {};
  const item: ToggleItem = {
    title: a.friendly_name ?? e.entity_id,
    subtitle: stateText(e),
    on: isOn(e),
    action: toggleAction(ctx, e),
    readonly: !toggleAction(ctx, e) || e.state === 'unavailable',
  };
  const modes: string[] = a.supported_color_modes ?? [];
  if (d === 'light' && modes.some((m) => m !== 'onoff')) {
    item.slider = {
      value: e.state === 'on' && a.brightness != null ? Math.round((a.brightness / 255) * 100) : 0,
      min: 0,
      max: 100,
      unit: '%',
      action: { service: ctx.service.id, action: 'brightness', params: { entity_id: e.entity_id }, label: 'Helligkeit' },
    };
  }
  const set = (attr: string, label: string): ActionRef => ({ service: ctx.service.id, action: 'set', params: { entity_id: e.entity_id, attr }, label });
  if (d === 'light' && hasColor(modes)) {
    item.color = { value: a.rgb_color ? toHex(a.rgb_color) : undefined, presets: COLOR_PRESETS.map(({ label, value }) => ({ label, value })), action: set('rgb', 'Farbe') };
  }
  if (d === 'light' && modes.includes('color_temp')) {
    const { min, max } = kelvinRange(a);
    item.kelvin = { value: a.color_mode === 'color_temp' ? a.color_temp_kelvin : undefined, min, max, action: set('color_temp_kelvin', 'Weißton') };
  }
  item.choices = choicesFor(ctx, e);
  if (d === 'climate' && a.temperature != null) {
    item.slider = {
      value: a.temperature,
      min: a.min_temp ?? 7,
      max: a.max_temp ?? 30,
      unit: '°C',
      action: { service: ctx.service.id, action: 'temperature', params: { entity_id: e.entity_id }, label: 'Temperatur' },
    };
  }
  if (d === 'cover' && a.current_position != null) {
    item.slider = {
      value: a.current_position,
      min: 0,
      max: 100,
      unit: '%',
      action: { service: ctx.service.id, action: 'position', params: { entity_id: e.entity_id }, label: 'Position' },
    };
  }
  return item;
}

const hasColor = (modes: string[]) => modes.some((m) => ['hs', 'rgb', 'rgbw', 'rgbww', 'xy'].includes(m));
const kelvinRange = (a: any) => ({ min: a.min_color_temp_kelvin ?? 2000, max: a.max_color_temp_kelvin ?? 6500 });
const toHex = (rgb: number[]) => '#' + rgb.map((c) => Math.round(c).toString(16).padStart(2, '0')).join('');
function fromHex(hex: string): number[] | undefined {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  return m ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) : undefined;
}

/** Extra controls derived from what the entity reports it supports – no per-device code. */
function choicesFor(ctx: Context, e: any): ChoiceRow[] | undefined {
  const d = domainOf(e.entity_id);
  const a = e.attributes ?? {};
  const set = (attr: string, label: string): ActionRef => ({ service: ctx.service.id, action: 'set', params: { entity_id: e.entity_id, attr }, label });
  const rows: ChoiceRow[] = [];
  if (d === 'light') {
    const effects: string[] = a.effect_list ?? [];
    if (effects.length && effects.length <= 20) rows.push({ label: 'Effekt', value: a.effect, options: effects.map((x) => ({ label: x, value: x })), action: set('effect', 'Effekt') });
  }
  if (d === 'climate' && (a.hvac_modes ?? []).length > 1) {
    rows.push({ label: 'Modus', value: e.state, options: a.hvac_modes.map((m: string) => ({ label: HVAC_LABEL[m] ?? m, value: m })), action: set('hvac_mode', 'Modus') });
  }
  if (CHOOSABLE.has(d) && (a.options ?? []).length) {
    rows.push({ label: 'Auswahl', value: e.state, options: a.options.map((o: string) => ({ label: o, value: o })), action: set('option', 'Auswahl') });
  }
  return rows.length ? rows : undefined;
}

/** The action for a parsed command, if this entity supports it. */
function commandFor(ctx: Context, e: any, intent: Intent): ActionRef | undefined {
  const d = domainOf(e.entity_id);
  const modes: string[] = e.attributes?.supported_color_modes ?? [];
  const ref = (action: string, params: Record<string, unknown>): ActionRef => ({ service: ctx.service.id, action, params: { entity_id: e.entity_id, ...params }, label: 'Ausführen', tone: 'accent' });
  if (intent.kind === 'on' || intent.kind === 'off') return TOGGLEABLE.has(d) && d !== 'automation' ? ref('power', { on: intent.kind === 'on' }) : undefined;
  if (d !== 'light') return undefined;
  if (intent.kind === 'color') return hasColor(modes) ? ref('set', { attr: 'rgb', value: intent.value }) : undefined;
  if (intent.kind === 'white' && modes.includes('color_temp')) {
    const { min, max } = kelvinRange(e.attributes);
    return ref('set', { attr: 'color_temp_kelvin', value: Math.round((min + (max - min) * intent.position) / 100) * 100 });
  }
  if (intent.kind === 'brightness') return modes.some((m) => m !== 'onoff') ? ref('brightness', { value: intent.value }) : undefined;
  return undefined;
}

/** Entities with only options (select) still get a control row in search and widgets. */
function toChoice(ctx: Context, e: any): ToggleItem {
  return { title: e.attributes?.friendly_name ?? e.entity_id, subtitle: stateText(e), on: false, choices: choicesFor(ctx, e), readonly: e.state === 'unavailable' };
}

const SENSOR_DOMAINS = ['sensor', 'binary_sensor', 'person', 'weather', 'sun', 'device_tracker'];

/** Stat tiles for sensors, toggles for everything switchable – in the order the user picked. */
function entityBlocks(ctx: Context, ids: string[], all: any[]) {
  const byId = new Map(all.map((e) => [e.entity_id, e]));
  const picked = ids.map((id) => byId.get(id)).filter(Boolean);
  const sensors = picked.filter((e) => SENSOR_DOMAINS.includes(domainOf(e.entity_id)));
  const toggles = picked.filter((e) => !SENSOR_DOMAINS.includes(domainOf(e.entity_id)));
  const blocks: any[] = [];
  if (sensors.length) {
    blocks.push({
      type: 'stats',
      items: sensors.map((e): StatItem => ({ label: e.attributes?.friendly_name ?? e.entity_id, value: STATE_LABEL[e.state] ?? e.state, unit: e.attributes?.unit_of_measurement })),
    });
  }
  if (toggles.length) blocks.push({ type: 'toggles', items: toggles.map((e) => toToggle(ctx, e)) });
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length) blocks.push({ type: 'text', text: `Nicht gefunden: ${missing.join(', ')}`, tone: 'warn' });
  return { blocks, toggles };
}

const entityPicker = (label: string, required: boolean, help: string): FieldDef => ({
  key: 'entities',
  label,
  type: 'multiselect',
  source: 'entities',
  required,
  help,
});

async function states(ctx: Context, fresh = false): Promise<any[]> {
  if (fresh) ctx.cache.delete(`${ctx.service.id}:states`);
  return ctx.cache.get(`${ctx.service.id}:states`, 3000, () => ctx.http.get<any[]>('/api/states'));
}

async function callService(ctx: Context, domain: string, service: string, data: Record<string, unknown>) {
  await ctx.http.post(`/api/services/${domain}/${service}`, data);
  ctx.cache.delete(`${ctx.service.id}:states`);
}

function parseEntityList(v: unknown): string[] {
  return String(v ?? '')
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export default defineIntegration({
  id: 'homeassistant',
  name: 'Home Assistant',
  icon: 'home-assistant',
  category: 'smarthome',
  description: 'Entitäten schalten und dimmen, Sensoren anzeigen, Szenen per Suche ausführen',
  website: 'https://www.home-assistant.io',
  bang: 'ha',
  fields: [{ key: 'token', label: 'Long-Lived Access Token', type: 'secret', required: true, help: 'Profil → Sicherheit → Langlebige Zugriffstokens' }],
  headers: (c) => ({ Authorization: `Bearer ${c.token ?? ''}` }),
  defaultWidget: 'overview',

  async health(ctx) {
    await ctx.http.get('/api/');
  },

  widgets: {
    entities: {
      name: 'Entitäten',
      description: 'Frei gewählte Schalter, Lichter, Thermostate und Sensoren',
      interval: 5,
      options: [entityPicker('Entitäten', true, 'Reihenfolge = Reihenfolge im Widget. Sensoren erscheinen als Kacheln, alles Schaltbare als Schalter.')],
      async fetch(ctx, o) {
        const ids = parseEntityList(o.entities);
        if (!ids.length) return { blocks: [{ type: 'text', text: 'Bitte Entitäten in den Widget-Einstellungen auswählen.', tone: 'muted' }] };
        const { blocks, toggles } = entityBlocks(ctx, ids, await states(ctx));
        const onCount = toggles.filter(isOn).length;
        return { summary: toggles.length ? `${onCount} von ${toggles.length} an` : undefined, blocks };
      },
    },
    overview: {
      name: 'Übersicht',
      description: 'Lichter, offene Fenster, wer ist zuhause',
      interval: 10,
      options: [
        { key: 'showStats', label: 'Kennzahlen zeigen (Lichter an, offen, zuhause)', type: 'boolean', default: true },
        entityPicker('Angezeigte Entitäten', false, 'Leer = automatisch alle Lichter. Mit Auswahl zeigt das Widget genau diese Entitäten in dieser Reihenfolge.'),
        { key: 'limit', label: 'Anzahl Lichter (nur ohne Auswahl)', type: 'number', default: 6, min: 0, max: 50 },
        { key: 'onlyOn', label: 'Nur eingeschaltete Lichter (nur ohne Auswahl)', type: 'boolean', default: false },
        { key: 'showOpen', label: 'Offene Fenster/Türen auflisten', type: 'boolean', default: true },
      ],
      async fetch(ctx, o) {
        const all = await states(ctx);
        const lights = all.filter((e) => domainOf(e.entity_id) === 'light' && e.state !== 'unavailable');
        const lightsOn = lights.filter((e) => e.state === 'on');
        const open = all.filter((e) => domainOf(e.entity_id) === 'binary_sensor' && ['window', 'door', 'opening', 'garage_door'].includes(e.attributes?.device_class) && e.state === 'on');
        const people = all.filter((e) => domainOf(e.entity_id) === 'person');
        const home = people.filter((p) => p.state === 'home');
        const unavailable = all.filter((e) => e.state === 'unavailable').length;
        const blocks: any[] = [];
        if (o.showStats !== false) {
          blocks.push({
            type: 'stats',
            items: [
              { label: 'Lichter an', value: `${lightsOn.length}/${lights.length}`, tone: lightsOn.length ? 'warn' : 'default' },
              { label: 'Offen', value: open.length, tone: open.length ? 'warn' : 'ok' },
              { label: 'Zuhause', value: people.length ? `${home.length}/${people.length}` : '–' },
            ],
          });
        }
        const picked = parseEntityList(o.entities);
        if (picked.length) {
          blocks.push(...entityBlocks(ctx, picked, all).blocks);
        } else {
          // Stable order (by name) so a light does not jump or vanish when it is switched.
          const shown = (o.onlyOn ? lightsOn : lights).sort(byName).slice(0, Number(o.limit ?? 6));
          if (shown.length) blocks.push({ type: 'toggles', items: shown.map((e) => toToggle(ctx, e)) });
        }
        if (o.showOpen !== false && open.length) {
          blocks.push({ type: 'list', items: open.map((e) => ({ title: e.attributes?.friendly_name ?? e.entity_id, subtitle: 'Offen', status: 'warn' as const })) });
        }
        return { summary: `${all.length} Entitäten${unavailable ? ` · ${unavailable} nicht verfügbar` : ''}`, blocks };
      },
      // Everything switchable, grouped by kind, plus sensors and people.
      async detail(ctx) {
        const all = await states(ctx, true);
        const groups: [string, string[]][] = [
          ['Lichter', ['light']],
          ['Schalter & Steckdosen', ['switch', 'input_boolean', 'fan']],
          ['Klima', ['climate']],
          ['Rollläden & Tore', ['cover']],
          ['Schlösser', ['lock']],
          ['Medien', ['media_player']],
          ['Staubsauger', ['vacuum']],
          ['Szenen & Skripte', ['scene', 'script']],
        ];
        const blocks: any[] = [];
        for (const [title, domains] of groups) {
          const list = all.filter((e) => domains.includes(domainOf(e.entity_id)) && e.state !== 'unavailable').sort(byName);
          if (!list.length) continue;
          blocks.push({ type: 'heading', text: `${title} (${list.length})` });
          if (domains.includes('scene')) {
            blocks.push({ type: 'actions', items: list.slice(0, 40).map((e) => ({ ...toggleAction(ctx, e)!, label: e.attributes?.friendly_name ?? e.entity_id })) });
          } else blocks.push({ type: 'toggles', items: list.slice(0, 60).map((e) => toToggle(ctx, e)) });
        }
        const sensors = all
          .filter((e) => domainOf(e.entity_id) === 'sensor' && e.attributes?.unit_of_measurement && e.state !== 'unavailable' && e.state !== 'unknown')
          .sort(byName)
          .slice(0, 24);
        if (sensors.length) {
          blocks.push({ type: 'heading', text: 'Sensoren' });
          blocks.push({ type: 'stats', items: sensors.map((e) => ({ label: e.attributes?.friendly_name ?? e.entity_id, value: e.state, unit: e.attributes?.unit_of_measurement })) });
        }
        const people = all.filter((e) => domainOf(e.entity_id) === 'person');
        if (people.length) {
          blocks.push({ type: 'heading', text: 'Personen' });
          blocks.push({ type: 'list', items: people.map((p) => ({ title: p.attributes?.friendly_name ?? p.entity_id, subtitle: STATE_LABEL[p.state] ?? p.state, status: p.state === 'home' ? ('ok' as const) : ('muted' as const) })) });
        }
        const unavailable = all.filter((e) => e.state === 'unavailable');
        if (unavailable.length) {
          blocks.push({ type: 'heading', text: `Nicht verfügbar (${unavailable.length})` });
          blocks.push({ type: 'list', items: unavailable.sort(byName).slice(0, 30).map((e) => ({ title: e.attributes?.friendly_name ?? e.entity_id, subtitle: e.entity_id, status: 'bad' as const })) });
        }
        return { summary: `${all.length} Entitäten`, blocks };
      },
    },
  },

  async fieldOptions(ctx, source) {
    if (source !== 'entities') return [];
    const all = await states(ctx, true);
    // most-used kinds first, then alphabetically
    const ORDER = ['light', 'switch', 'climate', 'cover', 'fan', 'lock', 'media_player', 'vacuum', 'input_boolean', 'sensor', 'binary_sensor', 'person', 'scene', 'script', 'automation'];
    const rank = (e: any) => {
      const i = ORDER.indexOf(domainOf(e.entity_id));
      return i < 0 ? ORDER.length : i;
    };
    return all
      .filter((e) => SEARCHABLE.has(domainOf(e.entity_id)) || SENSOR_DOMAINS.includes(domainOf(e.entity_id)))
      .sort((a, b) => rank(a) - rank(b) || byName(a, b))
      .map((e) => ({
        value: e.entity_id,
        label: e.attributes?.friendly_name ?? e.entity_id,
        group: DOMAIN_LABEL[domainOf(e.entity_id)] ?? domainOf(e.entity_id),
        hint: stateText(e),
      }));
  },

  async search(ctx, q) {
    const all = await states(ctx);
    // "hauptlampe rot": match the device on "hauptlampe", offer "rot" as a ready command.
    const cmd = parseCommand(q.text);
    const text = cmd?.rest ?? q.text;
    const nq = normalize(text);
    const qWords = nq.split(' ');
    // "licht wohnzimmer" -> domain light + filter "wohnzimmer"
    const aliasDomains = new Set<string>();
    const rest: string[] = [];
    for (const w of qWords) {
      const domains = Object.entries(DOMAIN_ALIASES).filter(([, words]) => words.includes(w)).map(([d]) => d);
      if (domains.length) domains.forEach((d) => aliasDomains.add(d));
      else rest.push(w);
    }
    const restText = rest.join(' ');
    const results: SearchResult[] = [];
    for (const e of all) {
      const d = domainOf(e.entity_id);
      if (!SEARCHABLE.has(d)) continue;
      const name = e.attributes?.friendly_name ?? e.entity_id;
      let score = bestScore(text, name, e.entity_id.split('.')[1].replace(/_/g, ' '));
      if (aliasDomains.has(d)) {
        const restScore = restText ? bestScore(restText, name, e.entity_id) : 1;
        if (restScore > 0) score = Math.max(score, 0.7 + 0.25 * restScore);
      }
      if (score < 0.6) continue;
      if (d === 'sensor' || d === 'binary_sensor') score *= 0.85;
      const action = toggleAction(ctx, e);
      results.push({
        id: `ha:${e.entity_id}`,
        title: name,
        subtitle: `${DOMAIN_LABEL[d] ?? d} · ${stateText(e)} · ${e.entity_id}`,
        group: `${ctx.service.name} · Entitäten`,
        kind: 'entity',
        score,
        url: ctx.link(`/config/entities?search=${encodeURIComponent(e.entity_id)}`),
        toggle: action && TOGGLEABLE.has(d) ? toToggle(ctx, e) : CHOOSABLE.has(d) ? toChoice(ctx, e) : undefined,
        actions: action && !TOGGLEABLE.has(d) ? [action] : undefined,
      });
    }
    results.sort((a, b) => b.score - a.score);
    if (cmd) {
      // The best matching device that can do it keeps its normal row, moves to the top, and Enter runs the command.
      for (const r of results) {
        const e = all.find((x) => `ha:${x.entity_id}` === r.id);
        const action = e && commandFor(ctx, e, cmd.intent);
        if (!action) continue;
        r.enter = { label: cmd.intent.label, action };
        r.score = 0.99;
        results.sort((x, y) => y.score - x.score);
        break;
      }
    }
    // Whole sentences go to Home Assistant's own Assist – when they are about the home
    // (a device matched, or "!ha …"), not for every web search with two words.
    const words = normalize(q.text).split(' ').filter((w) => w.length >= 4);
    const aboutHome = words.some((w) => all.some((e) => normalize(e.attributes?.friendly_name ?? '').split(' ').some((n) => n.startsWith(w))));
    const sentence = q.text.trim().split(/\s+/).length >= 2;
    if (sentence && !results.some((r) => r.enter) && (aboutHome || q.explicit)) {
      results.push({
        id: 'ha-assist',
        title: `„${q.text.trim()}“`,
        subtitle: 'An Home Assistant Assist senden',
        group: `${ctx.service.name} · Assist`,
        kind: 'command',
        icon: 'home-assistant',
        score: 0.5,
        enter: { label: 'senden', action: { service: ctx.service.id, action: 'assist', params: { text: q.text.trim() }, label: 'Senden' } },
      });
    }
    return results.slice(0, q.explicit ? 30 : 10);
  },

  actions: {
    async toggle(ctx, p) {
      const id = String(p.entity_id);
      const d = domainOf(id);
      const e = (await states(ctx, true)).find((s) => s.entity_id === id);
      if (d === 'cover') await callService(ctx, 'cover', 'toggle', { entity_id: id });
      else if (d === 'lock') await callService(ctx, 'lock', e && isOn(e) ? 'unlock' : 'lock', { entity_id: id });
      else if (d === 'vacuum') await callService(ctx, 'vacuum', e && isOn(e) ? 'return_to_base' : 'start', { entity_id: id });
      else if (d === 'climate' || d === 'media_player') await callService(ctx, d, e && isOn(e) ? 'turn_off' : 'turn_on', { entity_id: id });
      else await callService(ctx, d === 'automation' ? 'automation' : 'homeassistant', 'toggle', { entity_id: id });
      return { ok: true };
    },
    /** Hands a sentence to HA's conversation agent (text only, no speech add-ons needed) and returns its reply. */
    async assist(ctx, p) {
      const r = await ctx.http.post<any>('/api/conversation/process', { text: String(p.text ?? '').slice(0, 300), language: 'de' });
      ctx.cache.delete(`${ctx.service.id}:states`);
      const reply = r?.response?.speech?.plain?.speech || 'Erledigt';
      return { ok: r?.response?.response_type !== 'error', message: reply };
    },
    /** Explicit on/off (toggle would flip a lamp that is already on). */
    async power(ctx, p) {
      const id = String(p.entity_id);
      const d = domainOf(id);
      if (!TOGGLEABLE.has(d)) throw new Error('Lässt sich nicht schalten');
      const service = d === 'cover' ? (p.on ? 'open_cover' : 'close_cover') : d === 'lock' ? (p.on ? 'lock' : 'unlock') : p.on ? 'turn_on' : 'turn_off';
      await callService(ctx, d, service, { entity_id: id });
      return { ok: true };
    },
    async activate(ctx, p) {
      const id = String(p.entity_id);
      const d = domainOf(id);
      await callService(ctx, d, d.endsWith('button') ? 'press' : 'turn_on', { entity_id: id });
      return { ok: true, message: 'Ausgeführt' };
    },
    async brightness(ctx, p) {
      const v = Number(p.value);
      await callService(ctx, 'light', v > 0 ? 'turn_on' : 'turn_off', v > 0 ? { entity_id: p.entity_id, brightness_pct: v } : { entity_id: p.entity_id });
      return { ok: true };
    },
    async temperature(ctx, p) {
      await callService(ctx, 'climate', 'set_temperature', { entity_id: p.entity_id, temperature: Number(p.value) });
      return { ok: true };
    },
    /** Generic setter for the choice rows; only these attributes, each mapped to its HA service. */
    async set(ctx, p) {
      const id = String(p.entity_id);
      const d = domainOf(id);
      const v = String(p.value ?? '');
      if (!v) throw new Error('Kein Wert');
      if (p.attr === 'rgb' && d === 'light' && fromHex(v)) await callService(ctx, 'light', 'turn_on', { entity_id: id, rgb_color: fromHex(v) });
      else if (p.attr === 'color_temp_kelvin' && d === 'light') await callService(ctx, 'light', 'turn_on', { entity_id: id, color_temp_kelvin: Number(v) });
      else if (p.attr === 'effect' && d === 'light') await callService(ctx, 'light', 'turn_on', { entity_id: id, effect: v });
      else if (p.attr === 'hvac_mode' && d === 'climate') await callService(ctx, 'climate', 'set_hvac_mode', { entity_id: id, hvac_mode: v });
      else if (p.attr === 'option' && CHOOSABLE.has(d)) await callService(ctx, d, 'select_option', { entity_id: id, option: v });
      else throw new Error('Diese Einstellung gibt es hier nicht');
      return { ok: true };
    },
    async position(ctx, p) {
      await callService(ctx, 'cover', 'set_cover_position', { entity_id: p.entity_id, position: Number(p.value) });
      return { ok: true };
    },
  },
});
