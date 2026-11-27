<script lang="ts">
  import { post } from '../../lib/api.ts';
  import { deviceName } from '../../lib/device.ts';
  import { toast } from '../../lib/store.svelte.ts';
  import Glyph from '../Glyph.svelte';
  import Modal from '../Modal.svelte';

  let { user, onclose }: { user: { id: number; username: string }; onclose: () => void } = $props();

  let code = $state('');
  let expiresAt = $state(0);
  let status = $state<'pending' | 'used' | 'expired'>('pending');
  let usedBy = $state('');
  let error = $state('');
  const link = $derived(code ? `${location.origin}/#/pair/${code}` : '');
  const until = $derived(expiresAt ? new Date(expiresAt).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }) : '');

  async function create() {
    error = '';
    status = 'pending';
    try {
      ({ code, expiresAt } = await post<{ code: string; expiresAt: number }>(`/users/${user.id}/pair`));
    } catch (err) {
      error = (err as Error).message;
    }
  }

  // Create a link right away, then watch it until the device has used it or it expired.
  $effect(() => {
    create();
  });
  $effect(() => {
    if (!code || status !== 'pending') return;
    const timer = setInterval(async () => {
      const r = await post<{ status: typeof status; usedBy?: string }>('/pair-status', { code }).catch(() => null);
      if (!r) return;
      status = r.status;
      usedBy = r.usedBy ?? '';
    }, 2000);
    return () => clearInterval(timer);
  });

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      toast('Link kopiert', 'ok');
    } catch {
      toast('Kopieren ging nicht – bitte den Link markieren und kopieren', 'bad');
    }
  }
</script>

<Modal title="Gerät für {user.username} koppeln" {onclose} width={520}>
  {#if error}
    <div class="banner bad" role="alert">{error}</div>
  {:else if status === 'used'}
    <p class="done" role="status"><Glyph name="check" size={18} /> Gekoppelt: {deviceName(usedBy)}</p>
  {:else if status === 'expired'}
    <p role="status">Der Link ist abgelaufen.</p>
    <div><button class="btn primary" onclick={create}>Neuen Link erzeugen</button></div>
  {:else}
    <p class="muted">Öffne diesen Link auf dem Gerät, das angemeldet werden soll. Er funktioniert genau einmal – nicht weitergeben.</p>
    <div class="row">
      <input class="input" readonly value={link || 'Erzeuge Link…'} aria-label="Kopplungs-Link" onfocus={(e) => e.currentTarget.select()} />
      <button class="btn" onclick={copy} disabled={!link}><Glyph name="copy" size={16} /> Kopieren</button>
    </div>
    {#if until}<p class="muted small" role="status">Wartet auf das Gerät … gültig bis {until} Uhr</p>{/if}
  {/if}
</Modal>

<style>
  p {
    margin: 0 0 12px;
  }
  .small {
    margin: 10px 0 0;
    font-size: 13px;
  }
  .done {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--ok, var(--accent));
    font-weight: 500;
  }
  .row {
    display: flex;
    gap: 8px;
  }
  .input {
    flex: 1;
    min-width: 0;
    font-family: var(--font-mono);
    font-size: 13px;
  }
</style>
