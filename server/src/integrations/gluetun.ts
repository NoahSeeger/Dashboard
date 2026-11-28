import { defineIntegration } from './types.ts';
import type { Context } from './types.ts';
import { HttpError } from '../lib/http.ts';

async function vpnStatus(ctx: Context): Promise<string> {
  try {
    return (await ctx.http.get<any>('/v1/vpn/status')).status;
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return (await ctx.http.get<any>('/v1/openvpn/status')).status;
    throw err;
  }
}

async function forwardedPort(ctx: Context): Promise<number | undefined> {
  for (const path of ['/v1/portforward', '/v1/openvpn/portforwarded']) {
    try {
      const r = await ctx.http.get<any>(path);
      return r.port || undefined;
    } catch {
      /* try next */
    }
  }
  return undefined;
}

export default defineIntegration({
  id: 'gluetun',
  name: 'Gluetun',
  icon: 'gluetun',
  category: 'network',
  description: 'VPN-Status, öffentliche IP, Standort und weitergeleiteter Port (Control-Server, Port 8000)',
  website: 'https://github.com/qdm12/gluetun-wiki/blob/main/setup/advanced/control-server.md',
  urlPlaceholder: 'http://gluetun:8000',
  urlHelp:
    'Der Control-Server von Gluetun läuft im Container auf Port 8000 (nicht 8888 = HTTP-Proxy, 8388 = Shadowsocks). ' +
    'Im selben Docker-Netz: http://gluetun:8000. Über die Server-IP muss der Port in Gluetuns compose freigegeben sein, z. B. "8000:8000".',
  fields: [
    {
      key: 'apiKey',
      label: 'API-Key',
      type: 'secret',
      help: 'Seit Gluetun 3.40 braucht der Control-Server eine Rolle mit API-Key für: GET /v1/vpn/status, GET /v1/publicip/ip, GET /v1/portforward (optional PUT /v1/vpn/status für „Neu verbinden“). GET /v1/vpn/settings nicht freigeben – das liefert den privaten VPN-Schlüssel mit.',
    },
    { key: 'username', label: 'Benutzer (Basic Auth, optional)', type: 'string' },
    { key: 'password', label: 'Passwort (Basic Auth, optional)', type: 'secret' },
  ],
  headers: (c) => {
    const h: Record<string, string> = {};
    if (c.apiKey) h['X-API-Key'] = String(c.apiKey);
    if (c.username) h.Authorization = `Basic ${Buffer.from(`${c.username}:${c.password ?? ''}`).toString('base64')}`;
    return h;
  },
  defaultWidget: 'status',

  async health(ctx) {
    const s = await vpnStatus(ctx);
    return { ok: s === 'running', message: s === 'running' ? undefined : `VPN ${s}` };
  },

  widgets: {
    status: {
      name: 'VPN-Status',
      interval: 30,
      options: [
        {
          key: 'show',
          label: 'Anzeigen',
          type: 'multiselect',
          default: 'status,ip,location,provider,port,reconnect',
          options: [
            { value: 'status', label: 'Status' },
            { value: 'ip', label: 'Öffentliche IP' },
            { value: 'location', label: 'Standort' },
            { value: 'provider', label: 'Anbieter' },
            { value: 'port', label: 'Weitergeleiteter Port' },
            { value: 'reconnect', label: 'Knopf „Neu verbinden“' },
          ],
        },
      ],
      async fetch(ctx, o) {
        const show = String(o.show || 'status,ip,location,provider,port,reconnect').split(',').map((s) => s.trim());
        const [status, ip, port] = await Promise.all([vpnStatus(ctx), ctx.http.get<any>('/v1/publicip/ip').catch(() => ({})), show.includes('port') ? forwardedPort(ctx) : null]);
        const running = status === 'running';
        const location = [ip.city, ip.region, ip.country].filter(Boolean).join(', ');
        // "AS208172 Proton AG" → "Proton AG"
        const provider = String(ip.organization ?? '').replace(/^AS\d+\s+/, '');
        const rows: [string, string, string | undefined][] = [
          ['status', 'Status', running ? 'Verbunden' : status],
          ['ip', 'Öffentliche IP', ip.public_ip],
          ['location', 'Standort', location],
          ['provider', 'Anbieter', provider],
          ['port', 'Weitergeleiteter Port', port ? String(port) : undefined],
        ];
        const items = rows.filter(([k, , v]) => show.includes(k) && v).map(([, label, value]) => ({ label, value: value! }));
        return {
          summary: running ? `Verbunden${location ? ` · ${location}` : ''}` : `VPN ${status}`,
          status: running ? 'ok' : 'bad',
          blocks: [
            ...(items.length ? [{ type: 'kv' as const, items }] : []),
            ...(show.includes('reconnect') ? [{ type: 'actions' as const, items: [{ service: ctx.service.id, action: 'reconnect', label: 'Neu verbinden', confirm: 'VPN-Verbindung neu aufbauen?' }] }] : []),
          ],
        };
      },
    },
  },

  adminActions: ['reconnect'],
  actions: {
    async reconnect(ctx) {
      const set = async (status: string) => {
        try {
          await ctx.http.put('/v1/vpn/status', { status });
        } catch (err) {
          if (err instanceof HttpError && err.status === 404) await ctx.http.put('/v1/openvpn/status', { status });
          else throw err;
        }
      };
      await set('stopped');
      await set('running');
      return { ok: true, message: 'VPN wird neu verbunden' };
    },
  },
});
