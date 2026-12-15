/**
 * AVTOMATİK YARADILIB (scripts/sync-engine.mjs) — əl ilə dəyişməyin.
 * Ortaq mühərrik nüvəsinin hər faylının SHA-256 imzası. API cavabındakı
 * engine.hash bu dəyərdir: eyni hash = frontend ilə eyni hesablama kodu.
 */
export const ENGINE_CORE = {
  hash: "6870f44821271bddce54d08ac291bcb4b292e30f03ad78ea615c4aa9f6b8721d",
  files: {
    "indicators/library/math.ts": "46765f6674c3f61f8fcb429c4c669e083647557b2812b1bbcd6c3009b9135e7e",
    "indicators/engine/types.ts": "ffc520210721bc501df2d26b73b00a7b8344f9b11dbebe00c39e826a34a02424",
    "indicators/engine/settings.ts": "011c47ecc2e51580079896f3d47e785306be3f09301b5b4993b103f5ec62a0f9",
    "indicators/engine/series.ts": "51645c8a172e85e9b99541f0ca6507f61e5bca5067762144b1fbf1e3f942796c",
    "indicators/engine/structure.ts": "1e88f3d1d1553196b08056e3b7b7b47e9eb792a18c03a5e24d40f33961eb2723",
    "indicators/engine/divergence.ts": "1435662b8c675dcac138a89684150389f25f1b15a0dcb6420c3c2b63d91c760d",
    "indicators/engine/regime.ts": "fcce09f923eaa4a7f86927d28ee55d3eb2b47f7022f0094e52a4a9f359a15e1c",
    "indicators/engine/mtf.ts": "ae03edf53b45659509abcd7d201c2a2b2ccd003e6299e3dd7433e137fba5441e",
    "indicators/engine/risk.ts": "1113033edb29c78a14ad27ff02f6f73b2b9ed374ac2bce2f99beb33263c5556d",
    "indicators/engine/events.ts": "32bd052541c2c74d31f72d291c67f3f1b911a29a30fb357249f0f1ae2989c15c",
    "indicators/engine/stats.ts": "4c113b0663b8eb65ecba07dad5e4be2989db29540dba5d96523b57b1b2295630",
    "indicators/engine/engine.ts": "94c8ff24e9b4757a37fb8d3e80d3c0f429bc5c5a2c4211cf3be7d76075c60a81",
    "indicators/engine/summary.ts": "0d5861b0ccff9e6a1564c76716959a08d6ea92e101afd65ccaa295483ed2c725",
  } as Record<string, string>,
} as const;
