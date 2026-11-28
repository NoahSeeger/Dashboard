import { defineIntegration } from './types.ts';
import type { Context } from './types.ts';

interface Probe {
  t: number;
  status: number;
  ok: boolean;
  ms: number;
}

/**
 * One request to the check path. Health checks and widgets share the results, so the
 * response time graph fills from the minute-by-minute health check, even with no widget open.
 */
async function probe(ctx: Context): Promise<Probe> {
  const t0 = Date.now();
  const res = await ctx.http.request<Response>(ctx.service.config.healthPath || '/', { raw: true, headers: { Accept: '*/*' } });
  await res.body?.cancel();
  const expect = Number(ctx.service.config.expectStatus);
  const p = { t: Date.now(), status: res.status, ok: expect ? res.status === expect : res.status < 400, ms: Date.now() - t0 };
  const list: Probe[] = (ctx.state.probes ??= []);
  list.push(p);
  if (list.length > 60) list.shift(); // last hour
  return p;
}

/** Any web app without a dedicated integration: link + up/down + response time. */
export default defineIntegration({
  id: 'website',
  name: 'Website / Link',
  icon: 'mdi-web',
  category: 'other',
  description: 'Beliebiger Dienst als Link mit Erreichbarkeits-Check',
  fields: [
    { key: 'healthPath', label: 'Pfad für den Check', type: 'string', default: '/', help: 'z. B. /health oder /api/ping' },
    { key: 'expectStatus', label: 'Erwarteter Statuscode (leer = 2xx/3xx)', type: 'number', min: 100, max: 599 },
  ],
  defaultWidget: 'status',
  favicon: true,

  async health(ctx) {
    const r = await probe(ctx);
    return { ok: r.ok, message: r.ok ? undefined : `HTTP ${r.status}` };
  },

  widgets: {
    status: {
      name: 'Status',
      interval: 60,
      options: [
        {
          key: 'show',
          label: 'Anzeigen',
          type: 'multiselect',
          default: 'status,time,chart',
          options: [
            { value: 'status', label: 'Statuscode' },
            { value: 'time', label: 'Antwortzeit' },
            { value: 'chart', label: 'Verlauf der Antwortzeit' },
          ],
        },
      ],
      async fetch(ctx, o) {
        const show = String(o.show || 'status,time,chart').split(',').map((s) => s.trim());
        // the regular health check (every minute) measures anyway – only ask again if that is old
        const last = (ctx.state.probes as Probe[] | undefined)?.at(-1);
        const r = last && Date.now() - last.t < 30_000 ? last : await probe(ctx);
        const probes: Probe[] = ctx.state.probes;
        const ok = r.ok;
        const stats = [
          ...(show.includes('status') ? [{ label: 'Status', value: r.status, tone: ok ? ('ok' as const) : ('bad' as const) }] : []),
          ...(show.includes('time') ? [{ label: 'Antwortzeit', value: r.ms, unit: 'ms' }] : []),
        ];
        return {
          summary: ok ? 'Online' : `HTTP ${r.status}`,
          status: ok ? 'ok' : 'bad',
          blocks: [
            ...(stats.length ? [{ type: 'stats' as const, items: stats }] : []),
            ...(show.includes('chart') && probes.length > 1
              ? [{ type: 'chart' as const, unit: 'ms', times: probes.map((p) => p.t), series: [{ label: 'Antwortzeit', points: probes.map((p) => p.ms) }] }]
              : []),
          ],
        };
      },
    },
  },
});
