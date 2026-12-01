// Photos : réduites dans le navigateur et enregistrées dans Firestore (pas de Firebase Storage,
// donc pas d'offre payante nécessaire). Image complète < 900 Ko, miniature carrée pour les listes.

const MAX_BYTES = 900 * 1024;

async function loadImage(file) {
  if ("createImageBitmap" in window) {
    try { return await createImageBitmap(file, { imageOrientation: "from-image" }); } catch { /* repli */ }
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Image illisible")); };
    img.src = url;
  });
}

function render(img, maxSide, square, quality) {
  const w = img.width, h = img.height;
  const c = document.createElement("canvas");
  const ctx = c.getContext("2d");
  if (square) {
    const s = Math.min(w, h);
    c.width = c.height = maxSide;
    ctx.drawImage(img, (w - s) / 2, (h - s) / 2, s, s, 0, 0, maxSide, maxSide);
  } else {
    const k = Math.min(1, maxSide / Math.max(w, h));
    c.width = Math.round(w * k);
    c.height = Math.round(h * k);
    ctx.drawImage(img, 0, 0, c.width, c.height);
  }
  return c.toDataURL("image/jpeg", quality);
}

export async function prepareImage(file) {
  const img = await loadImage(file);
  let side = 1400, q = 0.82, full = render(img, side, false, q);
  while (full.length * 0.75 > MAX_BYTES && side > 600) {
    side -= 200; q = Math.max(0.6, q - 0.05);
    full = render(img, side, false, q);
  }
  const thumb = render(img, 220, true, 0.72);
  return { full, thumb };
}
