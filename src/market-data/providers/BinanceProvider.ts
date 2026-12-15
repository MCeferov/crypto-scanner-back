import { BaseProvider } from './BaseProvider.js';
import type { NormalizedAsset } from '../types.js';
import { nowIso } from '../utils/http.js';
import { ProviderError } from '../types.js';
import { BinanceHttpError, BinanceUnavailableError, binanceJson } from '../../lib/binanceGate.js';

interface BinanceTicker {
  symbol: string;
  lastPrice: string;
  priceChangePercent: string;
  quoteVolume: string;
}

export class BinanceProvider extends BaseProvider {
  readonly name = 'Binance';
  readonly priority = 1;
  readonly supportedClasses = ['crypto'] as const;
  private readonly baseUrl: string;

  /**
   * /ticker/24hr (simvolsuz) weight 80-dir — Binance-in ən bahalı sorğularından.
   * Əvvəllər hər fərqli ?symbols= siyahısı ayrıca keş açarı olduğu üçün hər biri
   * yenidən tam ticker siyahısını çəkirdi. İndi tam siyahı 15 s yaddaşda qalır
   * və bütün variantlar ondan süzülür.
   */
  private allTickers: { at: number; data: BinanceTicker[] } | null = null;
  private allTickersJob: Promise<BinanceTicker[]> | null = null;
  private static readonly TICKERS_TTL_MS = 15_000;

  constructor(baseUrl = 'https://api.binance.com/api/v3') {
    super();
    this.baseUrl = baseUrl;
  }

  private async getAllTickers(): Promise<BinanceTicker[]> {
    if (this.allTickers && Date.now() - this.allTickers.at < BinanceProvider.TICKERS_TTL_MS) {
      return this.allTickers.data;
    }
    if (!this.allTickersJob) {
      this.allTickersJob = binanceJson<BinanceTicker[]>(`${this.baseUrl}/ticker/24hr`, 80)
        .then((data) => {
          this.allTickers = { at: Date.now(), data };
          return data;
        })
        .finally(() => { this.allTickersJob = null; });
    }
    return this.allTickersJob;
  }

  override async getCryptoMarkets(symbols?: string[]): Promise<NormalizedAsset[]> {
    try {
      const tickers = await this.getAllTickers();
      const filtered = tickers.filter(t => t.symbol.endsWith('USDT'));

      const list = symbols?.length
        ? filtered.filter(t => symbols.some(s => t.symbol === `${s.toUpperCase()}USDT`))
        : filtered.sort((a, b) => parseFloat(b.quoteVolume) - parseFloat(a.quoteVolume)).slice(0, 100);

      return list.map(t => ({
          symbol: t.symbol.replace(/USDT$/, ''),
          name: t.symbol.replace(/USDT$/, ''),
          price: parseFloat(t.lastPrice),
          change24h: parseFloat(t.priceChangePercent),
          marketCap: null,
          volume24h: parseFloat(t.quoteVolume),
          source: this.name,
          assetClass: 'crypto' as const,
          lastUpdated: nowIso(),
        }));
    } catch (err) {
      const code = err instanceof BinanceUnavailableError
        ? (err.message.includes('418') ? 'IP_BAN' : 'RATE_LIMIT')
        : err instanceof BinanceHttpError && err.status >= 400 && err.status < 500 ? 'INVALID_DATA' : 'NETWORK';
      throw new ProviderError(err instanceof Error ? err.message : 'Binance failed', code, this.name);
    }
  }
}
