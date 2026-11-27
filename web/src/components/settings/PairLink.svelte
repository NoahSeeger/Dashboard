<script lang="ts">
  import { post } from '../../lib/api.ts';
  import { toast } from '../../lib/store.svelte.ts';
  import Glyph from '../Glyph.svelte';
  import Modal from '../Modal.svelte';

  let { user, onclose }: { user: { id: number; username: string }; onclose: () => void } = $props();

  let link = $state('');
  let error = $state('');
  $effect(() => {
    post<{ code: string }>(`/users/${user.id}/pair`)
      .then(({ code }) => (link = `${location.origin}/#/pair/${code}`))
      .catch((err) => (error = (err as Error).message));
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
  <p class="muted">Öffne diesen Link auf dem Gerät, das angemeldet werden soll. Er gilt 10 Minuten und funktioniert genau einmal – nicht weitergeben.</p>
  {#if error}
    <div class="banner bad" role="alert">{error}</div>
  {:else}
    <div class="row">
      <input class="input" readonly value={link || 'Erzeuge Link…'} aria-label="Kopplungs-Link" onfocus={(e) => e.currentTarget.select()} />
      <button class="btn" onclick={copy} disabled={!link}><Glyph name="copy" size={16} /> Kopieren</button>
    </div>
  {/if}
</Modal>

<style>
  p {
    margin: 0 0 12px;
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
