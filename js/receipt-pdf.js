// Bons Comptes : reçu d'un prêt au format PDF (A4), généré dans le navigateur.
// jsPDF (js/vendor, licence MIT) est chargé à la première utilisation et mis en cache
// par le service worker : le PDF se fabrique aussi hors ligne.
//
// buildReceiptPdf(doc) reçoit un reçu déjà mis en mots par l'appli (libellés, dates,
// montants) et une fonction loadFile(fileId) → data URL pour la photo et les signatures.

let jsPdfReady = null;
function loadJsPdf() {
  if (globalThis.jspdf?.jsPDF) return Promise.resolve(globalThis.jspdf.jsPDF);
  if (!jsPdfReady) {
    jsPdfReady = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = new URL("./vendor/jspdf.umd.min.js", import.meta.url).href;
      s.onload = () => (globalThis.jspdf?.jsPDF ? resolve(globalThis.jspdf.jsPDF) : reject(new Error("jsPDF absent")));
      s.onerror = () => { jsPdfReady = null; reject(new Error("jsPDF introuvable")); };
      document.head.appendChild(s);
    });
  }
  return jsPdfReady;
}

// Les polices standard du PDF ne connaissent pas les espaces fines de Intl (fr-FR)
const clean = s => String(s ?? "").replace(/[\u202F\u00A0\u2009]/g, " ").replace(/[\u200B-\u200D\uFE0F]/g, "")
  .replace(/[\u{1F000}-\u{1FFFF}]/gu, "");

function imageSize(src) {
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth || 1, h: img.naturalHeight || 1 });
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

const INK = [28, 43, 37];
const MUTED = [102, 115, 109];
const LINE = [220, 227, 222];
const LENT = [11, 122, 94];
const BORROWED = [106, 75, 224];

