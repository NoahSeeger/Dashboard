/**
 * Understands short commands for Home Assistant in the search: "hauptlampe rot",
 * "hauptlampe auf rot", "mach die hauptlampe rot", "flur aus", "wohnzimmer 30 %".
 * Word order does not matter: known command words are taken out, filler words dropped,
 * and what remains is the device name. No regex grammar, no AI – a small word list.
 */
import { normalize } from '../lib/match.ts';

export type Intent =
  | { kind: 'on' | 'off'; label: string }
  | { kind: 'color'; value: string; label: string }
  | { kind: 'white'; kelvin: number; label: string }
  | { kind: 'brightness'; value: number; label: string };

/** German colour words → CSS colour names (HA light.turn_on color_name). Normalised spelling (ü → ue). */
const COLOR_WORDS: Record<string, [string, string]> = {
  rot: ['red', 'Rot'],
  orange: ['orange', 'Orange'],
  gelb: ['gold', 'Gelb'],
  gruen: ['limegreen', 'Grün'],
  tuerkis: ['turquoise', 'Türkis'],
  blau: ['blue', 'Blau'],
  lila: ['purple', 'Lila'],
  violett: ['purple', 'Lila'],
  pink: ['hotpink', 'Pink'],
  rosa: ['hotpink', 'Pink'],
};
const WHITE_WORDS: Record<string, [number, string]> = {
  warm: [2700, 'Warmweiß'],
  warmweiss: [2700, 'Warmweiß'],
  neutral: [4000, 'Neutralweiß'],
  weiss: [4000, 'Weiß'],
  kalt: [6500, 'Kaltweiß'],
  kaltweiss: [6500, 'Kaltweiß'],
};
const ON = new Set(['an', 'ein', 'einschalten', 'anschalten', 'anmachen', 'on']);
const OFF = new Set(['aus', 'ausschalten', 'ausmachen', 'off']);
const FILLER = new Set(['auf', 'mach', 'mache', 'machen', 'bitte', 'die', 'der', 'das', 'den', 'dem', 'im', 'in', 'stell', 'stelle', 'stellen', 'setz', 'setze', 'setzen', 'schalt', 'schalte', 'schalten', 'dimm', 'dimme', 'dimmen', 'helligkeit', 'prozent', 'zu', 'mal']);

export function parseCommand(text: string): { rest: string; intent: Intent } | null {
  const words = normalize(text.replace(/(\d)\s*%/g, '$1 prozent')).split(' ').filter(Boolean);
  let intent: Intent | null = null;
  const rest: string[] = [];
  for (const w of words) {
    if (!intent && COLOR_WORDS[w]) intent = { kind: 'color', value: COLOR_WORDS[w][0], label: COLOR_WORDS[w][1] };
    else if (!intent && WHITE_WORDS[w]) intent = { kind: 'white', kelvin: WHITE_WORDS[w][0], label: WHITE_WORDS[w][1] };
    else if (!intent && ON.has(w)) intent = { kind: 'on', label: 'Einschalten' };
    else if (!intent && OFF.has(w)) intent = { kind: 'off', label: 'Ausschalten' };
    else if (!intent && /^\d{1,3}$/.test(w) && Number(w) <= 100) intent = { kind: 'brightness', value: Number(w), label: `${w} %` };
    else if (!FILLER.has(w)) rest.push(w);
  }
  // A command needs both: something to do and a name to do it to.
  return intent && rest.length ? { rest: rest.join(' '), intent } : null;
}
