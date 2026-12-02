/* Le Mur — fonctions communes */
const Mur = (() => {
  const LS = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (_) {} return null; };
  const owner = () => { let t = LS('mur_owner'); if (!t) { t = Array.from(crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join(''); LS('mur_owner', t); } return t; };
  const mine = () => { try { return JSON.parse(LS('mur_mine') || '{}'); } catch (_) { return {}; } };
  const addMine = (id) => { const m = mine(); m[id] = 1; LS('mur_mine', JSON.stringify(m)); };
  const delMine = (id) => { const m = mine(); delete m[id]; LS('mur_mine', JSON.stringify(m)); };
  const myReacts = () => { try { return JSON.parse(LS('mur_rx') || '{}'); } catch (_) { return {}; } };

  const api = async (url, opts = {}) => {
    const r = await fetch(url, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
    let j = {}; try { j = await r.json(); } catch (_) {}
    if (!r.ok) throw new Error(j.error || ('Erreur ' + r.status));
    return j;
  };
  const config = () => api('/api/config');

  const toast = (msg, ms = 2600) => {
    const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg;
    document.body.appendChild(t); setTimeout(() => t.remove(), ms);
  };

  /* Nom de l'événement, précédé du logo s'il y en a un. Sans logo : texte seul, comme avant. */
  const brand = (el, cfg, scale) => {
    el.textContent = '';
    if (cfg.logo) {
      const img = new Image(); img.className = 'brandlogo'; img.alt = ''; img.src = cfg.logo;
      if (scale) img.style.height = scale + 'em';
      img.onerror = () => { img.remove(); el.classList.remove('brand'); };
      el.classList.add('brand'); el.appendChild(img);
    }
    el.appendChild(document.createTextNode(cfg.eventName));
  };

  const hash = (s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return h; };
  const ago = (t) => {
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 45) return "à l'instant";
    if (s < 3600) return Math.round(s / 60) + ' min';
    if (s < 86400) return Math.round(s / 3600) + ' h';
    return Math.round(s / 86400) + ' j';
  };

  /* Construit une carte polaroïd (sans innerHTML : tout est textContent) */
  const polaroid = (p, o = {}) => {
    const el = document.createElement('article');
    el.className = 'pol' + (o.isNew ? ' new dev' : '');
    el.dataset.id = p.id;
    el.style.setProperty('--rot', ((hash(p.id) % 9) - 4) * 0.5 + 'deg');
    if (p.image) {
      const img = document.createElement('img'); img.src = p.image; img.alt = 'Photo de ' + p.name; img.loading = 'lazy';
      el.appendChild(img);
      if (p.text) { const c = document.createElement('div'); c.className = 'cap'; c.textContent = p.text; el.appendChild(c); }
    } else {
      const n = document.createElement('div'); n.className = 'note'; n.textContent = p.text; el.appendChild(n);
    }
    const who = document.createElement('div'); who.className = 'who';
    const a = document.createElement('span'); a.textContent = p.name;
    const b = document.createElement('span'); b.className = 'age'; b.dataset.t = p.createdAt; b.textContent = ago(p.createdAt);
    who.append(a, b); el.appendChild(who);
    if (!o.readonly && p.image) {
      // iPhone/iPad : un téléchargement irait dans Fichiers ; 💾 ouvre le menu de partage avec l'image seule (iOS ne propose
      // « Enregistrer l'image » = Photos que si tout ce qui est partagé est une image). Ailleurs : 💾 télécharge le fichier.
      // 📤 (si le navigateur sait partager un fichier) : menu de partage avec l'image et le texte « wallovo.art ».
      const ios = viaPartage();
      const dl = document.createElement('button'); dl.className = 'dl'; dl.textContent = '💾';
      dl.title = ios ? 'Enregistrer dans Photos ou partager ce Polaroïd' : 'Enregistrer ce Polaroïd';
      dl.onpointerdown = () => { polaFile(p).catch(() => {}); }; // prépare l'image dès le toucher : le menu s'ouvre plus vite
      dl.onclick = () => savePolaroid(p, ios ? 'photos' : 'save', dl);
      el.appendChild(dl);
      if (canShareFiles()) {
        const sh = document.createElement('button'); sh.className = 'dl sh'; sh.title = 'Partager ce Polaroïd'; sh.textContent = '📤';
        sh.onpointerdown = () => { polaFile(p).catch(() => {}); };
        sh.onclick = () => savePolaroid(p, 'share', sh);
        el.appendChild(sh);
      }
    }
    if (!o.readonly) {
      const rx = document.createElement('div'); rx.className = 'rx'; rx.dataset.rx = '1'; el.appendChild(rx);
      renderReactions(el, p.reactions || {}, o.reactions || [], o.onReact);
      if (mine()[p.id]) {
        const d = document.createElement('button'); d.className = 'del'; d.title = 'Supprimer ma publication'; d.textContent = '✕';
        d.onclick = () => o.onDelete && o.onDelete(p.id);
        el.appendChild(d);
      }
    }
    return el;
  };
  /* Polaroïd d'une photo, fabriqué sur le téléphone (rien de plus côté serveur) : enregistrer ou partager */
  const canShareFiles = () => { try { return !!(navigator.canShare && navigator.canShare({ files: [new File([''], 'a.jpg', { type: 'image/jpeg' })] })); } catch (_) { return false; } };
  const isIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const viaPartage = () => isIOS() && canShareFiles();
  const polaCache = new Map();
  const polaFile = (p) => {
    if (polaCache.has(p.id)) return polaCache.get(p.id);
    const pr = (async () => {
      const [m, cfg] = await Promise.all([import('/polaroid.js'), config()]);
      const blob = await m.renderPolaroid(p, { eventName: cfg.eventName });
      const t = new Date(p.createdAt), hm = String(t.getHours()).padStart(2, '0') + String(t.getMinutes()).padStart(2, '0');
      return { blob, name: 'polaroid-' + m.slug(p.name) + '-' + hm + '.jpg' };
    })();
    polaCache.set(p.id, pr);
    pr.catch(() => polaCache.delete(p.id)); // en cas d'échec, on pourra réessayer
    return pr;
  };
  const savePolaroid = async (p, mode, btn) => {
    const label = btn.textContent; btn.disabled = true; btn.textContent = '⏳';
    try {
      const f = await polaFile(p);
      if (mode === 'share' || mode === 'photos') {
        const file = new File([f.blob], f.name, { type: 'image/jpeg' });
        if (!navigator.canShare || !navigator.canShare({ files: [file] })) { mode = 'save'; }
        else {
          try { await navigator.share(mode === 'share' ? { files: [file], title: 'Mon Polaroïd', text: 'Voici mon Polaroïd sur wallovo.art 📸' } : { files: [file] }); return; }
          catch (e) {
            if (e && e.name === 'AbortError') return;
            if (e && e.name === 'NotAllowedError') { toast('Appuie encore sur ' + label + (mode === 'share' ? ' pour partager' : ' pour enregistrer')); return; } // le Polaroïd est prêt : le 2e appui est immédiat
            mode = 'save';
          }
        }
      }
      const a = document.createElement('a'); a.href = URL.createObjectURL(f.blob); a.download = f.name;
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      toast('Polaroïd enregistré ✔');
    } catch (e) { toast('Impossible de préparer le Polaroïd, réessaie.', 4000); }
    finally { btn.disabled = false; btn.textContent = label; }
  };
  const renderReactions = (el, counts, list, onReact) => {
    const rx = el.querySelector('[data-rx]'); if (!rx) return;
    rx.textContent = '';
    const my = myReacts();
    list.forEach((e) => {
      const btn = document.createElement('button');
      const c = counts[e] || 0;
      btn.textContent = c ? e + ' ' + c : e;
      if (my[el.dataset.id + e]) btn.className = 'has';
      btn.onclick = () => onReact && onReact(el.dataset.id, e);
      rx.appendChild(btn);
    });
  };
  const markReacted = (id, e) => { const m = myReacts(); m[id + e] = 1; LS('mur_rx', JSON.stringify(m)); };

  const stream = (h) => {
    const es = new EventSource('/api/stream');
    ['post', 'delete', 'react'].forEach((t) => es.addEventListener(t, (ev) => { try { h[t] && h[t](JSON.parse(ev.data)); } catch (_) {} }));
    es.onopen = () => h.open && h.open();
    es.onerror = () => h.error && h.error();
    return es;
  };

  // Pour qui est la soirée (réglage EVENT_GENDER du serveur) : m, f ou p. Pas d'écriture inclusive.
  let gender = 'm';
  const setGender = (g) => { if (g === 'm' || g === 'f' || g === 'p') gender = g; };
  const hero = () => ({ m: 'le héros', f: "l'héroïne", p: 'les héros' }[gender]) + ' de la soirée';
  const defis = () => [
    "Selfie avec la personne que tu connais le moins ici",
    "Dessine le DJ (ou la playlist) 🎧",
    "Photo de groupe : tout le monde fait la même grimace",
    'Écris un souhait pour ' + hero(),
    "Selfie avec la personne la plus grande de la salle",
    "Reproduis un tableau célèbre à plusieurs",
    "Dessine-toi en superhéros 🦸",
    "Photo de ta main qui tient quelque chose de ridicule",
    "Écris le souvenir le plus fou lié à cette soirée",
    "Selfie « on se connaît depuis toujours » avec un inconnu",
    "Dessine ton animal totem et colle-lui un chapeau",
    "Photo des pieds de tout le monde en cercle 🦶"
  ];
  const defi = (skip) => { const L = defis(); let d; do { d = L[Math.floor(Math.random() * L.length)]; } while (d === skip && L.length > 1); return d; };

  return { LS, owner, mine, addMine, delMine, api, config, toast, ago, polaroid, renderReactions, markReacted, stream, defi, setGender, brand };
})();