export async function buildReceiptPdf(r) {
  const JsPDF = await loadJsPdf();
  const pdf = new JsPDF({ unit: "mm", format: "a4" });
  const W = pdf.internal.pageSize.getWidth();
  const H = pdf.internal.pageSize.getHeight();
  const M = 18;
  const CW = W - 2 * M;
  const accent = r.borrowed ? BORROWED : LENT;
  let y = M;

  const color = c => pdf.setTextColor(c[0], c[1], c[2]);
  const font = (style, size) => { pdf.setFont("helvetica", style); pdf.setFontSize(size); };
  const lineH = size => size * 0.3528 * 1.35;
  const ensure = need => { if (y + need > H - 16) { pdf.addPage(); y = M; } };

  function para(text, { size = 10.5, style = "normal", c = INK, gap = 1.5, width = CW, x = M } = {}) {
    font(style, size); color(c);
    const lines = pdf.splitTextToSize(clean(text), width);
    for (const ln of lines) { ensure(lineH(size)); pdf.text(ln, x, y + size * 0.3528); y += lineH(size); }
    y += gap;
  }
  function rule(c = LINE) {
    pdf.setDrawColor(c[0], c[1], c[2]); pdf.setLineWidth(0.3); pdf.line(M, y, W - M, y);
  }
  function logo(x, yy, s) {
    // Deux cercles égaux : vert (prêter), violet (emprunter), la part commune en encre
    const px = 192, c = document.createElement("canvas");
    c.width = px * 1.5; c.height = px;
    const g = c.getContext("2d");
    const r0 = px / 2, a = r0, b = r0 * 2;
    const disc = (cx, fill) => { g.beginPath(); g.arc(cx, r0, r0, 0, Math.PI * 2); g.fillStyle = fill; g.fill(); };
    disc(a, "rgb(11,122,94)");
    disc(b, "rgb(106,75,224)");
    g.save(); g.beginPath(); g.arc(a, r0, r0, 0, Math.PI * 2); g.clip();
    disc(b, "rgb(28,43,37)"); g.restore();
    pdf.addImage(c.toDataURL("image/png"), "PNG", x, yy, s * 1.5, s);
  }

  async function picture(fileId, maxW, maxH, x = M) {
    const src = fileId ? await r.loadFile(fileId) : null;
    if (!src) return 0;
    const size = await imageSize(src);
    if (!size) return 0;
    const ratio = Math.min(maxW / size.w, maxH / size.h);
    const w = size.w * ratio, h = size.h * ratio;
    ensure(h + 2);
    const fmt = src.startsWith("data:image/png") ? "PNG" : "JPEG";
    try { pdf.addImage(src, fmt, x, y, w, h, undefined, "FAST"); } catch { return 0; }
    y += h;
    return h;
  }

  async function signature(sig, caption) {
    if (!sig) return;
    if (sig.text) para(`« ${sig.text} »`, { size: 10, c: MUTED, gap: 2 });
    ensure(34);
    const top = y;
    await picture(sig.fileId, 70, 26);
    if (y === top) y += 18;
    y += 1;
    pdf.setDrawColor(...LINE); pdf.setLineWidth(0.4); pdf.line(M, y, M + 80, y);
    y += 4;
    para(caption, { size: 9, c: MUTED, style: "bold", gap: 0 });
  }

  /* En-tête */
  logo(M, y, 10);
  font("bold", 14); color(INK); pdf.text("Bons Comptes", M + 18, y + 6.6);
  font("normal", 9); color(MUTED);
  pdf.text(clean(`Reçu n° ${r.ref}`), W - M, y + 3.8, { align: "right" });
  pdf.text(clean(`Édité le ${r.generatedOn}`), W - M, y + 8.2, { align: "right" });
  y += 15;
  pdf.setFillColor(...accent); pdf.rect(M, y, CW, 1.2, "F");
  y += 9;

  /* Titre */
  font("bold", 9.5); color(accent); pdf.text(clean(r.dirLabel), M, y + 3.4); y += 6;
  para(r.title, { size: 20, style: "bold", gap: 1 });
  para(r.subtitle, { size: 11, c: MUTED, gap: 4 });

  if (r.photoFileId) {
    const h = await picture(r.photoFileId, 70, 52);
    if (h) y += 6;
  }

  /* Détails */
  for (const [label, value] of r.rows) {
    font("normal", 10.5);
    const valLines = pdf.splitTextToSize(clean(value), CW * 0.58);
    const h = Math.max(1, valLines.length) * lineH(10.5) + 3.2;
    ensure(h);
    color(MUTED); pdf.text(clean(label), M, y + 3.9);
    font("bold", 10.5); color(INK);
    valLines.forEach((ln, i) => pdf.text(ln, W - M, y + 3.9 + i * lineH(10.5), { align: "right" }));
    y += h;
    rule(); y += 1.2;
  }
  y += 3;
  if (r.description) para(r.description, { size: 10.5, c: INK, gap: 4 });

  /* Solde */
  ensure(20);
  pdf.setFillColor(r.closed ? 243 : accent[0], r.closed ? 246 : accent[1], r.closed ? 243 : accent[2]);
  if (!r.closed) pdf.setGState(new pdf.GState({ opacity: 0.1 }));
  pdf.roundedRect(M, y, CW, 16, 3, 3, "F");
  if (!r.closed) pdf.setGState(new pdf.GState({ opacity: 1 }));
  font("normal", 9.5); color(r.closed ? MUTED : accent); pdf.text(clean(r.balanceLabel), M + 5, y + 6);
  font("bold", 14); color(INK); pdf.text(clean(r.balanceValue), M + 5, y + 12.4);
  if (r.balanceNote) { font("normal", 9.5); color(MUTED); pdf.text(clean(r.balanceNote), W - M - 5, y + 9.6, { align: "right" }); }
  y += 24;

  /* Départ */
  ensure(30);
  para("Départ", { size: 13, style: "bold", gap: 2 });
  await signature(r.signOut, r.signOut ? `Signé par ${r.signOut.signedBy}${r.signOut.on ? `, le ${r.signOut.on}` : ""}` : "");
  if (!r.signOut) para("Pas de signature de départ.", { c: MUTED });
  y += 6;

  /* Retours */
  ensure(30);
  rule(); y += 7;
  para(r.returns.length > 1 ? "Retours" : "Retour", { size: 13, style: "bold", gap: 2 });
  if (!r.returns.length) para(r.emptyReturns, { c: MUTED });
  for (const [i, ret] of r.returns.entries()) {
    if (i) { y += 3; ensure(40); rule(); y += 5; }
    ensure(40);
    font("bold", 12); color(INK); pdf.text(clean(ret.value), M, y + 4.2);
    font("normal", 10); color(MUTED); pdf.text(clean(ret.day), W - M, y + 4.2, { align: "right" });
    y += 7;
    if (ret.note) para(ret.note, { size: 10, gap: 1.5 });
    await signature(ret, `Signé par ${ret.signedBy}`);
  }

  /* Pied de page */
  const pages = pdf.getNumberOfPages();
  for (let p = 1; p <= pages; p++) {
    pdf.setPage(p);
    font("normal", 8); color(MUTED);
    pdf.text(clean(`Bons Comptes, reçu n° ${r.ref}`), M, H - 9);
    pdf.text(`Page ${p} sur ${pages}`, W - M, H - 9, { align: "right" });
    // Lien cliquable vers l'appli, au centre
    if (r.appUrl) {
      const label = r.appUrl.replace(/^https?:\/\//, "").replace(/\/$/, "");
      const tw = pdf.getTextWidth(label);
      color(LENT);
      pdf.text(label, W / 2 - tw / 2, H - 9);
      pdf.link(W / 2 - tw / 2, H - 12, tw, 4, { url: r.appUrl });
    }
  }

  return pdf.output("blob");
}
