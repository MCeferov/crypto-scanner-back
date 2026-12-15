import { constants, createGzip, gzip } from "node:zlib";
import type { Request, Response, NextFunction } from "express";

/**
 * Kline cavabları çox böyükdür (bir aktiv × 7 TF × 1000 şam ≈ 1 MB JSON, bütün
 * cədvəl isə onlarla MB) və əvvəllər sıxılmadan göndərilirdi. JSON-da açar
 * adları təkrarlandığı üçün gzip bunu ~8–10 dəfə kiçildir.
 *
 * Xarici paket əvəzinə node:zlib: sıxma thread-pool-da (asinxron) gedir, event
 * loop bloklanmır.
 */

const MIN_BYTES = 1024;

function acceptsGzip(req: Request): boolean {
  return /\bgzip\b/i.test(String(req.headers["accept-encoding"] ?? ""));
}

/** res.json-u gzip-li versiya ilə əvəz edir (yalnız böyük cavablar üçün) */
export function compressJson(req: Request, res: Response, next: NextFunction): void {
  if (!acceptsGzip(req)) {
    next();
    return;
  }
  const originalJson = res.json.bind(res);
  res.json = ((body: unknown) => {
    if (res.headersSent) return originalJson(body);
    const text = JSON.stringify(body);
    if (text === undefined || Buffer.byteLength(text) < MIN_BYTES) return originalJson(body);
    gzip(text, { level: 6 }, (err, buf) => {
      if (res.headersSent || res.writableEnded) return;
      if (err) {
        res.type("application/json").send(text);
        return;
      }
      res.setHeader("Content-Encoding", "gzip");
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Length", String(buf.length));
      res.vary("Accept-Encoding");
      res.end(buf);
    });
    return res;
  }) as Response["json"];
  next();
}

export interface SseWriter {
  send(payload: unknown): void;
  /**
   * Artıq JSON-a çevrilmiş mətni göndərir. Eyni böyük hadisə çox müştəriyə
   * gedəndə (Engine live) JSON.stringify bir dəfə edilsin deyə.
   */
  sendRaw(json: string): void;
  comment(text: string): void;
  end(): void;
  readonly closed: boolean;
}

/**
 * SSE axını; brauzer dəstəkləyirsə gzip ilə. Hər hadisədən sonra flush edilir
 * ki, sıxma buferi hadisəni saxlamasın (EventSource gzip-i şəffaf açır).
 */
export function openSse(req: Request, res: Response): SseWriter {
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  // nginx/Railway kimi proxy-lər axını buferləməsin
  res.setHeader("X-Accel-Buffering", "no");

  let closed = false;
  // res "close" etibarlıdır: müştəri getdikdə və ya cavab bitəndə gəlir.
  // (req "close" yeni Node-da sorğu gövdəsi oxunanda da gələ bilər.)
  res.on("close", () => { closed = true; });

  if (acceptsGzip(req)) {
    res.setHeader("Content-Encoding", "gzip");
    res.vary("Accept-Encoding");
    const gz = createGzip({ level: 6, flush: constants.Z_NO_FLUSH });
    gz.pipe(res);
    gz.on("error", () => { closed = true; });
    const write = (chunk: string) => {
      if (closed || res.writableEnded) return;
      gz.write(chunk);
      gz.flush(constants.Z_SYNC_FLUSH);
    };
    return {
      send: (payload) => write(`data: ${JSON.stringify(payload)}\n\n`),
      sendRaw: (json) => write(`data: ${json}\n\n`),
      comment: (text) => write(`: ${text}\n\n`),
      end: () => { if (!gz.writableEnded) gz.end(); },
      get closed() { return closed; },
    };
  }

  const write = (chunk: string) => {
    if (closed || res.writableEnded) return;
    res.write(chunk);
  };
  return {
    send: (payload) => write(`data: ${JSON.stringify(payload)}\n\n`),
    sendRaw: (json) => write(`data: ${json}\n\n`),
    comment: (text) => write(`: ${text}\n\n`),
    end: () => { if (!res.writableEnded) res.end(); },
    get closed() { return closed; },
  };
}
