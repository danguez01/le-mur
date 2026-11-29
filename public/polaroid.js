/* Le Mur — export « Polaroïd » : chaque photo dans un cadre Polaroïd, le tout dans un zip.
   Tout se passe dans le navigateur de l'admin (canvas) : aucune charge pour le serveur, aucune dépendance.
   Les posts sans photo (mots seuls) ne sont pas inclus. */

const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (u8) => { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

/* Zip sans compression (les JPEG sont déjà compressés). Les données restent des Blob : peu de mémoire JS. */
const makeZip = () => {
  const parts = [], central = []; let offset = 0;
  const enc = new TextEncoder();
  const d = new Date();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return {
    async add(name, blob) {
      const nm = enc.encode(name), data = new Uint8Array(await blob.arrayBuffer()), crc = crc32(data), size = data.length;
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
      h.setUint16(10, dosTime, true); h.setUint16(12, dosDate, true); h.setUint32(14, crc, true);
      h.setUint32(18, size, true); h.setUint32(22, size, true); h.setUint16(26, nm.length, true); h.setUint16(28, 0, true);
      parts.push(h.buffer, nm, blob);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, 0, true);
      c.setUint16(12, dosTime, true); c.setUint16(14, dosDate, true); c.setUint32(16, crc, true);
      c.setUint32(20, size, true); c.setUint32(24, size, true); c.setUint16(28, nm.length, true);
      c.setUint32(42, offset, true);
      central.push(c.buffer, nm);
      offset += 30 + nm.length + size;
    },
    finish() {
      let csize = 0; for (const p of central) csize += p.byteLength;
      const n = central.length / 2, e = new DataView(new ArrayBuffer(22));
      e.setUint32(0, 0x06054b50, true); e.setUint16(8, n, true); e.setUint16(10, n, true); e.setUint32(12, csize, true); e.setUint32(16, offset, true);
      return new Blob([...parts, ...central, e.buffer], { type: 'application/zip' });
    }
  };
};

// Caveat hébergée sur le serveur (déclarée dans style.css) ; les polices système ne servent que de repli
const FONT = '"Caveat Mur","Bradley Hand","Segoe Print","Comic Sans MS","Marker Felt",cursive';

const fit = (ctx, s, maxW) => {
  s = String(s || ''); if (ctx.measureText(s).width <= maxW) return s;
  while (s.length > 1 && ctx.measureText(s + '…').width > maxW) s = s.slice(0, -1);
  return s.replace(/[\s,.;:!?]+$/, '') + '…';
};

const wrap = (ctx, text, maxW, maxLines) => {
  const words = String(text || '').split(/\s+/).filter(Boolean), lines = []; let cur = '';
  for (const w of words) {
    const t = cur ? cur + ' ' + w : w;
    if (ctx.measureText(t).width <= maxW) { cur = t; continue; }
    if (cur) lines.push(cur);
    cur = w;
    if (lines.length === maxLines) break;
  }
  if (lines.length < maxLines && cur) lines.push(cur);
  if (lines.length === maxLines && words.join(' ').length > lines.join(' ').length) {
    let l = lines[maxLines - 1];
    while (l.length > 1 && ctx.measureText(l + '…').width > maxW) l = l.slice(0, -1);
    lines[maxLines - 1] = l.replace(/[\s,.;:!?]+$/, '') + '…';
  }
  return lines.map((l) => fit(ctx, l, maxW));
};

