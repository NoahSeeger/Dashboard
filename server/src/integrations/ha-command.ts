/**
 * Understands short commands for Home Assistant in the search: "hauptlampe rot",
 * "hauptlampe auf rot", "mach die hauptlampe rot", "flur aus", "wohnzimmer 30 %".
 * Word order does not matter: known command words are taken out, filler words dropped,
 * and what remains is the device name. No regex grammar, no AI – a small word list.
 */
import { normalize } from '../lib/match.ts';

/** Quick colours, shown as buttons and understood as words in the search. */
export const COLOR_PRESETS = [
  { label: 'Rot', value: '#ff3b30', words: ['rot'] },
  { label: 'Orange', value: '#ff9500', words: ['orange'] },
  { label: 'Gelb', value: '#ffd60a', words: ['gelb'] },
  { label: 'Grün', value: '#34c759', words: ['gruen'] },
  { label: 'Türkis', value: '#30d5c8', words: ['tuerkis'] },
  { label: 'Blau', value: '#0a84ff', words: ['blau'] },
  { label: 'Lila', value: '#af52de', words: ['lila', 'violett'] },
  { label: 'Pink', value: '#ff2d92', words: ['pink', 'rosa'] },
];

/** Position in the lamp's own Kelvin range: warm = its warmest, kalt = its coldest. */
const WHITE_WORDS: Record<string, [number, string]> = {
  warm: [0, 'Warmweiß'],
  warmweiss: [0, 'Warmweiß'],
  neutral: [0.5, 'Neutralweiß'],
  weiss: [0.5, 'Weiß'],
  kalt: [1, 'Kaltweiß'],
  kaltweiss: [1, 'Kaltweiß'],
};

export type Intent =
  | { kind: 'on' | 'off'; label: string }
  | { kind: 'color'; value: string; label: string }
  | { kind: 'white'; position: number; label: string }
  | { kind: 'brightness'; value: number; label: string };

const ON = new Set(['an', 'ein', 'einschalten', 'anschalten', 'anmachen', 'on']);
const OFF = new Set(['aus', 'ausschalten', 'ausmachen', 'off']);
const FILLER = new Set(['auf', 'mach', 'mache', 'machen', 'bitte', 'die', 'der', 'das', 'den', 'dem', 'im', 'in', 'stell', 'stelle', 'stellen', 'setz', 'setze', 'setzen', 'schalt', 'schalte', 'schalten', 'dimm', 'dimme', 'dimmen', 'helligkeit', 'prozent', 'zu', 'mal']);

export function parseCommand(text: string): { rest: string; intent: Intent } | null {
  const words = normalize(text.replace(/(\d)\s*%/g, '$1 prozent')).split(' ').filter(Boolean);
  let intent: Intent | null = null;
  const rest: string[] = [];
  for (const w of words) {
    const color: (typeof COLOR_PRESETS)[number] | undefined = intent ? undefined : COLOR_PRESETS.find((c) => c.words.includes(w));
    if (color) intent = { kind: 'color', value: color.value, label: color.label };
    else if (!intent && WHITE_WORDS[w]) intent = { kind: 'white', position: WHITE_WORDS[w][0], label: WHITE_WORDS[w][1] };
    else if (!intent && ON.has(w)) intent = { kind: 'on', label: 'Einschalten' };
    else if (!intent && OFF.has(w)) intent = { kind: 'off', label: 'Ausschalten' };
    else if (!intent && /^\d{1,3}$/.test(w) && Number(w) <= 100) intent = { kind: 'brightness', value: Number(w), label: `${w} %` };
    else if (!FILLER.has(w)) rest.push(w);
  }
  // A command needs both: something to do and a name to do it to.
  return intent && rest.length ? { rest: rest.join(' '), intent } : null;
}
