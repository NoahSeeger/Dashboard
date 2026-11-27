<script lang="ts">
  import { del, get, post, put } from '../../lib/api.ts';
  import Glyph from '../Glyph.svelte';
  import PairLink from './PairLink.svelte';
  import { app, saveUserSettings, toast } from '../../lib/store.svelte.ts';

  let displayName = $state(app.user?.displayName ?? '');
  let current = $state('');
  let next = $state('');
  let next2 = $state('');

  async function saveProfile(e: SubmitEvent) {
    e.preventDefault();
    try {
      await saveUserSettings({}, displayName);
      toast('Gespeichert', 'ok');
    } catch (err) {
      toast((err as Error).message, 'bad');
    }
  }

  async function changePassword(e: SubmitEvent) {
    e.preventDefault();
    if (next !== next2) return toast('Die neuen Passwörter stimmen nicht überein', 'bad');
    try {
      await put('/me/password', { current, next });
      current = next = next2 = '';
      toast('Passwort geändert – andere Geräte wurden abgemeldet', 'ok');
    } catch (err) {
      toast((err as Error).message, 'bad');
    }
  }

  type Device = { id: string; userAgent: string; createdAt: number; lastSeen: number; current: boolean };
  let devices = $state<Device[]>([]);
  let pairing = $state(false);
  const loadDevices = async () => (devices = (await get('/me/sessions')).sessions);
  loadDevices();

  /** "Firefox auf Android" – enough to recognise a device, no parser library needed. */
  function deviceName(ua: string) {
    const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
    const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
    return os ? `${browser} auf ${os}` : browser;
  }
  const day = (ts: number) => new Date(ts).toLocaleDateString('de-DE');

  async function signOut(d: Device) {
    try {
      await del(`/me/sessions/${d.id}`);
      toast(`${deviceName(d.userAgent)} wurde abgemeldet`, 'ok');
    } catch (err) {
      toast((err as Error).message, 'bad');
    }
    await loadDevices();
  }

  async function logoutOthers() {
    await post('/me/logout-others');
    toast('Alle anderen Sitzungen wurden beendet', 'ok');
    await loadDevices();
  }
</script>

<h2>Konto</h2>

<form class="card section" onsubmit={saveProfile}>
  <h3>Profil &amp; Verhalten</h3>
  <label class="field"><span>Anzeigename</span><input class="input" name="displayName" autocomplete="name" bind:value={displayName} /></label>
  <label class="field">
    <span>Websuche</span>
    <select class="input" value={app.user?.settings.searchEngine ?? ''} onchange={(e) => saveUserSettings({ searchEngine: e.currentTarget.value || undefined })}>
      <option value="">Standard ({app.settings?.search.engines.find((x) => x.id === app.settings?.search.defaultEngine)?.name})</option>
      {#each app.settings?.search.engines ?? [] as e (e.id)}
        <option value={e.id}>{e.name}</option>
      {/each}
    </select>
  </label>
  <label class="check">
    <input type="checkbox" checked={app.user?.settings.openLinksInNewTab ?? false} onchange={(e) => saveUserSettings({ openLinksInNewTab: e.currentTarget.checked })} />
    Links in neuem Tab öffnen
  </label>
  <label class="check">
    <input type="checkbox" checked={app.user?.settings.greeting !== false} onchange={(e) => saveUserSettings({ greeting: e.currentTarget.checked })} />
    Begrüßung über der Suche anzeigen
  </label>
  <div><button class="btn primary" type="submit">Profil speichern</button></div>
</form>

{#if app.passwordLogin}
  <form class="card section" onsubmit={changePassword}>
    <h3>Passwort ändern</h3>
    <div class="form-grid">
      <label class="field"><span>Aktuelles Passwort</span><input class="input" type="password" name="current-password" autocomplete="current-password" required bind:value={current} /></label>
      <label class="field"><span>Neues Passwort</span><input class="input" type="password" name="new-password" autocomplete="new-password" minlength="8" required bind:value={next} /></label>
      <label class="field"><span>Wiederholen</span><input class="input" type="password" name="new-password-repeat" autocomplete="new-password" required bind:value={next2} /></label>
    </div>
    <div><button class="btn primary" type="submit">Passwort ändern</button></div>
  </form>
{/if}

<div class="card section">
  <h3>Geräte</h3>
  <p class="muted">Jedes Gerät bleibt bis zu 400 Tage angemeldet; jede Nutzung verlängert das. Neue Geräte koppelst du {#if app.user?.isAdmin}hier oder {/if}auf dem Server mit <code>kompass pair</code>.</p>
  <ul class="devices">
    {#each devices as d (d.id)}
      <li>
        <div class="info">
          <div>{deviceName(d.userAgent)} {#if d.current}<span class="chip">Dieses Gerät</span>{/if}</div>
          <div class="muted sub">angemeldet {day(d.createdAt)} · zuletzt aktiv {day(d.lastSeen)}</div>
        </div>
        {#if !d.current}
          <button class="icon-btn" aria-label="{deviceName(d.userAgent)} abmelden" title="Abmelden" onclick={() => signOut(d)}><Glyph name="trash" size={17} /></button>
        {/if}
      </li>
    {/each}
  </ul>
  <div class="actions">
    {#if app.user?.isAdmin}<button class="btn" onclick={() => (pairing = true)}><Glyph name="link" size={16} /> Neues Gerät koppeln</button>{/if}
    {#if devices.length > 1}<button class="btn" onclick={logoutOthers}>Alle anderen Geräte abmelden</button>{/if}
  </div>
</div>
{#if pairing && app.user}<PairLink user={app.user} onclose={() => (pairing = false)} />{/if}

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
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
</style>
