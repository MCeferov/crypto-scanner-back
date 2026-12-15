import type { ICacheService } from '../cache/ICacheService.js';
import { ProviderBlacklist } from '../failover/ProviderBlacklist.js';
import type {
  AssetClass,
  MarketDataProvider,
  NormalizedAsset,
  ProviderHealth,
} from '../types.js';
import { CACHE_TTL_MS, ProviderError } from '../types.js';

export type LogFn = (msg: string, meta?: Record<string, unknown>) => void;

const BAN_MS_BY_CODE: Record<string, number> = {
  IP_BAN: 15 * 60_000,
  RATE_LIMIT: 5 * 60_000,
  TIMEOUT: 2 * 60_000,
  NETWORK: 90_000,
  INVALID_DATA: 60_000,
};

/** Köhnə (stale) ehtiyat nüsxənin ömrü — bütün provayderlər düşəndə boş cədvəl göstərməmək üçün */
const STALE_TTL_MS = 60 * 60_000;

export class FailoverService {
  /** Eyni açar üçün eyni anda gedən provayder sorğuları bir işi bölüşür */
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(
    private readonly providers: MarketDataProvider[],
    private readonly cache: ICacheService,
    private readonly blacklist: ProviderBlacklist,
    private readonly log: LogFn = () => {},
  ) {}

  getProviderHealth(): ProviderHealth[] {
    return this.providers.map(p => ({
      name: p.name,
      healthy: !this.blacklist.isBlacklisted(p.name),
      blacklisted: this.blacklist.isBlacklisted(p.name),
      blacklistedUntil: this.blacklist.getUntil(p.name),
    }));
  }

  private sorted(assetClass: AssetClass): MarketDataProvider[] {
    return [...this.providers]
      .filter(p => p.supportedClasses.includes(assetClass))
      .filter(p => !this.blacklist.isBlacklisted(p.name))
      .sort((a, b) => a.priority - b.priority);
  }

  private cacheKey(assetClass: AssetClass, suffix: string): string {
    return `market:${assetClass}:${suffix}`;
  }

  private handleFailure(provider: MarketDataProvider, err: unknown): void {
    const code = err instanceof ProviderError ? err.code : 'UNKNOWN';
    const banMs = BAN_MS_BY_CODE[code] ?? 60_000;
    this.blacklist.blacklist(provider.name, banMs);
    this.log('provider_failed', {
      provider: provider.name,
      code,
      blacklistedMs: banMs,
      message: err instanceof Error ? err.message : String(err),
    });
  }

  /** Keş xətası (məs. Redis düşüb) sorğunu yıxmamalıdır — sadəcə keşsiz davam et */
  private async cacheGet<T>(key: string): Promise<T | null> {
    try {
      return await this.cache.get<T>(key);
    } catch (err) {
      this.log('cache_error', { op: 'get', message: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  private async cacheSet<T>(key: string, value: T, ttlMs: number): Promise<void> {
    try {
      await this.cache.set(key, value, ttlMs);
    } catch (err) {
      this.log('cache_error', { op: 'set', message: err instanceof Error ? err.message : String(err) });
    }
  }

  private singleFlight<T>(key: string, work: () => Promise<T>): Promise<T> {
    const running = this.inflight.get(key) as Promise<T> | undefined;
    if (running) return running;
    const job = work().finally(() => this.inflight.delete(key));
    this.inflight.set(key, job);
    return job;
  }

  async fetchWithFailover(
    assetClass: AssetClass,
    fetcher: (p: MarketDataProvider) => Promise<NormalizedAsset[]>,
    cacheSuffix: string,
  ): Promise<NormalizedAsset[]> {
    const key = this.cacheKey(assetClass, cacheSuffix);
    const cached = await this.cacheGet<NormalizedAsset[]>(key);
    if (cached?.length) return cached;

    // Keş boşalan anda gələn bütün sorğular provayderə ayrı-ayrı getməsin
    // (thundering herd) — biri çəkir, qalanları onun nəticəsini gözləyir.
    return this.singleFlight(key, async () => {
      const chain = this.sorted(assetClass);
      for (const provider of chain) {
        try {
          const data = await fetcher(provider);
          if (data.length > 0) {
            await this.cacheSet(key, data, CACHE_TTL_MS[assetClass]);
            await this.saveStale(assetClass, cacheSuffix, data);
            this.log('provider_success', { provider: provider.name, assetClass, count: data.length });
            return data;
          }
        } catch (err) {
          this.handleFailure(provider, err);
        }
      }

      const stale = await this.cacheGet<NormalizedAsset[]>(`${key}:stale`);
      if (stale?.length) {
        this.log('stale_fallback', { assetClass });
        return stale;
      }

      return [];
    });
  }

  async saveStale(assetClass: AssetClass, suffix: string, data: NormalizedAsset[]): Promise<void> {
    if (data.length) {
      await this.cacheSet(`${this.cacheKey(assetClass, suffix)}:stale`, data, STALE_TTL_MS);
    }
  }

  async getCrypto(symbols?: string[]): Promise<NormalizedAsset[]> {
    const suffix = symbols?.join(',') ?? 'top';
    return this.fetchWithFailover('crypto', p => p.getCryptoMarkets(symbols), suffix);
  }

  async getStocks(symbols?: string[]): Promise<NormalizedAsset[]> {
    const suffix = symbols?.join(',') ?? 'default';
    return this.fetchWithFailover('stocks', p => p.getStocks(symbols), suffix);
  }

  async getForex(pairs?: string[]): Promise<NormalizedAsset[]> {
    const suffix = pairs?.join(',') ?? 'default';
    return this.fetchWithFailover('forex', p => p.getForex(pairs), suffix);
  }

  async getCommodities(symbols?: string[]): Promise<NormalizedAsset[]> {
    const suffix = symbols?.join(',') ?? 'default';
    return this.fetchWithFailover('commodities', p => p.getCommodities(symbols), suffix);
  }

  async getAsset(symbol: string, assetClass: AssetClass): Promise<NormalizedAsset | null> {
    const key = this.cacheKey(assetClass, `asset:${symbol.toUpperCase()}`);
    const cached = await this.cacheGet<NormalizedAsset | { missing: true }>(key);
    if (cached) return 'missing' in cached ? null : cached;

    return this.singleFlight(key, async () => {
      const chain = this.sorted(assetClass);
      for (const provider of chain) {
        try {
          const asset = await provider.getAsset(symbol, assetClass);
          if (asset) {
            await this.cacheSet(key, asset, CACHE_TTL_MS[assetClass]);
            this.log('provider_success', { provider: provider.name, assetClass, symbol });
            return asset;
          }
        } catch (err) {
          this.handleFailure(provider, err);
        }
      }
      // Tapılmayanı da qısa müddət yadda saxla — eyni yanlış simvol hər
      // dəfə bütün provayder zəncirini işə salmasın.
      await this.cacheSet(key, { missing: true }, 60_000);
      return null;
    });
  }
}