/* Dessine un Polaroïd : cadre blanc, photo à ses proportions d'origine (sans recadrer), légende en dessous. */
export const drawPolaroid = (img, p, eventName) => {
  const PW = 1000, SIDE = 48, TOP = 48, CAP = 280, MARGIN = 44;
  let PH = Math.round(img.height * PW / img.width);
  const PHc = Math.min(1400, Math.max(760, PH)); // proportions extrêmes : léger recadrage
  const fw = PW + SIDE * 2, fh = TOP + PHc + CAP;
  const c = document.createElement('canvas'); c.width = fw + MARGIN * 2; c.height = fh + MARGIN * 2;
  const x = c.getContext('2d');
  x.fillStyle = '#ece7de'; x.fillRect(0, 0, c.width, c.height);
  x.save(); x.shadowColor = 'rgba(0,0,0,.28)'; x.shadowBlur = 34; x.shadowOffsetY = 12;
  x.fillStyle = '#fdfcf9'; x.fillRect(MARGIN, MARGIN, fw, fh); x.restore();
  const px = MARGIN + SIDE, py = MARGIN + TOP;
  x.save(); x.beginPath(); x.rect(px, py, PW, PHc); x.clip();
  const k = Math.max(PW / img.width, PHc / img.height), dw = img.width * k, dh = img.height * k;
  x.imageSmoothingQuality = 'high'; x.drawImage(img, px + (PW - dw) / 2, py + (PHc - dh) / 2, dw, dh); x.restore();
  x.strokeStyle = 'rgba(0,0,0,.10)'; x.lineWidth = 2; x.strokeRect(px, py, PW, PHc);
  const cx = MARGIN + fw / 2, top = py + PHc;
  x.textAlign = 'center'; x.fillStyle = '#2b2b2b'; x.textBaseline = 'alphabetic';
  x.font = '700 84px ' + FONT;
  x.fillText(fit(x, p.name, PW), cx, top + 84);
  if (p.text) {
    x.font = '58px ' + FONT; x.fillStyle = '#444';
    wrap(x, p.text, PW, 2).forEach((l, i) => x.fillText(l, cx, top + 146 + i * 56));
  }
  x.font = '28px system-ui, sans-serif'; x.fillStyle = '#8a857b';
  const hh = new Date(p.createdAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  x.textAlign = 'left'; x.fillText(fit(x, (eventName ? eventName + ' · ' : '') + hh, PW * 0.5), MARGIN + SIDE, MARGIN + fh - 36);
  x.textAlign = 'right'; x.fillText('Réalisé par wallovo.art', MARGIN + fw - SIDE, MARGIN + fh - 36);
  return c;
};

export const slug = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase().slice(0, 24) || 'invite';

let fontsReady = null; // les polices ne se chargent qu'une fois
const loadFonts = () => fontsReady || (fontsReady = Promise.all([document.fonts.load('700 84px "Caveat Mur"'), document.fonts.load('58px "Caveat Mur"')]).catch(() => {})); // sans effet si la police est indisponible : repli sur les polices système

/* Un seul Polaroïd : renvoie un Blob JPEG. Lève une erreur en cas d'échec. */
export const renderPolaroid = async (p, { headers = {}, eventName = '' } = {}) => {
  await loadFonts();
  const r = await fetch(p.image, { headers }); if (!r.ok) throw new Error('HTTP ' + r.status);
  const img = await createImageBitmap(await r.blob(), { imageOrientation: 'from-image' });
  const c = drawPolaroid(img, p, eventName); img.close && img.close();
  const out = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.92));
  if (!out) throw new Error('export image');
  return out;
};

/* posts : liste de l'API. Renvoie { blob, count, skipped }. */
export const buildPolaroidZip = async (posts, { headers = {}, eventName = '', onProgress = () => {} } = {}) => {
  await loadFonts();
  const list = posts.filter((p) => p.image).sort((a, b) => a.createdAt - b.createdAt);
  const skipped = posts.length - list.length, zip = makeZip();
  let done = 0, failed = 0;
  for (const p of list) {
    try {
      const out = await renderPolaroid(p, { headers, eventName });
      await zip.add('polaroid-' + String(done + 1).padStart(3, '0') + '-' + slug(p.name) + '.jpg', out);
      done++;
    } catch (_) { failed++; }
    onProgress(done + failed, list.length);
  }
  return { blob: zip.finish(), count: done, failed, skipped };
};
