<script lang="ts">
  import { get } from '../lib/api.ts';

  type Place = { name: string; region: string; latitude: number; longitude: number };
  /** current: the chosen place as text ("Stuttgart · 48.78, 9.18"); onclear removes it. */
  let { current, onpick, onclear }: { current?: string; onpick: (p: Place) => void; onclear?: () => void } = $props();

  let query = $state('');
  let places: Place[] = $state([]);
  let error = $state('');
  let busy = $state(false);

  async function search() {
    error = '';
    busy = true;
    try {
      places = (await get<{ places: Place[] }>(`/geocode?q=${encodeURIComponent(query)}`)).places;
      if (!places.length) error = 'Kein Ort gefunden';
    } catch (err) {
      error = (err as Error).message;
    } finally {
      busy = false;
    }
  }

  function pick(p: Place) {
    onpick(p);
    places = [];
    query = '';
  }
</script>

<div class="field">
  <span>Wetter-Ort</span>
  {#if current}
    <div class="current">
      <span>{current}</span>
      {#if onclear}<button class="btn small" type="button" onclick={onclear}>Entfernen</button>{/if}
    </div>
  {/if}
  <div class="row">
    <input
      class="input"
      name="place-search"
      autocomplete="off"
      placeholder={current ? 'Anderen Ort suchen…' : 'Ort suchen, z. B. Stuttgart…'}
      bind:value={query}
      onkeydown={(e) => e.key === 'Enter' && (e.preventDefault(), search())}
    />
    <button class="btn" type="button" onclick={search} disabled={busy || query.trim().length < 2}>Suchen</button>
  </div>
  {#if error}<small class="muted">{error}</small>{/if}
  {#if places.length}
    <ul class="places card">
      {#each places as p (`${p.latitude},${p.longitude}`)}
        <li><button type="button" onclick={() => pick(p)}><strong>{p.name}</strong> <span class="muted">{p.region}</span></button></li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .current {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 14px;
  }
  .row {
    display: flex;
    gap: 8px;
  }
  .row .input {
    flex: 1;
    min-width: 0;
  }
  .places {
    list-style: none;
    margin: 4px 0 0;
    padding: 4px;
  }
  .places button {
    width: 100%;
    text-align: left;
    padding: 8px 10px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    color: var(--text);
    font: inherit;
    cursor: pointer;
  }
  .places button:hover,
  .places button:focus-visible {
    background: var(--surface-2);
  }
</style>
