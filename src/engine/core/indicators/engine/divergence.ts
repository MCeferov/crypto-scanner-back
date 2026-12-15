/**
 * Divergence Engine — Regular/Hidden, Bullish/Bearish; RSI, MACD histoqramı,
 * CCI və OBV üzrə.
 *
 * Yalnız TƏSDİQLƏNMİŞ pivotlar müqayisə olunur, hadisə pivotun təsdiq şamında
 * (pivot + right) yaranır — yəni divergence sonradan yox olmur/dəyişmir.
 * Divergence təkbaşına ENTRY yaratmır: mühərrik onu yalnız bal bonusu və
 * Reversal strategiyasının trigger-lərindən biri kimi istifadə edir.
 */

import { isNum } from '../library/math';
import type { Series } from './series';
import type { StructureSeries, Pivot } from './structure';
import type { EventSeries } from './types';

export type DivergenceKind = 'regularBull' | 'hiddenBull' | 'regularBear' | 'hiddenBear';

export const DIVERGENCE_LABELS: Record<DivergenceKind, string> = {
  regularBull: 'Regular Bullish',
  hiddenBull: 'Hidden Bullish',
  regularBear: 'Regular Bearish',
  hiddenBear: 'Hidden Bearish',
};

export interface DivergenceHit {
  kind: DivergenceKind;
  bar: number;          // təsdiq şamı
  oscillators: string[];
}

export interface DivergenceSeries {
  regular: EventSeries;
  hidden: EventSeries;
  hits: DivergenceHit[];
}

const MIN_GAP = 4;
const MAX_GAP = 60;

export function computeDivergences(s: Series, st: StructureSeries): DivergenceSeries {
  const n = s.n;
  const regular: EventSeries = { bull: new Array(n).fill(0), bear: new Array(n).fill(0) };
  const hidden: EventSeries = { bull: new Array(n).fill(0), bear: new Array(n).fill(0) };
  const hits: DivergenceHit[] = [];

  const oscs: { name: string; v: number[] }[] = [
    { name: 'RSI', v: s.rsi },
    { name: 'MACD', v: s.macdHist },
    { name: 'CCI', v: s.cci },
  ];
  if (s.hasVolume) oscs.push({ name: 'OBV', v: s.obv });

  const scan = (pivots: Pivot[], lowSide: boolean) => {
    for (let k = 1; k < pivots.length; k++) {
      const cur = pivots[k];
      const prev = pivots[k - 1];
      const gap = cur.index - prev.index;
      if (gap < MIN_GAP || gap > MAX_GAP) continue;

      const regularNames: string[] = [];
      const hiddenNames: string[] = [];
      for (const o of oscs) {
        const a = o.v[prev.index];
        const b = o.v[cur.index];
        if (!isNum(a) || !isNum(b)) continue;
        if (lowSide) {
          if (cur.price < prev.price && b > a) regularNames.push(o.name);   // LL qiymət, HL osilator
          if (cur.price > prev.price && b < a) hiddenNames.push(o.name);    // HL qiymət, LL osilator
        } else {
          if (cur.price > prev.price && b < a) regularNames.push(o.name);   // HH qiymət, LH osilator
          if (cur.price < prev.price && b > a) hiddenNames.push(o.name);    // LH qiymət, HH osilator
        }
      }

      const at = cur.confirmedAt;
      if (at >= n) continue;
      // Güc: təsdiqləyən osilator sayı (1 → 0.5, 2 → 0.75, 3+ → 1)
      const strength = (c: number) => (c >= 3 ? 1 : c === 2 ? 0.75 : 0.5);
      if (regularNames.length > 0) {
        const v = strength(regularNames.length);
        if (lowSide) regular.bull[at] = Math.max(regular.bull[at], v);
        else regular.bear[at] = Math.max(regular.bear[at], v);
        hits.push({ kind: lowSide ? 'regularBull' : 'regularBear', bar: at, oscillators: regularNames });
      }
      if (hiddenNames.length > 0) {
        const v = strength(hiddenNames.length) * 0.8;
        if (lowSide) hidden.bull[at] = Math.max(hidden.bull[at], v);
        else hidden.bear[at] = Math.max(hidden.bear[at], v);
        hits.push({ kind: lowSide ? 'hiddenBull' : 'hiddenBear', bar: at, oscillators: hiddenNames });
      }
    }
  };

  scan(st.pivotLows, true);
  scan(st.pivotHighs, false);
  hits.sort((a, b) => a.bar - b.bar);
  return { regular, hidden, hits };
}
