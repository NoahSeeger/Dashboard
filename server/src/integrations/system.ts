import { readFile, statfs } from 'node:fs/promises';
import { defineIntegration } from './types.ts';
import { bytes, duration, percent } from '../lib/format.ts';
import type { Block, StatItem, Tone } from '../shared/types.ts';

// Reads the host's /proc and /sys: inside a container these show the whole machine
// (CPU, RAM, temperature), not just the container – which is what you want to watch.

const read = (path: string) => readFile(path, 'utf8').catch(() => '');

interface Sample {
  t: number;
  cpu?: number;
  memUsed?: number;
  memTotal?: number;
  temp?: number;
  diskUsed?: number;
  diskTotal?: number;
}

/** One shared measurement every few seconds, however many System widgets are open. */
const history: Sample[] = [];
let cpuPrev = { idle: 0, total: 0 };
let pending: Promise<Sample> | null = null;
const KEEP_MS = 15 * 60_000;

async function measure(): Promise<Sample> {
  const [stat, mem, temp, disk] = await Promise.all([
    read('/proc/stat'),
    read('/proc/meminfo'),
    read('/sys/class/thermal/thermal_zone0/temp'),
    statfs('/').catch(() => null),
  ]);
  const s: Sample = { t: Date.now() };
  const line = stat.split('\n')[0];
  if (line.startsWith('cpu ')) {
    const n = line.trim().split(/\s+/).slice(1).map(Number);
    const idle = n[3] + (n[4] ?? 0);
    const total = n.reduce((a, b) => a + b, 0);
    // share of busy time since the last measurement (the very first one: since boot)
    if (total > cpuPrev.total) s.cpu = (1 - (idle - cpuPrev.idle) / (total - cpuPrev.total)) * 100;
    cpuPrev = { idle, total };
  }
  const kb = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(mem)?.[1] ?? NaN) * 1024;
  if (kb('MemTotal')) {
    s.memTotal = kb('MemTotal');
    s.memUsed = s.memTotal - (kb('MemAvailable') || kb('MemFree'));
  }
  if (temp) s.temp = Number(temp) / 1000;
  if (disk) {
    s.diskTotal = disk.blocks * disk.bsize;
    s.diskUsed = s.diskTotal - disk.bavail * disk.bsize;
  }
  return s;
}

async function sample(): Promise<Sample> {
  const last = history.at(-1);
  if (last && Date.now() - last.t < 4000) return last;
  pending ??= measure().then((s) => {
    history.push(s);
    while (history.length && s.t - history[0].t > KEEP_MS) history.shift();
    pending = null;
    return s;
  });
  return pending;
}

const level = (v: number, warn: number, bad: number): Tone => (v >= bad ? 'bad' : v >= warn ? 'warn' : 'ok');

/** Values that can be shown as number, bar (`bar`: a share of 100 %) or over time. */
const METRICS: Record<string, { label: string; unit: string; value(s: Sample): number | undefined; text(s: Sample): string; tone(v: number): Tone; bar: boolean }> = {
  cpu: { label: 'CPU', unit: '%', value: (s) => s.cpu, text: (s) => percent(s.cpu, 0), tone: (v) => level(v, 70, 90), bar: true },
  memory: {
    label: 'Arbeitsspeicher',
    unit: '%',
    value: (s) => (s.memTotal ? (s.memUsed! / s.memTotal) * 100 : undefined),
    text: (s) => `${bytes(s.memUsed)} / ${bytes(s.memTotal)}`,
    tone: (v) => level(v, 80, 92),
    bar: true,
  },
  temperature: { label: 'Temperatur', unit: '°C', value: (s) => s.temp, text: (s) => `${s.temp?.toFixed(0)} °C`, tone: (v) => level(v, 70, 80), bar: false },
  disk: {
    label: 'Speicherplatz',
    unit: '%',
    value: (s) => (s.diskTotal ? (s.diskUsed! / s.diskTotal) * 100 : undefined),
    text: (s) => `${bytes(s.diskUsed)} / ${bytes(s.diskTotal)}`,
    tone: (v) => level(v, 80, 92),
    bar: true,
  },
};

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
      description: 'Auslastung des Rechners, auf dem das Dashboard läuft – Werte und Darstellung wählbar',
      interval: 5,
      options: [
        {
          key: 'show',
          label: 'Anzeigen',
          type: 'multiselect',
          default: 'cpu,memory,temperature,disk',
          options: [
            ...Object.entries(METRICS).map(([value, m]) => ({ value, label: m.label })),
            { value: 'uptime', label: 'Laufzeit' },
            { value: 'own', label: 'RAM des Dashboards' },
          ],
        },
        {
          key: 'style',
          label: 'Darstellung',
          type: 'select',
          default: 'bars',
          options: [
            { value: 'bars', label: 'Balken' },
            { value: 'numbers', label: 'Zahlen' },
            { value: 'chart', label: 'Verlauf (letzte 15 Minuten)' },
          ],
        },
      ],
      async fetch(_ctx, o) {
        const now = await sample();
        const show = String(o.show || 'cpu,memory,temperature,disk').split(',').map((s) => s.trim());
        const style = String(o.style || 'bars');
        const metrics = Object.entries(METRICS).filter(([k, m]) => show.includes(k) && m.value(now) != null);
        const blocks: Block[] = [];
        const stats: StatItem[] = [];

        for (const [, m] of metrics) {
          const v = m.value(now)!;
          if (style === 'chart') {
            const points = history.filter((s) => m.value(s) != null);
            blocks.push({
              type: 'chart',
              label: `${m.label} · ${m.unit === '%' ? percent(v, 0) : m.text(now)}`,
              unit: m.unit,
              times: points.map((s) => s.t),
              series: [{ label: m.label, points: points.map((s) => Math.round(m.value(s)! * 10) / 10), tone: 'accent' }],
            });
          } else if (style === 'bars' && m.bar) {
            const last = blocks.at(-1);
            const item = { label: m.label, value: m.text(now), percent: v, tone: m.tone(v) };
            if (last?.type === 'bars') last.items.push(item);
            else blocks.push({ type: 'bars', items: [item] });
          } else {
            const tone = m.tone(v);
            stats.push({ label: m.label, value: Math.round(v), unit: m.unit, tone: tone === 'ok' ? undefined : tone });
          }
        }
        if (show.includes('uptime')) {
          const up = Number((await read('/proc/uptime')).split(' ')[0]);
          if (up) stats.push({ label: 'Läuft seit', value: duration(up) });
        }
        if (show.includes('own')) stats.push({ label: 'Dashboard', value: bytes(process.memoryUsage().rss), tone: 'accent' });
        if (stats.length) blocks.push({ type: 'stats', items: stats });

        return {
          status: now.temp != null ? (level(now.temp, 70, 80) as 'ok' | 'warn' | 'bad') : undefined,
          blocks: blocks.length ? blocks : [{ type: 'text', text: 'In den Widget-Einstellungen auswählen, was angezeigt wird.', tone: 'muted' }],
        };
      },
    },
  },
});
