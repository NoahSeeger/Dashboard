<script lang="ts">
  import { del, get } from '../../lib/api.ts';
  import { deviceName } from '../../lib/device.ts';
  import { toast } from '../../lib/store.svelte.ts';
  import Glyph from '../Glyph.svelte';

  /** base: '/me/sessions' for the own account, '/users/<id>/sessions' for the admin. reload: bump to refetch. */
  let { base, reload = 0, onchange }: { base: string; reload?: number; onchange?: (count: number) => void } = $props();

  type Device = { id: string; userAgent: string; createdAt: number; lastSeen: number; current: boolean };
  let devices = $state<Device[]>([]);
  const day = (ts: number) => new Date(ts).toLocaleDateString('de-DE');

  async function load() {
    devices = (await get<{ sessions: Device[] }>(base)).sessions;
    onchange?.(devices.length);
  }
  $effect(() => {
    void reload;
    load();
  });

  async function signOut(d: Device) {
    try {
      await del(`${base}/${d.id}`);
      toast(`${deviceName(d.userAgent)} wurde abgemeldet`, 'ok');
    } catch (err) {
      toast((err as Error).message, 'bad');
    }
    await load();
  }
</script>

{#if devices.length}
  <ul class="devices">
    {#each devices as d (d.id)}
      <li>
        <div class="info">
          <div>{deviceName(d.userAgent)} {#if d.current}<span class="chip">Dieses Gerät</span>{/if}</div>
          <div class="muted sub">gekoppelt {day(d.createdAt)} · zuletzt aktiv {day(d.lastSeen)}</div>
        </div>
        {#if !d.current}
          <button class="icon-btn" aria-label="{deviceName(d.userAgent)} abmelden" title="Abmelden" onclick={() => signOut(d)}><Glyph name="trash" size={17} /></button>
        {/if}
      </li>
    {/each}
  </ul>
{:else}
  <p class="muted">Kein Gerät gekoppelt.</p>
{/if}

<style>
  p {
    margin: 0;
  }
  .devices {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .devices li {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 8px 0;
  }
  .devices li + li {
    border-top: 1px solid var(--border);
  }
  .info {
    flex: 1;
    min-width: 0;
  }
  .sub {
    font-size: 13px;
  }
</style>
