import type { AssetClass, MarketDataProvider, NormalizedAsset } from '../types.js';

export abstract class BaseProvider implements MarketDataProvider {
  abstract readonly name: string;
  abstract readonly priority: number;
  abstract readonly supportedClasses: readonly AssetClass[];

  async getCryptoMarkets(symbols?: string[]): Promise<NormalizedAsset[]> {
    return [];
  }

  async getStocks(symbols?: string[]): Promise<NormalizedAsset[]> {
    return [];
  }

  async getForex(pairs?: string[]): Promise<NormalizedAsset[]> {
    return [];
  }

  async getCommodities(symbols?: string[]): Promise<NormalizedAsset[]> {
    return [];
  }

  /**
   * Yalnız istənən simvolu soruşur. Əvvəl provayderin TAM default siyahısı
   * çəkilib içində axtarılırdı: siyahıda olmayan simvol 404 alırdı, hər yeni
   * simvol isə Yahoo-ya ~24, AlphaVantage-ə 5 sorğu (gündəlik kvota) yandırırdı.
   */
  async getAsset(symbol: string, assetClass: AssetClass): Promise<NormalizedAsset | null> {
    const upper = symbol.toUpperCase();
    const list = await this.fetchByClass(assetClass, [upper]);
    return list.find(a => a.symbol.toUpperCase() === upper.replace(/USDT$/, '') || a.symbol.toUpperCase() === upper) ?? null;
  }

  async healthCheck(): Promise<boolean> {
    try {
      const data = await this.getCryptoMarkets(['BTC']);
      return data.length > 0;
    } catch {
      return false;
    }
  }

  protected async fetchByClass(assetClass: AssetClass, symbols?: string[]): Promise<NormalizedAsset[]> {
    switch (assetClass) {
      case 'crypto': return this.getCryptoMarkets(symbols?.map(x => x.replace(/USDT$/, '')));
      case 'stocks': return this.getStocks(symbols);
      case 'forex': return this.getForex(symbols);
      case 'commodities': return this.getCommodities(symbols);
    }
  }

  protected supports(assetClass: AssetClass): boolean {
    return this.supportedClasses.includes(assetClass);
  }
}
