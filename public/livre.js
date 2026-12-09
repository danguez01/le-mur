/* Le Mur — livre d'or à imprimer (A4).
   Tout se passe dans le navigateur de l'admin : aucune charge ni route de plus côté serveur.
   Couverture, planches de 6 (photos en Polaroïd et petits mots, dans l'ordre de la soirée), page de clôture.
   Le résultat est une page HTML autonome (photos et police incluses) : Imprimer → « Enregistrer au format PDF ». */

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const toDataUrl = (blob) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(blob); });

/* Photo réduite à 1400 px de côté (≈ 300 dpi sur une case de 9 cm) : le fichier reste léger. */
const photo = async (url, headers) => {
  const r = await fetch(url, { headers }); if (!r.ok) throw new Error('HTTP ' + r.status);
  const img = await createImageBitmap(await r.blob(), { imageOrientation: 'from-image' });
  const k = Math.min(1, 1400 / Math.max(img.width, img.height));
  const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(img, 0, 0, c.width, c.height); img.close && img.close();
  return c.toDataURL('image/jpeg', 0.88);
};

const PAPERS = ['#ffe8a3', '#ffd3c4', '#cdeee8', '#e3dcf7', '#d9ecc9']; // couleurs des petits mots
const hhmm = (t) => new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
const dayOf = (t) => new Date(t).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });

const CSS = `
@page{size:A4;margin:0}
*{box-sizing:border-box}
html,body{margin:0;background:#e9e4dc;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:#2b2b2b;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.bar{position:sticky;top:0;z-index:5;display:flex;gap:12px;align-items:center;justify-content:center;padding:12px;background:#17121f;color:#fff;font-size:15px}
.bar button{font:inherit;font-weight:600;border:0;border-radius:999px;padding:10px 20px;background:#ffd166;color:#17121f;cursor:pointer}
.page{width:210mm;height:297mm;margin:10mm auto;background:#fdfcf9;box-shadow:0 4px 24px rgba(0,0,0,.18);position:relative;overflow:hidden;page-break-after:always;break-after:page}
.hand{font-family:"Caveat Livre","Caveat Mur","Bradley Hand","Segoe Print","Marker Felt",cursive}
.cover{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:30mm}
.cover img{max-width:70mm;max-height:45mm;object-fit:contain;margin-bottom:14mm}
.cover h1{margin:0;font-size:30pt;line-height:1.1}
.cover .date{margin-top:6mm;font-size:13pt;color:#6e6479}
.cover .count{margin-top:14mm;font-size:11pt;color:#6e6479;letter-spacing:.04em}
.sheet{padding:14mm 12mm 16mm;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));grid-template-rows:repeat(3,minmax(0,1fr));gap:7mm;height:100%}
.cell{display:flex;align-items:center;justify-content:center;min-height:0}
.pola{background:#fff;box-shadow:0 1.2mm 3mm rgba(0,0,0,.18);padding:3.5mm 3.5mm 0;width:100%;height:100%;display:flex;flex-direction:column}
.pola .ph{flex:1;min-height:0;background:#eee center/cover no-repeat}
.pola .who{text-align:center;font-size:17pt;line-height:1;padding:2.2mm 2mm 0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pola .cap{text-align:center;font-size:13pt;line-height:1.05;color:#444;padding:0 3mm;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
.pola .t{font-size:7pt;color:#8a857b;text-align:right;padding:1mm 0 2mm}
.note{width:100%;height:100%;padding:8mm 7mm 5mm;display:flex;flex-direction:column;box-shadow:0 1.2mm 3mm rgba(0,0,0,.14)}
.note .txt{flex:1;display:flex;align-items:center;justify-content:center;text-align:center;font-size:19pt;line-height:1.15;overflow:hidden;word-break:break-word}
.note .who{text-align:right;font-size:15pt}
.note .t{font-size:7pt;color:#6e6479;text-align:right}
.foot{position:absolute;left:12mm;right:12mm;bottom:6mm;display:flex;justify-content:space-between;font-size:7.5pt;color:#8a857b}
.end{display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;padding:30mm}
.end .merci{font-size:46pt}
.end img{max-width:45mm;max-height:30mm;object-fit:contain;margin-top:10mm}
.end .sig{margin-top:12mm;font-size:9pt;color:#8a857b}
.miss{font-size:9pt;color:#8a857b;margin-top:8mm}
@media print{html,body{background:none}.bar{display:none}.page{margin:0;box-shadow:none}}
`;

/* Au plus 60 photos par livre : au-delà, le navigateur (surtout sur iPhone) risque de manquer de mémoire.
   Les petits mots sont tous gardés (ils ne pèsent presque rien). */
export const MAX_PHOTOS = 60;

