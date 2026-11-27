<script module lang="ts">
  type Values = { on: boolean; level: number; color: string; kelvin: number };
  type Held = Partial<Values> & { at?: number };
  /** What was just set, per device – shared by every control showing it (widgets, search), so all switch at once. */
  const held = new Map<string, Held>();
  const heldChanged = $state({ n: 0 });
</script>

<script lang="ts">
  import { rangeFill } from '../lib/actions.ts';
  import { runAction } from '../lib/api.ts';
  import { toast } from '../lib/store.svelte.ts';
  import type { ActionRef, ToggleItem } from '../lib/types.ts';
  import Glyph from './Glyph.svelte';

  /** open: show colour & co. without clicking (the selected row in the search). */
  let { item, compact = false, open = false }: { item: ToggleItem; compact?: boolean; open?: boolean } = $props();

  // Optimistic local state so the switch reacts instantly.
  let on = $state(false);
  let level = $state(0);
  let busy = $state(false);
  /** Sliders the user is moving right now: refreshes must not pull them out of the hand. */
  const adjusting = { level: false, kelvin: false };
  /** Last brightness seen while on, so switching on does not show 0 % until the device reports. */
  let lastLevel = 0;
  // Colour, white tone, effect … stay folded away so widgets with many lights remain calm.
  let expanded = $state(false);
  const extras = $derived(Boolean(item.color || item.kelvin || item.choices?.length) && !item.readonly);
  const showExtras = $derived(extras && (open || expanded));
  let color = $state('');
  let kelvin = $state(0);
  let chosen: Record<string, string> = $state({});

  // What the user just set is kept until the device reports it, so a refresh that still carries the
  // old value (devices take a few seconds to report back) cannot make the control jump back and forth.
  // If the device has not confirmed within HOLD_MS, its reported state wins again.
  const HOLD_MS = 10_000;
  // The action and its parameters (e.g. entity_id) identify the device.
  const key = $derived(item.action ? `${item.action.service}:${JSON.stringify(item.action.params ?? {})}` : '');
  let local: Held = {}; // controls without a device key keep their hold to themselves
  function pending(): Held {
    if (!key) return local;
    let p = held.get(key);
    if (!p) held.set(key, (p = {}));
    return p;
  }
  function hold(values: Partial<Values>) {
    Object.assign(pending(), values, { at: Date.now() });
    heldChanged.n++;
    setTimeout(() => heldChanged.n++, HOLD_MS + 50);
  }
  /** Devices round colours a little (HA converts to hue/saturation and back). */
  const sameColor = (a: string, b: string) => {
    if (!a || !b) return a === b;
    const ch = (h: string, i: number) => parseInt(h.slice(1 + i * 2, 3 + i * 2), 16);
    return [0, 1, 2].every((i) => Math.abs(ch(a, i) - ch(b, i)) <= 16);
  };
  const confirmed = (field: keyof Values, real: Values[typeof field]) => {
    const p = pending();
    const want = p[field];
    if (want === undefined) return real;
    const close =
      field === 'color' ? sameColor(String(want), String(real)) : typeof want === 'number' ? Math.abs(want - Number(real)) <= (field === 'kelvin' ? 60 : 1) : want === real;
    if (close || Date.now() - (p.at ?? 0) > HOLD_MS) {
      delete p[field];
      return real;
    }
    return want;
  };
  $effect(() => {
    void heldChanged.n;
    on = confirmed('on', item.on) as boolean;
    if (item.on && item.slider?.value) lastLevel = item.slider.value;
    if (!adjusting.level) level = confirmed('level', item.slider?.value ?? 0) as number;
    color = confirmed('color', item.color?.value ?? '') as string;
    // No white tone reported (colour mode, or the lamp is just switching): keep the slider where it is.
    if (!adjusting.kelvin && item.kelvin) {
      if (item.kelvin.value != null) kelvin = confirmed('kelvin', item.kelvin.value) as number;
      else if (!kelvin) kelvin = Math.round((item.kelvin.min + item.kelvin.max) / 2 / 100) * 100;
    }
  });

  const unit = $derived(item.slider?.unit === '%' ? '%' : (item.slider?.unit ?? ''));

  /** Also used by the search for Enter, so there is only one way to switch. */
  export async function flip() {
    if (!item.action || item.readonly || busy) return;
    busy = true;
    // Send the wanted state, not "toggle"; the real state comes back via the refresh after every action.
    const want = !on;
    on = want;
    // A lamp comes back at its last brightness and goes to 0 when off – show that right away.
    const dims = item.slider?.unit === '%';
    if (dims) level = want ? lastLevel || level : 0;
    hold({ on: want, ...(dims && (want ? level > 0 : true) ? { level } : {}) });
    try {
      const r = await runAction(item.action, { on: want });
      if (!r.ok) fail(r.message);
      else if (r.message) toast(r.message, 'ok');
    } catch (e) {
      fail((e as Error).message);
    } finally {
      busy = false;
    }
  }

  /** A failed call: forget what was held and show the device's state again. */
  function fail(message?: string) {
    if (key) held.delete(key);
    else local = {};
    heldChanged.n++;
    toast(message ?? 'Fehlgeschlagen', 'bad');
  }

  /** Colour, white tone and choices: setting any of them also switches the device on. */
  async function apply(action: ActionRef, value: string | number, held: Partial<Values> = {}) {
    if (item.action) on = true;
    hold({ ...held, ...(item.action ? { on: true } : {}) });
    try {
      const r = await runAction(action, { value });
      if (!r.ok) fail(r.message);
    } catch (e) {
      fail((e as Error).message);
    }
  }

  async function slide() {
    adjusting.level = false;
    if (!item.slider) return;
    const isPercent = item.slider.unit === '%';
    if (isPercent) on = level > 0;
    hold({ level, ...(isPercent ? { on: level > 0 } : {}) });
    try {
      const r = await runAction(item.slider.action, { value: level });
      if (!r.ok) fail(r.message);
    } catch (e) {
      fail((e as Error).message);
    }
  }
