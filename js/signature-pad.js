// Cadre de signature : dessin au doigt, au stylet ou à la souris.
// L'encre est toujours bleu nuit sur fond clair (le cadre reste "papier" en mode sombre),
// l'image enregistrée est recadrée sur le tracé, en PNG transparent.

const INK = "#1B2A55";

export function createSignaturePad(canvas, { onChange } = {}) {
  const ctx = canvas.getContext("2d");
  const strokes = [];
  let current = null;
  let ratio = 1;

  function line(c, pts, scale = 1, ox = 0, oy = 0) {
    c.lineCap = "round";
    c.lineJoin = "round";
    c.strokeStyle = INK;
    c.fillStyle = INK;
    c.lineWidth = 2.6 * scale;
    const X = p => (p.x - ox) * scale;
    const Y = p => (p.y - oy) * scale;
    if (pts.length === 1) {
      c.beginPath();
      c.arc(X(pts[0]), Y(pts[0]), 1.6 * scale, 0, Math.PI * 2);
      c.fill();
      return;
    }
    c.beginPath();
    c.moveTo(X(pts[0]), Y(pts[0]));
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (X(pts[i]) + X(pts[i + 1])) / 2;
      const my = (Y(pts[i]) + Y(pts[i + 1])) / 2;
      c.quadraticCurveTo(X(pts[i]), Y(pts[i]), mx, my);
    }
    const last = pts[pts.length - 1];
    c.lineTo(X(last), Y(last));
    c.stroke();
  }

  function redraw() {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    strokes.forEach(s => line(ctx, s));
  }

  function resize() {
    const r = canvas.getBoundingClientRect();
    if (!r.width) return;
    ratio = Math.max(window.devicePixelRatio || 1, 1);
    canvas.width = Math.round(r.width * ratio);
    canvas.height = Math.round(r.height * ratio);
    redraw();
  }

  const point = e => {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  function down(e) {
    if (e.button > 0) return;
    e.preventDefault();
    canvas.setPointerCapture?.(e.pointerId);
    current = [point(e)];
    strokes.push(current);
    redraw();
  }
  function move(e) {
    if (!current) return;
    e.preventDefault();
    const evts = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
    for (const ev of evts.length ? evts : [e]) current.push(point(ev));
    redraw();
  }
  function up() {
    if (!current) return;
    current = null;
    onChange?.(!isEmpty());
  }

  canvas.addEventListener("pointerdown", down);
  canvas.addEventListener("pointermove", move);
  canvas.addEventListener("pointerup", up);
  canvas.addEventListener("pointercancel", up);
  canvas.addEventListener("pointerleave", up);

  const ro = new ResizeObserver(resize);
  ro.observe(canvas);
  resize();

  function isEmpty() {
    // Un simple point ne compte pas comme une signature
    return !strokes.some(s => s.length > 3);
  }

  function clear() {
    strokes.length = 0;
    redraw();
    onChange?.(false);
  }

  function toDataURL(maxWidth = 600) {
    if (isEmpty()) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const s of strokes) for (const p of s) {
      minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
    }
    const padPx = 8;
    minX -= padPx; minY -= padPx; maxX += padPx; maxY += padPx;
    const w = maxX - minX, h = maxY - minY;
    const scale = Math.min(2, maxWidth / w);
    const out = document.createElement("canvas");
    out.width = Math.max(1, Math.round(w * scale));
    out.height = Math.max(1, Math.round(h * scale));
    const c = out.getContext("2d");
    strokes.forEach(s => line(c, s, scale, minX, minY));
    return out.toDataURL("image/png");
  }

  function destroy() {
    ro.disconnect();
  }

  return { clear, isEmpty, toDataURL, resize, destroy };
}