/* posts : liste de l'API (/api/posts). Renvoie { html, photos, notes, failed, skipped }. */
export const buildLivre = async (posts, { headers = {}, eventName = '', logo = null, onProgress = () => {} } = {}) => {
  const sorted = posts.slice().sort((a, b) => a.createdAt - b.createdAt);
  // Plus de 60 photos : on en garde 60 réparties sur toute la soirée (du début à la fin), pas seulement les 60 premières.
  const withImg = sorted.filter((p) => p.image);
  const skipped = Math.max(0, withImg.length - MAX_PHOTOS);
  const keep = skipped ? new Set(Array.from({ length: MAX_PHOTOS }, (_, j) => withImg[Math.round(j * (withImg.length - 1) / (MAX_PHOTOS - 1))])) : null;
  const list = keep ? sorted.filter((p) => !p.image || keep.has(p)) : sorted;
  let font = '';
  try { const r = await fetch('fonts/caveat-latin.woff2'); if (r.ok) font = await toDataUrl(await r.blob()); } catch (_) {} // repli : polices système
  let logoData = '';
  if (logo) { try { const r = await fetch(logo, { headers }); if (r.ok) logoData = await toDataUrl(await r.blob()); } catch (_) {} }

  const cells = []; let photos = 0, notes = 0, failed = 0, i = 0;
  for (const p of list) {
    onProgress(++i, list.length);
    const foot = '<div class="t">' + esc(hhmm(p.createdAt)) + '</div>';
    if (p.image) {
      let src = '';
      try { src = await photo(p.image, headers); } catch (_) { failed++; continue; }
      photos++;
      cells.push('<div class="cell"><div class="pola"><div class="ph" style="background-image:url(\'' + src + '\')"></div>'
        + '<div class="who hand">' + esc(p.name) + '</div>'
        + (p.text ? '<div class="cap hand">' + esc(p.text) + '</div>' : '') + foot + '</div></div>');
    } else if (p.text) {
      notes++;
      const size = p.text.length > 160 ? 14 : p.text.length > 80 ? 16 : 19;
      cells.push('<div class="cell"><div class="note" style="background:' + PAPERS[notes % PAPERS.length] + ';transform:rotate(' + ((notes % 3) - 1) * 1.2 + 'deg)">'
        + '<div class="txt hand" style="font-size:' + size + 'pt">' + esc(p.text) + '</div>'
        + '<div class="who hand">' + esc(p.name) + '</div>' + foot + '</div></div>');
    }
  }

  const name = eventName || 'Notre soirée';
  const first = list.length ? list[0].createdAt : Date.now();
  const people = new Set(list.map((p) => String(p.name || '').trim().toLowerCase())).size;
  const pages = [];
  pages.push('<section class="page cover">' + (logoData ? '<img src="' + logoData + '" alt="">' : '')
    + '<h1 class="hand">' + esc(name) + '</h1><div class="date">' + esc(dayOf(first)) + '</div>'
    + '<div class="count">' + photos + ' photo' + (photos > 1 ? 's' : '') + ' · ' + notes + ' mot' + (notes > 1 ? 's' : '') + ' · ' + people + ' invité' + (people > 1 ? 's' : '') + '</div></section>');
  const total = Math.ceil(cells.length / 6);
  for (let k = 0; k < total; k++) {
    pages.push('<section class="page"><div class="sheet">' + cells.slice(k * 6, k * 6 + 6).join('') + '</div>'
      + '<div class="foot"><span>' + esc(name) + '</span><span>' + (k + 1) + ' / ' + total + '</span></div></section>');
  }
  pages.push('<section class="page end"><div class="merci hand">Merci à tous&nbsp;!</div>'
    + (logoData ? '<img src="' + logoData + '" alt="">' : '')
    + (skipped ? '<div class="miss">' + MAX_PHOTOS + ' photos choisies sur ' + withImg.length + ', réparties sur toute la soirée.</div>' : '')
    + (failed ? '<div class="miss">' + failed + ' photo(s) n\'ont pas pu être récupérées.</div>' : '')
    + '<div class="sig">Réalisé par wallovo.art</div></section>');

  const html = '<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>Livre d\'or — ' + esc(name) + '</title><style>'
    + (font ? '@font-face{font-family:"Caveat Livre";src:url(' + font + ') format("woff2");font-weight:400 700}' : '')
    + CSS + '</style></head><body>'
    + '<div class="bar"><span>A4 · ' + (pages.length) + ' pages · cocher « Graphiques d\'arrière-plan »</span><button onclick="print()">🖨️ Imprimer / PDF</button></div>'
    + pages.join('') + '</body></html>';
  return { html, photos, notes, failed, skipped, pages: pages.length };
};
