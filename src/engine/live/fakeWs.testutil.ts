import type { WsLike } from "./klineStream.js";

/** Binance WS-i təqlid edən socket: testdən idarə olunur */
export class FakeWs implements WsLike {
  static all: FakeWs[] = [];
  readyState = 0;
  sent: { at: number; msg: { method: string; params: string[]; id: number } }[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(readonly url: string) {
    FakeWs.all.push(this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  send(data: string) {
    this.sent.push({ at: Date.now(), msg: JSON.parse(data) });
  }
  close(code?: number, reason?: string) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closedWith = { code, reason };
    this.onclose?.({ code, reason });
  }
  /** Şəbəkə kəsilməsi: server tərəfi bağladı */
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code, reason: "" });
  }
  kline(stream: string, t: number, closed: boolean, close = 100) {
    const [sym, rest] = stream.split("@kline_");
    const tfMs = { "1m": 60_000, "5m": 300_000, "15m": 900_000 }[rest] ?? 60_000;
    this.onmessage?.({
      data: JSON.stringify({
        stream,
        data: { e: "kline", s: sym.toUpperCase(), k: { t, T: t + tfMs - 1, i: rest, o: "99", h: "101", l: "98", c: String(close), v: "12.5", V: "6", x: closed } },
      }),
    });
  }
}
