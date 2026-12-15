import { BaseProvider } from './BaseProvider.js';
import type { NormalizedAsset } from '../types.js';
import { DEFAULT_CRYPTO_SYMBOLS } from '../types.js';
import { fetchJson, nowIso } from '../utils/http.js';
import { ProviderError } from '../types.js';

interface CoinCapAsset {
  id: string;
  symbol: string;
  name: string;
  priceUsd: string;
  changePercent24Hr: string;
  marketCapUsd: string;
  volumeUsd24Hr: string;
}

interface CoinCapResponse {
  data: CoinCapAsset[];
}

export class CoinCapProvider extends BaseProvider {
  readonly name = 'CoinCap';
  readonly priority = 3;
  readonly supportedClasses = ['crypto'] as const;
  /**
   * CoinCap v2 (api.coincap.io) bağlanıb — domen cavab vermir, provayder hər
   * dəfə timeout olub blacklist-ə düşürdü. v3 API açar tələb edir: açar
   * (COINCAP_API_KEY) verilməyibsə provayder sadəcə söndürülür.
   */
  private readonly baseUrl = process.env.COINCAP_API_BASE ?? 'https://rest.coincap.io/v3';
  private readonly apiKey = process.env.COINCAP_API_KEY ?? '';

  override async getCryptoMarkets(symbols = DEFAULT_CRYPTO_SYMBOLS): Promise<NormalizedAsset[]> {
    if (!this.apiKey) return [];
    try {
      const want = new Set(symbols.map(s => s.toUpperCase()));
      const data = await fetchJson<CoinCapResponse>(`${this.baseUrl}/assets?limit=200`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
      });
      return data.data
        .filter(a => want.has(a.symbol.toUpperCase()))
        .map(a => ({
          symbol: a.symbol.toUpperCase(),
          name: a.name,
          price: parseFloat(a.priceUsd),
          change24h: parseFloat(a.changePercent24Hr),
          marketCap: parseFloat(a.marketCapUsd) || null,
          volume24h: parseFloat(a.volumeUsd24Hr) || null,
          source: this.name,
          assetClass: 'crypto' as const,
          lastUpdated: nowIso(),
        }));
    } catch (err) {
      throw new ProviderError(
        err instanceof Error ? err.message : 'CoinCap failed',
        'NETWORK',
        this.name,
      );
    }
  }
}
