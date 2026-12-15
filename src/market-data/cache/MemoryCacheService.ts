import type { ICacheService } from './ICacheService.js';

interface Entry {
  value: unknown;
  expiresAt: number;
}

/**
 * Açarların bir hissəsi sorğudan gəlir (?symbols=...), ona görə yaddaş
 * məhdudlaşdırılır: vaxtı keçənlər periodik silinir, limit aşılanda ən köhnə
 * yazılanlar atılır. Əvvəllər vaxtı keçmiş açar yalnız yenidən oxunanda
 * silinirdi — heç oxunmayan açarlar əbədi qalırdı.
 */
const MAX_ENTRIES = 2_000;

export class MemoryCacheService implements ICacheService {
  private store = new Map<string, Entry>();
  private readonly sweeper: ReturnType<typeof setInterval>;

  constructor() {
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref?.();
  }

  private sweep(): void {
    const now = Date.now();
    for (const [key, entry] of this.store) {
      if (now > entry.expiresAt) this.store.delete(key);
    }
  }

  async get<T>(key: string): Promise<T | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry.value as T;
  }

  async set<T>(key: string, value: T, ttlMs: number): Promise<void> {
    this.store.delete(key);
    this.store.set(key, { value, expiresAt: Date.now() + ttlMs });
    if (this.store.size > MAX_ENTRIES) {
      this.sweep();
      while (this.store.size > MAX_ENTRIES) {
        const oldest = this.store.keys().next().value;
        if (oldest === undefined) break;
        this.store.delete(oldest);
      }
    }
  }

  async del(key: string): Promise<void> {
    this.store.delete(key);
  }
}
