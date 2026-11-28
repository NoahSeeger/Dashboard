<script lang="ts">
  import { uid } from '../lib/id.ts';
  import { reportError } from '../lib/report.ts';
  import { post } from '../lib/api.ts';
  import { app, integration, navigate, refreshServices, toast } from '../lib/store.svelte.ts';
  import type { ServicePublic } from '../lib/types.ts';
  import type { WidgetInstance } from '../lib/types.ts';
  import FieldInput from './FieldInput.svelte';
  import PlaceSearch from './PlaceSearch.svelte';
  import Icon from './Icon.svelte';
  import Modal from './Modal.svelte';

  let { initial, onsave, onclose }: { initial?: WidgetInstance; onsave: (w: WidgetInstance) => void; onclose: () => void } = $props();

  // Source = configured service or builtin integration.
  type Source = { key: string; service: string; builtin: boolean; name: string; icon: string; type: string };
  const sources = $derived<Source[]>([
    ...app.services.map((s) => ({ key: s.id, service: s.id, builtin: false, name: s.name, icon: s.icon, type: s.type })),
    ...app.integrations.filter((i) => i.builtin).map((i) => ({ key: `builtin:${i.id}`, service: i.id, builtin: true, name: i.name, icon: i.icon, type: i.id })),
  ]);

  let sourceKey = $state(initial ? (initial.builtin ? `builtin:${initial.service}` : initial.service) : '');
  let widgetId = $state(initial?.widget ?? '');
  let title = $state(initial?.title ?? '');
  let width = $state(initial?.w ?? 3);
  let options: Record<string, any> = $state({ ...(initial?.options ?? {}) });
  let filter = $state('');

  const source = $derived(sources.find((s) => s.key === sourceKey));
  const def = $derived(source ? integration(source.type) : undefined);
  const winfo = $derived(def?.widgets.find((w) => w.id === widgetId));
  /** Widgets with coordinates (weather) get a place search instead of raw number fields. */
  const located = $derived(Boolean(winfo?.options.some((f) => f.key === 'latitude') && winfo?.options.some((f) => f.key === 'longitude')));
  const filtered = $derived(sources.filter((s) => !filter || `${s.name} ${s.type}`.toLowerCase().includes(filter.toLowerCase())));

  // "Link": just an address. Admins can have it watched (that needs a service, which the server
  // checks continuously); everyone else gets a bookmark – the server only checks what an admin set up.
  let linkMode = $state(false);
  let link = $state({ name: '', url: '', watch: true });
  const linkUrl = $derived(/^https?:\/\//i.test(link.url.trim()) ? link.url.trim() : link.url.trim() && `https://${link.url.trim().replace(/^[a-z][\w+.-]*:\/*/i, '')}`);
  const linkName = $derived(link.name.trim() || (linkUrl ? new URL(linkUrl).hostname : ''));

  async function saveLink() {
    if (app.user?.isAdmin && link.watch) {
      const { service } = await post<{ service: ServicePublic }>('/services', { type: 'website', name: linkName, url: linkUrl, config: {} });
      await refreshServices();
      onsave({ id: uid(), service: service.id, widget: 'status', w: 3 });
    } else {
      onsave({ id: uid(), service: 'bookmarks', builtin: true, widget: 'links', title: linkName, options: { links: `${linkName} = ${linkUrl}` }, w: 3 });
    }
  }

  function pickSource(key: string) {
    sourceKey = key;
    const d = integration(sources.find((s) => s.key === key)!.type);
    widgetId = d?.widgets.length === 1 ? d.widgets[0].id : '';
    options = {};
  }

  function pickWidget(id: string) {
    widgetId = id;
    options = {};
    width = (def?.widgets.find((w) => w.id === id)?.size ?? 1) * 3;
  }

  async function save() {
    if (linkMode) {
      try {
        await saveLink();
      } catch (e) {
        toast(`Link konnte nicht angelegt werden: ${(e as Error).message}`, 'bad');
      }
      return;
    }
    if (!source || !winfo) return;
    try {
      submit(source, winfo.id);
    } catch (e) {
      toast(`Widget konnte nicht gespeichert werden: ${(e as Error).message}`, 'bad');
      reportError('Widget speichern', e);
    }
  }

  function submit(source: Source, widget: string) {
    onsave({
      id: initial?.id ?? uid(),
      service: source.service,
      builtin: source.builtin || undefined,
      widget,
      title: title.trim() || undefined,
      options: Object.fromEntries(Object.entries(options).filter(([, v]) => v !== '' && v != null)),
      w: width,
    });
  }
</script>

<Modal title={initial ? 'Widget bearbeiten' : 'Widget hinzufügen'} {onclose} width={640}>
  {#if linkMode}
    <button class="back btn ghost small" onclick={() => (linkMode = false)}>
      <Icon name="mdi-link-variant" label="Link" size={22} /> Link <span class="muted">· ändern</span>
    </button>
    <div class="form">
      <label class="field">
        <span>Adresse</span>
        <input class="input" type="url" inputmode="url" placeholder="http://192.168.178.1 oder example.org" bind:value={link.url} autocomplete="off" spellcheck="false" />
      </label>
      <label class="field">
        <span>Name (optional)</span>
        <input class="input" placeholder={linkName || 'z. B. Router'} bind:value={link.name} />
      </label>
      {#if app.user?.isAdmin}
        <label class="check">
          <input type="checkbox" bind:checked={link.watch} />
          <span>Erreichbarkeit überwachen</span>
        </label>
        <small class="muted">{link.watch ? 'Wird als Dienst angelegt: ständig geprüft, mit Antwortzeit und Hinweis auf dem Dashboard, wenn sie ausfällt.' : 'Wird nur als Lesezeichen gespeichert.'}</small>
      {:else}
        <small class="muted">Wird als Lesezeichen gespeichert.</small>
      {/if}
    </div>
  {:else if !source}
    <input class="input" placeholder="Dienst suchen…" bind:value={filter} />
    {#if !app.services.length}
      <div class="banner">
        Noch keine Dienste eingerichtet.
        {#if app.user?.isAdmin}<a href="#/settings/services" onclick={onclose}>Jetzt Dienst hinzufügen</a>{:else}Bitte einen Administrator, Dienste anzulegen.{/if}
      </div>
    {/if}
    <div class="grid">
      {#if !filter}
        <button class="pick card" onclick={() => (linkMode = true)}>
          <Icon name="mdi-link-variant" label="Link" size={32} />
          <span class="pick-text"><strong>Link</strong><small class="muted">Beliebige Adresse</small></span>
        </button>
      {/if}
      {#each filtered as s (s.key)}
        <button class="pick card" onclick={() => pickSource(s.key)}>
          <Icon name={s.icon} label={s.name} size={32} />
          <span class="pick-text">
            <strong>{s.name}</strong>
            <small class="muted">{s.builtin ? 'Eingebaut' : integration(s.type)?.name}</small>
          </span>
        </button>
      {/each}
    </div>
  {:else}
    <button class="back btn ghost small" onclick={() => (sourceKey = '')} disabled={!!initial}>
      <Icon name={source.icon} label={source.name} size={22} />
      {source.name}
      {#if !initial}<span class="muted">· ändern</span>{/if}
    </button>

    {#if !def}
      <div class="banner bad">Integration „{source.type}“ ist nicht installiert.</div>
    {:else}
      <div class="widgets">
        {#each def.widgets.filter((w) => !w.admin || app.user?.isAdmin) as w (w.id)}
          <button class="wpick" class:active={widgetId === w.id} onclick={() => pickWidget(w.id)}>
            <strong>{w.name}</strong>
            {#if w.description}<small class="muted">{w.description}</small>{/if}
          </button>
        {/each}
      </div>
    {/if}

    {#if winfo}
      <div class="form">
        <label class="field">
          <span>Titel (optional)</span>
          <input class="input" placeholder={source.builtin ? winfo.name : source.name} bind:value={title} />
        </label>
        <label class="field">
          <span>Breite</span>
          <select class="input" bind:value={width}>
            <option value={3}>¼ (schmal)</option>
            <option value={4}>⅓</option>
            <option value={6}>½</option>
            <option value={8}>⅔</option>
            <option value={12}>Volle Breite</option>
            {#if ![3, 4, 6, 8, 12].includes(width)}<option value={width}>{width} von 12 Spalten</option>{/if}
          </select>
        </label>
        {#if located}
          <!-- coordinates are picked by place name (and shown there); the display name stays editable -->
          <PlaceSearch
            current={options.latitude != null && options.latitude !== '' ? { latitude: Number(options.latitude), longitude: Number(options.longitude) } : undefined}
            onpick={(p) => Object.assign(options, { name: p.name, latitude: p.latitude, longitude: p.longitude })}
          />
        {/if}
        {#each winfo.options.filter((f) => !located || !['latitude', 'longitude'].includes(f.key)) as f (f.key)}
          <FieldInput field={f} bind:value={options[f.key]} serviceId={source.builtin ? undefined : source.service} />
        {/each}
      </div>
    {/if}
  {/if}

  {#snippet footer()}
    {#if app.user?.isAdmin && !source && !linkMode}
      <button class="btn ghost" onclick={() => { onclose(); navigate('/settings/services'); }}>Dienste verwalten</button>
    {/if}
    <button class="btn" onclick={onclose}>Abbrechen</button>
    <button class="btn primary" disabled={linkMode ? !linkUrl : !winfo} onclick={save}>{initial ? 'Speichern' : 'Hinzufügen'}</button>
  {/snippet}
</Modal>

<style>
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
    gap: 8px;
  }
  .pick {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px;
    cursor: pointer;
    text-align: left;
    background: var(--surface-2);
    min-height: 56px;
  }
  .pick:hover {
    border-color: var(--accent);
  }
  .pick-text {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }
  .pick-text strong {
    font-size: 14px;
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .back {
    align-self: flex-start;
  }
  .widgets {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    gap: 8px;
  }
  .wpick {
    display: flex;
    flex-direction: column;
    gap: 2px;
    text-align: left;
    padding: 12px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    background: var(--surface-2);
    cursor: pointer;
  }
  .wpick strong {
    font-weight: 500;
  }
  .wpick.active {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-soft);
  }
  .form {
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
</style>
