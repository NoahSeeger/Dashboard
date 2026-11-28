import { defineIntegration } from './types.ts';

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
    const res = await ctx.http.request<Response>(ctx.service.config.healthPath || '/', { raw: true, headers: { Accept: '*/*' } });
    await res.body?.cancel();
    const expect = Number(ctx.service.config.expectStatus);
    const ok = expect ? res.status === expect : res.status < 400;
    return { ok, message: ok ? undefined : `HTTP ${res.status}` };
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
        const t0 = Date.now();
        const res = await ctx.http.request<Response>(ctx.service.config.healthPath || '/', { raw: true, headers: { Accept: '*/*' } });
        await res.body?.cancel();
        const ms = Date.now() - t0;
        const history: number[] = (ctx.state.history ??= []);
        const times: number[] = (ctx.state.times ??= []);
        history.push(ms);
        times.push(Date.now());
        if (history.length > 30) {
          history.shift();
          times.shift();
        }
        const ok = res.status < 400;
        const stats = [
          ...(show.includes('status') ? [{ label: 'Status', value: res.status, tone: ok ? ('ok' as const) : ('bad' as const) }] : []),
          ...(show.includes('time') ? [{ label: 'Antwortzeit', value: ms, unit: 'ms' }] : []),
        ];
        return {
          summary: ok ? 'Online' : `HTTP ${res.status}`,
          status: ok ? 'ok' : 'bad',
          blocks: [
            ...(stats.length ? [{ type: 'stats' as const, items: stats }] : []),
            ...(show.includes('chart') && history.length > 2 ? [{ type: 'chart' as const, unit: 'ms', times: [...times], series: [{ label: 'Antwortzeit', points: [...history] }] }] : []),
          ],
        };
      },
    },
  },
});
