import { readFile, statfs } from 'node:fs/promises';
import { defineIntegration } from './types.ts';
import { bytes, duration, percent } from '../lib/format.ts';
import type { Tone } from '../shared/types.ts';

// Reads the host's /proc and /sys: inside a container these show the whole machine
// (CPU, RAM, temperature), not just the container – which is what you want to watch.

const read = (path: string) => readFile(path, 'utf8').catch(() => '');
const level = (pct: number, warn: number, bad: number): Tone => (pct >= bad ? 'bad' : pct >= warn ? 'warn' : 'ok');

/** CPU busy share since the previous call (first call: since boot). */
async function cpu(state: Record<string, any>): Promise<number | null> {
  const line = (await read('/proc/stat')).split('\n')[0];
  if (!line.startsWith('cpu ')) return null;
  const t = line.trim().split(/\s+/).slice(1).map(Number);
  const idle = t[3] + (t[4] ?? 0);
  const total = t.reduce((a, b) => a + b, 0);
  const prev = state.cpu ?? { idle: 0, total: 0 };
  state.cpu = { idle, total };
  return total > prev.total ? (1 - (idle - prev.idle) / (total - prev.total)) * 100 : null;
}

async function memory() {
  const info = Object.fromEntries(
    (await read('/proc/meminfo'))
      .split('\n')
      .map((l) => /^(\w+):\s+(\d+)/.exec(l))
      .filter((m) => m)
      .map((m) => [m![1], Number(m![2]) * 1024]),
  );
  return info.MemTotal ? { total: info.MemTotal, used: info.MemTotal - (info.MemAvailable ?? info.MemFree) } : null;
}

export default defineIntegration({
  id: 'system',
  name: 'System',
  icon: 'mdi-chip',
  category: 'system',
  description: 'CPU, Arbeitsspeicher, Temperatur und Speicherplatz des Servers – ohne Zusatzprogramm',
  builtin: true,
  needsUrl: false,
  widgets: {
    overview: {
      name: 'Server',
      description: 'Auslastung des Rechners, auf dem das Dashboard läuft',
      interval: 5,
      async fetch(ctx) {
        const [load, mem, temp, disk, uptime] = await Promise.all([
          cpu(ctx.state),
          memory(),
          read('/sys/class/thermal/thermal_zone0/temp').then((t) => (t ? Number(t) / 1000 : null)),
          statfs('/').catch(() => null),
          read('/proc/uptime').then((u) => (u ? Number(u.split(' ')[0]) : null)),
        ]);
        const hist: number[] = (ctx.state.history ??= []);
        const times: number[] = (ctx.state.times ??= []);
        if (load != null) {
          hist.push(Math.round(load));
          times.push(Date.now());
          if (hist.length > 120) (hist.shift(), times.shift());
        }
        const bars = [];
        if (load != null) bars.push({ label: 'CPU', value: percent(load, 0), percent: load, tone: level(load, 70, 90) });
        if (mem) {
          const p = (mem.used / mem.total) * 100;
          bars.push({ label: 'Arbeitsspeicher', value: `${bytes(mem.used)} / ${bytes(mem.total)}`, percent: p, tone: level(p, 80, 92) });
        }
        if (disk) {
          const total = disk.blocks * disk.bsize;
          const used = total - disk.bavail * disk.bsize;
          const p = (used / total) * 100;
          bars.push({ label: 'Speicherplatz', value: `${bytes(used)} / ${bytes(total)}`, percent: p, tone: level(p, 80, 92) });
        }
        const own = process.memoryUsage().rss;
        return {
          summary: temp != null ? `${temp.toFixed(0)} °C${uptime ? ` · läuft seit ${duration(uptime)}` : ''}` : undefined,
          status: temp != null && temp >= 80 ? 'bad' : temp != null && temp >= 70 ? 'warn' : 'ok',
          blocks: [
            { type: 'bars', items: bars },
            {
              type: 'stats',
              items: [
                ...(temp != null ? [{ label: 'Temperatur', value: temp.toFixed(0), unit: '°C', tone: temp >= 80 ? ('bad' as const) : temp >= 70 ? ('warn' as const) : undefined }] : []),
                { label: 'Dashboard', value: bytes(own), tone: 'accent' as const },
              ],
            },
            ...(hist.length > 2 ? [{ type: 'chart' as const, label: 'CPU (letzte Minuten)', unit: '%', times: [...times], series: [{ label: 'CPU', points: [...hist], tone: 'accent' as const }] }] : []),
          ],
        };
      },
    },
  },
});
