import type { RenderedEmail } from "../../mail/templates.js";

/**
 * Siqnal bildirişi məktubu. Daxil olan bütün dəyərlər bizimdir (simvol
 * regex-lə yoxlanıb, qalanı rəqəm/enum), amma HTML-də yenə də escape olunur.
 */
export interface SignalEmailData {
  symbol: string;
  tf: string;
  kind: string;
  side: string;
  score: number;
  grade: string | null;
  barTime: Date;
  entry: number | null;
  stopLoss: number | null;
  tp1: number | null;
  tp2: number | null;
  tp3: number | null;
  rr: number | null;
  strategy: string;
  regime: string;
  preset: string;
  appUrl: string | null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function fmt(v: number | null): string {
  if (v == null || !Number.isFinite(v)) return "—";
  const abs = Math.abs(v);
  const digits = abs >= 1000 ? 2 : abs >= 1 ? 4 : 8;
  return v.toFixed(digits).replace(/\.?0+$/, "");
}

export function renderSignalEmail(d: SignalEmailData): RenderedEmail {
  const title = `${d.kind.replace("_", " ")} — ${d.symbol} ${d.tf}`;
  const time = d.barTime.toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const rows: [string, string][] = [
    ["Skor", `${Math.round(d.score)}${d.grade ? ` (${d.grade})` : ""}`],
    ["Şam", time],
    ["Entry", fmt(d.entry)],
    ["Stop-loss", fmt(d.stopLoss)],
    ["TP1 / TP2 / TP3", `${fmt(d.tp1)} / ${fmt(d.tp2)} / ${fmt(d.tp3)}`],
    ["Effektiv R:R", d.rr == null ? "—" : d.rr.toFixed(2)],
    ["Strategiya / rejim", `${d.strategy} / ${d.regime}`],
    ["Profil", d.preset],
  ];
  const disclaimer =
    "Skor ehtimal deyil. Bu bildiriş avtomatik texniki analizdir, maliyyə məsləhəti deyil. " +
    "Bildirişləri hesab parametrlərindən söndürə bilərsiniz.";
  const text = [`CryptoAnalyze Engine: ${title}`, "", ...rows.map(([k, v]) => `${k}: ${v}`), "", disclaimer, d.appUrl ?? ""].join("\n");
  const color = d.side === "long" ? "#16a34a" : "#dc2626";
  const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#111">
<h2 style="color:${color};margin:0 0 12px">${esc(title)}</h2>
<table cellpadding="6" style="border-collapse:collapse;font-size:14px">
${rows.map(([k, v]) => `<tr><td style="color:#555">${esc(k)}</td><td><b>${esc(v)}</b></td></tr>`).join("\n")}
</table>
<p style="color:#777;font-size:12px;margin-top:16px">${esc(disclaimer)}</p>
${d.appUrl ? `<p><a href="${esc(d.appUrl)}">CryptoAnalyze</a></p>` : ""}
</body></html>`;
  return { subject: `CryptoAnalyze — ${title} (skor ${Math.round(d.score)})`, text, html };
}
