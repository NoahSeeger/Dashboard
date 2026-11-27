/** How long ago, for "seit …": "12 Min.", "3 Std. 12 Min.", "4 Tagen 3 Std.". */
export function since(ts: number): string {
  const min = Math.floor((Date.now() - ts) / 60_000);
  if (min < 1) return 'weniger als 1 Min.';
  if (min < 60) return `${min} Min.`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} Std.${min % 60 ? ` ${min % 60} Min.` : ''}`;
  const d = Math.floor(h / 24);
  return `${d} ${d === 1 ? 'Tag' : 'Tagen'}${h % 24 ? ` ${h % 24} Std.` : ''}`;
}

/** The exact moment, e.g. for a tooltip: "27.11.2026, 14:02". */
export const at = (ts: number) => new Date(ts).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' });
