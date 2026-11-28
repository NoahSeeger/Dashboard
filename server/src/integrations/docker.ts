import { defineIntegration, limitOption } from './types.ts';
import type { Context } from './types.ts';
import { bytes, percent } from '../lib/format.ts';
import { bestScore } from '../lib/match.ts';
import type { ActionRef, ListItem, LogLine, SearchResult, Tone } from '../shared/types.ts';

interface Container {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  health?: 'healthy' | 'unhealthy' | 'starting';
  project?: string;
}

async function containers(ctx: Context): Promise<Container[]> {
  return ctx.cache.get(`${ctx.service.id}:containers`, 5000, async () => {
    const list = await ctx.http.get<any[]>('/containers/json', { query: { all: true } });
    return list.map((c) => {
      const health = /\((healthy|unhealthy)\)/.exec(c.Status)?.[1] ?? (/health: starting/.test(c.Status) ? 'starting' : undefined);
      return {
        id: c.Id,
        name: (c.Names?.[0] ?? c.Id).replace(/^\//, ''),
        image: c.Image,
        state: c.State,
        status: c.Status,
        health: health as Container['health'],
        project: c.Labels?.['com.docker.compose.project'],
      };
    });
  });
}

function tone(c: Container): Tone {
  if (c.health === 'unhealthy' || c.state === 'dead' || c.state === 'restarting') return 'bad';
  if (c.health === 'starting' || c.state === 'paused' || c.state === 'created') return 'warn';
  if (c.state === 'running') return 'ok';
  return 'muted';
}

function label(c: Container): string {
  if (c.health) return c.health === 'starting' ? 'startet' : c.health;
  return { running: 'läuft', exited: 'gestoppt', paused: 'pausiert', restarting: 'startet neu', created: 'erstellt', dead: 'tot' }[c.state] ?? c.state;
}

function containerActions(ctx: Context, c: Container): ActionRef[] {
  const p = { id: c.id, name: c.name };
  if (c.state === 'running') {
    return [
      { service: ctx.service.id, action: 'restart', params: p, label: 'Neustarten' },
      { service: ctx.service.id, action: 'stop', params: p, label: 'Stoppen', tone: 'bad', confirm: `Container „${c.name}“ stoppen?` },
    ];
  }
  return [{ service: ctx.service.id, action: 'start', params: p, label: 'Starten', tone: 'accent' }];
}

async function stats(ctx: Context, id: string): Promise<{ cpu: number; mem: number } | null> {
  try {
    const s = await ctx.http.get<any>(`/containers/${id}/stats`, { query: { stream: false }, timeout: 5000 });
    const cpuDelta = s.cpu_stats.cpu_usage.total_usage - (s.precpu_stats.cpu_usage?.total_usage ?? 0);
    const sysDelta = s.cpu_stats.system_cpu_usage - (s.precpu_stats.system_cpu_usage ?? 0);
    const cpus = s.cpu_stats.online_cpus ?? s.cpu_stats.cpu_usage.percpu_usage?.length ?? 1;
    const cache = s.memory_stats.stats?.inactive_file ?? s.memory_stats.stats?.cache ?? 0;
    return { cpu: sysDelta > 0 ? (cpuDelta / sysDelta) * cpus * 100 : 0, mem: (s.memory_stats.usage ?? 0) - cache };
  } catch {
    return null;
  }
}

/**
 * Last lines of a container's output. Without a TTY Docker interleaves stdout and stderr in
 * frames with an 8-byte header (stream, 0, 0, 0, length); with a TTY it sends plain text.
 */
async function logs(ctx: Context, name: string, tail: number): Promise<LogLine[]> {
  const res = await ctx.http.request<Response>(`/containers/${encodeURIComponent(name)}/logs`, {
    query: { stdout: 1, stderr: 1, timestamps: 1, tail },
    raw: true,
  });
  if (!res.ok) throw new Error(res.status === 404 ? `Container „${name}“ nicht gefunden` : `HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const chunks: { text: string; err: boolean }[] = [];
  const framed = buf.length >= 8 && buf[0] <= 2 && buf[1] === 0 && buf[2] === 0 && buf[3] === 0;
  if (framed) {
    for (let i = 0; i + 8 <= buf.length; ) {
      const len = buf.readUInt32BE(i + 4);
      chunks.push({ text: buf.toString('utf8', i + 8, i + 8 + len), err: buf[i] === 2 });
      i += 8 + len;
    }
  } else chunks.push({ text: buf.toString('utf8'), err: false });
  const out: LogLine[] = [];
  for (const c of chunks) {
    for (const raw of c.text.split('\n')) {
      // timestamp first (requested above), colour codes removed
      const m = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) ?(.*)$/.exec(raw.replace(/\x1b\[[\d;]*[A-Za-z]/g, '').trimEnd());
      if (!m || !m[2]) continue;
      const text = m[2];
      const tone: Tone | undefined = /\b(error|fatal|panic|critical|exception)\b/i.test(text) ? 'bad' : /\bwarn(ing)?\b/i.test(text) ? 'warn' : c.err ? 'warn' : undefined;
      out.push({ text, time: Date.parse(m[1]), source: name, tone });
    }
  }
  return out;
}

async function logsBlock(ctx: Context, o: Record<string, any>, tail: number) {
  const names = String(o.containers ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!names.length) return { blocks: [{ type: 'text' as const, text: 'Container in den Widget-Einstellungen auswählen.', tone: 'muted' as const }] };
  const all = (await Promise.all(names.map((n) => logs(ctx, n, tail)))).flat().sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
  const lines = all.slice(-tail).map((l) => (names.length > 1 ? l : { ...l, source: undefined }));
  const errors = lines.filter((l) => l.tone === 'bad').length;
  return {
    summary: `${names.join(', ')}${errors ? ` · ${errors} Fehler` : ''}`,
    status: errors ? ('warn' as const) : undefined,
    blocks: [{ type: 'log' as const, lines, empty: 'Noch keine Ausgabe' }],
  };
}

export default defineIntegration({
  id: 'docker',
  name: 'Docker',
  icon: 'docker',
  category: 'system',
  description: 'Container-Status und Health, CPU/RAM, Starten/Stoppen/Neustarten',
  website: 'https://www.docker.com',
  bang: 'd',
  needsUrl: false,
  fields: [
    {
      key: 'endpoint',
      label: 'Docker-Endpunkt',
      type: 'string',
      default: 'unix:///var/run/docker.sock',
      help: 'Socket (in den Container mounten) oder z. B. http://docker-socket-proxy:2375',
    },
  ],
  connection(service) {
    const ep = String(service.config.endpoint || 'unix:///var/run/docker.sock');
    if (ep.startsWith('unix://')) return { baseUrl: 'http://docker', socketPath: ep.slice('unix://'.length) };
    return { baseUrl: ep.replace(/^tcp:\/\//, 'http://') };
  },
  defaultWidget: 'containers',

  async health(ctx) {
    await ctx.http.get('/_ping');
  },

  widgets: {
    containers: {
      name: 'Container',
      interval: 15,
      options: [
        limitOption(8, 'Anzahl Container'),
        { key: 'filter', label: 'Nur diese Container (optional)', type: 'text', placeholder: 'jellyfin, sonarr, radarr' },
        { key: 'stats', label: 'CPU/RAM anzeigen', type: 'boolean', default: true },
        { key: 'problemsFirst', label: 'Probleme zuerst', type: 'boolean', default: true },
      ],
      async fetch(ctx, o) {
        let list = await containers(ctx);
        const filter = String(o.filter ?? '')
          .split(/[\s,]+/)
          .filter(Boolean);
        if (filter.length) list = list.filter((c) => filter.some((f) => c.name.includes(f)));
        const order: Record<Tone, number> = { bad: 0, warn: 1, ok: 2, muted: 3, default: 4, accent: 4, info: 4 };
        if (o.problemsFirst !== false) list = [...list].sort((a, b) => order[tone(a)] - order[tone(b)] || a.name.localeCompare(b.name));
        else list = [...list].sort((a, b) => a.name.localeCompare(b.name));
        const shown = list.slice(0, Number(o.limit) || 8);
        const st = o.stats !== false ? await Promise.all(shown.map((c) => (c.state === 'running' ? stats(ctx, c.id) : null))) : [];
        const all = await containers(ctx);
        const running = all.filter((c) => c.state === 'running').length;
        const unhealthy = all.filter((c) => tone(c) === 'bad').length;
        const items: ListItem[] = shown.map((c, i) => ({
          title: c.name,
          subtitle: label(c),
          meta: st[i] ? `${percent(st[i]!.cpu)} · ${bytes(st[i]!.mem)}` : c.status,
          status: tone(c),
          actions: containerActions(ctx, c),
        }));
        return {
          summary: `${running}/${all.length} laufen${unhealthy ? ` · ${unhealthy} mit Problemen` : ''}`,
          status: unhealthy ? 'bad' : 'ok',
          blocks: [{ type: 'list', items, empty: 'Keine Container' }],
        };
      },
    },
    logs: {
      name: 'Logs',
      description: 'Die letzten Zeilen eines oder mehrerer Container',
      interval: 5,
      size: 2,
      // logs can contain addresses, tokens and other secrets
      admin: true,
      options: [
        { key: 'containers', label: 'Container', type: 'multiselect', source: 'containers', required: true, placeholder: 'Container suchen…' },
        { key: 'lines', label: 'Zeilen', type: 'number', default: 40, min: 5, max: 200 },
      ],
      fetch: (ctx, o) => logsBlock(ctx, o, Number(o.lines) || 40),
      detail: (ctx, o) => logsBlock(ctx, o, 500),
    },
    summary: {
      name: 'Zusammenfassung',
      interval: 30,
      async fetch(ctx) {
        const all = await containers(ctx);
        const running = all.filter((c) => c.state === 'running').length;
        const problems = all.filter((c) => tone(c) === 'bad');
        return {
          blocks: [
            {
              type: 'stats',
              items: [
                { label: 'Laufen', value: running, tone: 'ok' },
                { label: 'Gestoppt', value: all.length - running, tone: 'muted' },
                { label: 'Probleme', value: problems.length, tone: problems.length ? 'bad' : 'ok' },
              ],
            },
            ...(problems.length ? [{ type: 'list' as const, items: problems.map((c) => ({ title: c.name, subtitle: label(c), status: 'bad' as const, actions: containerActions(ctx, c) })) }] : []),
          ],
        };
      },
    },
  },

  async search(ctx, q) {
    const list = await containers(ctx);
    const out: SearchResult[] = [];
    for (const c of list) {
      const score = bestScore(q.text, c.name, c.image.split(':')[0].split('/').pop(), c.project);
      if (score < 0.6) continue;
      out.push({
        id: `docker:${c.id}`,
        title: c.name,
        subtitle: `Container · ${label(c)} · ${c.image}`,
        group: `${ctx.service.name} · Container`,
        kind: 'container',
        score: score * 0.7,
        actions: containerActions(ctx, c),
      });
    }
    return out;
  },

  adminActions: ['start', 'stop', 'restart'],
  async fieldOptions(ctx, source) {
    if (source !== 'containers') return [];
    return (await containers(ctx))
      .sort((a, b) => (a.project ?? '~').localeCompare(b.project ?? '~') || a.name.localeCompare(b.name))
      .map((c) => ({ value: c.name, label: c.name, group: c.project ?? 'Ohne Stack', hint: label(c) }));
  },
  actions: {
    async start(ctx, p) {
      await ctx.http.post(`/containers/${p.id}/start`);
      ctx.cache.delete(`${ctx.service.id}:containers`);
      return { ok: true, message: `${p.name} gestartet` };
    },
    async stop(ctx, p) {
      await ctx.http.post(`/containers/${p.id}/stop`, undefined, { timeout: 30000 });
      ctx.cache.delete(`${ctx.service.id}:containers`);
      return { ok: true, message: `${p.name} gestoppt` };
    },
    async restart(ctx, p) {
      await ctx.http.post(`/containers/${p.id}/restart`, undefined, { timeout: 60000 });
      ctx.cache.delete(`${ctx.service.id}:containers`);
      return { ok: true, message: `${p.name} neu gestartet` };
    },
  },
});
