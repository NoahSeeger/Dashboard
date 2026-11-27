/**
 * Tiny TTL cache with in-flight de-duplication: if ten browsers ask for the same
 * widget at once, the upstream service is only called once.
 */
export class TtlCache {
  private store = new Map<string, { value: unknown; expires: number }>();
  private inflight = new Map<string, Promise<unknown>>();
  /** Bumped by delete(): a load that started before it must not store its (now stale) result. */
  private generation = 0;

  async get<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const hit = this.store.get(key);
    if (hit && hit.expires > Date.now()) return hit.value as T;
    const pending = this.inflight.get(key);
    if (pending) return pending as Promise<T>;
    const generation = this.generation;
    const p = load()
      .then((value) => {
        if (generation === this.generation) this.store.set(key, { value, expires: Date.now() + ttlMs });
        return value;
      })
      .finally(() => this.inflight.get(key) === p && this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  delete(prefix: string) {
    this.generation++;
    for (const k of this.store.keys()) if (k.startsWith(prefix)) this.store.delete(k);
    for (const k of this.inflight.keys()) if (k.startsWith(prefix)) this.inflight.delete(k);
  }

  clear() {
    this.store.clear();
  }
}