</script>

<div class="toggle" class:on class:compact class:readonly={item.readonly}>
  <div class="top">
    <div class="text">
      <div class="title clamp-2" title={item.title}>{item.title}</div>
      {#if item.subtitle}<div class="sub" title={item.subtitle}>{item.subtitle}</div>{/if}
    </div>
    {#if extras && !open}
      <button class="icon-btn more" aria-expanded={expanded} aria-label="{item.title}: weitere Einstellungen" title="Farbe & mehr" onclick={() => (expanded = !expanded)}>
        <Glyph name="palette" size={16} />
      </button>
    {/if}
    {#if item.action && !item.readonly}
      <button class="switch" role="switch" aria-checked={on} aria-label="{item.title} {on ? 'ausschalten' : 'einschalten'}" onclick={flip} disabled={busy}>
        <span class="knob"></span>
      </button>
    {/if}
  </div>
  {#if item.slider}
    <div class="slider">
      <input
        type="range"
        min={item.slider.min}
        max={item.slider.max}
        step={item.slider.unit === '°C' ? 0.5 : 1}
        bind:value={level}
        use:rangeFill={level}
        oninput={() => (adjusting.level = true)}
        onchange={slide}
        onblur={() => (adjusting.level = false)}
        aria-label="{item.title}: {item.slider.action.label}"
      />
      <span class="val">{level.toLocaleString('de-DE')}<small>{unit}</small></span>
    </div>
  {/if}
  {#if showExtras}
    <div class="extras">
      {#if item.color}
        {@const c = item.color}
        <div class="row" role="group" aria-label="{item.title}: Farbe">
          <span class="label">Farbe</span>
          {#each c.presets as p (p.value)}
            <button class="swatch" class:active={sameColor(color, p.value)} style:background={p.value} aria-label={p.label} aria-pressed={sameColor(color, p.value)} title={p.label} onclick={() => ((color = p.value), apply(c.action, p.value, { color: p.value }))}></button>
          {/each}
          <label class="picker" title="Eigene Farbe">
            <input type="color" value={color || '#ffffff'} aria-label="{item.title}: eigene Farbe" onchange={(e) => ((color = e.currentTarget.value), apply(c.action, color, { color }))} />
          </label>
        </div>
      {/if}
      {#if item.kelvin}
        {@const k = item.kelvin}
        <div class="row">
          <span class="label">Weißton</span>
          <input
            class="kelvin"
            type="range"
            min={k.min}
            max={k.max}
            step={100}
            bind:value={kelvin}
            oninput={() => (adjusting.kelvin = true)}
            onchange={() => ((adjusting.kelvin = false), (color = ''), apply(k.action, kelvin, { kelvin, color: '' }))}
            onblur={() => (adjusting.kelvin = false)}
            aria-label="{item.title}: Weißton in Kelvin"
          />
          <span class="val">{kelvin.toLocaleString('de-DE')}<small> K</small></span>
        </div>
      {/if}
      {#each item.choices ?? [] as row (row.label)}
        <div class="row" role="group" aria-label="{item.title}: {row.label}">
          <span class="label">{row.label}</span>
          {#each row.options as o (o.value)}
            {@const active = (chosen[row.label] ?? row.value) === o.value}
            <button class="chip" class:active aria-pressed={active} onclick={() => ((chosen[row.label] = o.value), apply(row.action, o.value))}>{o.label}</button>
          {/each}
        </div>
      {/each}
    </div>
  {/if}
</div>

<style>
  .extras {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }
  .label {
    font-size: 12px;
    color: var(--muted);
    width: 64px;
    flex: none;
  }
  .swatch,
  .picker {
    width: 22px;
    height: 22px;
    border-radius: 50%;
    border: 2px solid color-mix(in srgb, var(--text) 15%, transparent);
    cursor: pointer;
    padding: 0;
    flex: none;
  }
  /* the free picker: a rainbow dot that opens the browser's colour dialog */
  .picker {
    position: relative;
    overflow: hidden;
    background: conic-gradient(red, yellow, lime, aqua, blue, magenta, red);
  }
  .picker input {
    position: absolute;
    inset: 0;
    opacity: 0;
    cursor: pointer;
  }
  /* track shows the actual white tones, warm (left) to cold (right) */
  .kelvin {
    flex: 1;
    min-width: 120px;
    width: auto;
  }
  .kelvin::-webkit-slider-runnable-track {
    background: linear-gradient(90deg, #ffb46b, #fff4e5, #cfe3ff);
  }
  .kelvin::-moz-range-track {
    background: linear-gradient(90deg, #ffb46b, #fff4e5, #cfe3ff);
  }
  .kelvin::-moz-range-progress {
    background: transparent;
  }
  .chip {
    padding: 3px 10px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    font: inherit;
    font-size: 12px;
    cursor: pointer;
  }
  .swatch.active,
  .chip.active {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .more {
    margin-left: auto;
  }
  .toggle {
    padding: calc(12px * var(--space)) 14px;
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    border: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-width: 0;
    transition:
      background 0.25s,
      border-color 0.25s,
      box-shadow 0.25s;
  }
  /* compact = embedded in another row (search results): no own box, the row draws the outline */
  .toggle.compact,
  .toggle.compact.on {
    padding: 0;
    background: transparent;
    border: 0;
    box-shadow: none;
  }
  .toggle.on:not(.compact) {
    background: color-mix(in srgb, var(--accent) 11%, var(--surface-2));
    border-color: color-mix(in srgb, var(--accent) 35%, transparent);
    box-shadow: inset 0 0 24px -12px color-mix(in srgb, var(--accent) 60%, transparent);
  }
  .toggle.on:not(.compact) {
    box-shadow: inset 0 0 24px -12px color-mix(in srgb, var(--accent) 60%, transparent);
  }
  .top {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .text {
    flex: 1;
    min-width: 0;
  }
  .title {
    font-weight: 500;
    font-size: 14px;
    line-height: 1.3;
  }
  .sub {
    margin-top: 2px;
    font-size: 12px;
    color: var(--muted);
    overflow-wrap: anywhere;
  }
  .on .sub {
    color: color-mix(in srgb, var(--accent) 55%, var(--text));
  }
  .switch {
    position: relative;
    width: 46px;
    height: 28px;
    flex: none;
    border-radius: 999px;
    border: 0;
    padding: 0;
    cursor: pointer;
    background: color-mix(in srgb, var(--muted) 38%, transparent);
    transition: background 0.25s;
  }
  .switch:disabled {
    cursor: progress;
  }
  .knob {
    position: absolute;
    top: 3px;
    left: 3px;
    width: 22px;
    height: 22px;
    border-radius: 50%;
    background: #fff;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
    transition: transform 0.25s cubic-bezier(0.3, 1.4, 0.6, 1);
  }
  .on .switch {
    background: var(--accent);
  }
  .on .knob {
    transform: translateX(18px);
    /* contrast colour of the accent: stays visible on light accents (monochrome themes) */
    background: var(--accent-text);
    box-shadow: none;
  }
  .switch:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  .slider {
    display: flex;
    align-items: center;
    gap: 12px;
  }
  .slider input {
    flex: 1;
    min-width: 0;
  }
  .val {
    flex: none;
    min-width: 52px;
    text-align: center;
    font-family: var(--font-mono);
    font-size: 12px;
    padding: 3px 8px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--muted) 15%, transparent);
  }
  .val small {
    font-size: 10px;
    margin-left: 2px;
    color: var(--muted);
  }
</style>
