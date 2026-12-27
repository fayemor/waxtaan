/**
 * WAXTAAN : tableau de bord d'administration (/admin)
 * ------------------------------------------------------------
 * - Connexion avec ADMIN_KEY (variable Render, 12 caractères au minimum), session de 12 h dans un cookie.
 * - Statistiques : uniquement des totaux par jour. Aucun message, aucune adresse IP, aucun identifiant.
 *   Les visiteurs uniques sont estimés avec une grille de bits : on ne peut pas en retrouver une personne.
 * - Réglages (pause, salons, annonce, soirée, filtre) appliqués tout de suite, sans redémarrage.
 * - Enregistré dans data/tableau.json, et dans Upstash si configuré (sinon perdu à chaque déploiement Render).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const SESSION_MS = 12 * 3600 * 1000;
const JOURS_MAX = 90;
const BITS = 65536; // grille des visiteurs du jour (8 Ko)
const CLE_DISTANTE = 'waxtaan:tableau';
const DUREES = { 2: '2 h', 24: '24 h', 168: '7 jours' };

module.exports = function creerAdmin(ctx) {
  const { cleAdmin, sel, echapper: e } = ctx;
  const FICHIER = process.env.TABLEAU_FILE || path.join(__dirname, 'data', 'tableau.json');
  const demarrage = Date.now();

  /* ---------- État enregistré ---------- */
  const reglages = {
    pause: false, pauseTexte: '', fermes: [], annonce: null,
    soiree: null, // null = programme habituel ; { mode: 'on' | 'off', fin } = forcée ou arrêtée jusqu'à `fin`
    filtreMots: true, filtreContacts: true, expressions: [], alertes: true
  };
  let jours = {};   // 'AAAA-MM-JJ' -> totaux
  let journal = []; // { t, texte } : actions de l'administrateur
  let grille = Buffer.alloc(BITS / 8);
  let grilleJour = '';
  let modifie = false;
  let distantLu = false;

  const cleJour = (t = Date.now()) => new Date(t).toISOString().slice(0, 10); // UTC = heure du Sénégal
  function jourVide() {
    return { vis: 0, pic: 0, picH: 0, disc: 0, msg: 0, conf: 0, cz: 0, retr: 0, sig: 0, ban: 0, sugg: 0, filtre: 0, dureeS: 0, dureeN: 0, heures: Array(24).fill(0), themes: {} };
  }
  function aujourdhui() {
    const k = cleJour();
    if (!jours[k]) {
      jours[k] = jourVide();
      for (const vieux of Object.keys(jours).sort().slice(0, -JOURS_MAX)) delete jours[vieux];
    }
    if (grilleJour !== k) { grille = Buffer.alloc(BITS / 8); grilleJour = k; }
    return jours[k];
  }
  function noter(nom, n = 1) { aujourdhui()[nom] += n; modifie = true; }
  function noterTheme(theme) { const j = aujourdhui(); j.themes[theme] = (j.themes[theme] || 0) + 1; modifie = true; }
  function noterDuree(debut) {
    const s = Math.round((Date.now() - debut) / 1000);
    if (!(s >= 0 && s < 86400)) return;
    const j = aujourdhui(); j.dureeS += s; j.dureeN += 1; modifie = true;
  }
  /** Compte un appareil une seule fois par jour, sans garder d'identifiant : seul un bit d'une grille partagée est allumé. */
  function noterVisiteur(identifiant) {
    const j = aujourdhui();
    const h = crypto.createHmac('sha256', sel).update(grilleJour + ':' + identifiant).digest();
    const bit = h.readUInt32BE(0) % BITS;
    const masque = 1 << (bit & 7);
    if (grille[bit >> 3] & masque) return;
    grille[bit >> 3] |= masque;
    let vides = 0;
    for (const o of grille) { let v = ~o & 255; while (v) { vides += v & 1; v >>= 1; } }
    j.vis = Math.max(j.vis, Math.round(-BITS * Math.log(Math.max(1, vides) / BITS)));
    modifie = true;
  }
  function releverPic() {
    const n = ctx.enLigne();
    const j = aujourdhui();
    const h = new Date().getUTCHours();
    if (n > j.heures[h]) { j.heures[h] = n; modifie = true; }
    if (n > j.pic) { j.pic = n; j.picH = Date.now(); modifie = true; }
  }
  setInterval(releverPic, 20000);

  function noterAction(texte) {
    journal.unshift({ t: Date.now(), texte });
    if (journal.length > 60) journal.length = 60;
    modifie = true;
    enregistrer();
  }

  /* ---------- Enregistrement ---------- */
  function charger(brut) {
    const d = JSON.parse(brut);
    if (!d || typeof d !== 'object') return;
    for (const [k, v] of Object.entries(d.jours || {})) if (/^\d{4}-\d\d-\d\d$/.test(k)) jours[k] = Object.assign(jourVide(), v);
    if (d.reglages) for (const k of Object.keys(reglages)) if (k in d.reglages) reglages[k] = d.reglages[k];
    if (Array.isArray(d.journal)) journal = d.journal.slice(0, 60);
    if (d.grilleJour === cleJour() && typeof d.grille === 'string') {
      const g = Buffer.from(d.grille, 'base64');
      if (g.length === BITS / 8) { grille = g; grilleJour = d.grilleJour; }
    }
  }
  const serialiser = () => JSON.stringify({ maj: Date.now(), jours, reglages, journal, grilleJour, grille: grille.toString('base64') });
  async function demarrer() {
    let local = null;
    let distant = null;
    try { local = await fs.promises.readFile(FICHIER, 'utf8'); } catch (err) { /* premier démarrage */ }
    if (ctx.upstashActif) {
      try { distant = await ctx.upstash(['GET', CLE_DISTANTE]); distantLu = true; }
      catch (err) { console.warn('[waxtaan] Tableau de bord : lecture Upstash impossible (' + err.message + ')'); }
    }
    const date = (b) => { try { return JSON.parse(b).maj || 0; } catch (err) { return 0; } };
    const choix = date(distant) >= date(local) ? distant : local;
    if (choix) { try { charger(choix); } catch (err) { console.warn('[waxtaan] Tableau de bord illisible : ' + err.message); } }
    aujourdhui();
  }
  let ecriture = Promise.resolve();
  function enregistrer() {
    if (!modifie) return ecriture;
    modifie = false;
    const json = serialiser();
    ecriture = ecriture.then(async () => {
      try {
        await fs.promises.mkdir(path.dirname(FICHIER), { recursive: true });
        await fs.promises.writeFile(FICHIER + '.tmp', json);
        await fs.promises.rename(FICHIER + '.tmp', FICHIER);
      } catch (err) { console.warn('[waxtaan] Tableau de bord : écriture impossible (' + err.message + ')'); }
      if (ctx.upstashActif && distantLu) {
        try { await ctx.upstash(['SET', CLE_DISTANTE, json]); }
        catch (err) { modifie = true; console.warn('[waxtaan] Tableau de bord : écriture Upstash impossible (' + err.message + ')'); }
      }
    });
    return ecriture;
  }
  setInterval(enregistrer, 2 * 60 * 1000);

  /* ---------- État du site envoyé aux pages ---------- */
  function annonceActive() { return reglages.annonce && reglages.annonce.fin > Date.now() ? reglages.annonce : null; }
  function etatPublic() {
    const a = annonceActive();
    return { pause: reglages.pause, pauseTexte: reglages.pauseTexte, fermes: reglages.fermes, annonce: a ? { id: a.id, texte: a.texte } : null };
  }
  let dernierEtat = '';
  function diffuser() {
    const etat = etatPublic();
    const signature = JSON.stringify(etat);
    if (signature === dernierEtat) return;
    dernierEtat = signature;
    ctx.io.emit('etat_site', etat);
  }
  setInterval(diffuser, 15000); // fin d'une annonce
  const ferme = (salon) => reglages.fermes.includes(salon);
  function soireeForcee() {
    if (reglages.soiree && reglages.soiree.fin <= Date.now()) reglages.soiree = null;
    return reglages.soiree;
  }
  /** Expressions ajoutées dans les réglages, comparées au texte simplifié (sans accents ni ponctuation). */
  function expressionAjoutee(simple) {
    return reglages.expressions.some((x) => (' ' + simple + ' ').includes(' ' + x.simple + ' '));
  }
  /** E-mail pour un signalement grave : le motif seulement, jamais les messages ; au plus un toutes les 5 minutes. */
  let derniereAlerte = 0;
  function alerter(motif, libelle) {
    if (!reglages.alertes || !['mineur', 'sexuel', 'harcelement'].includes(motif) || Date.now() - derniereAlerte < 5 * 60 * 1000) return;
    derniereAlerte = Date.now();
    const n = ctx.rapports.filter((r) => r.statut === 'en attente').length;
    ctx.envoyerEmail('[Waxtaan] Signalement : ' + libelle, 'Un signalement attend ta décision.\nMotif : ' + libelle + '\nÀ traiter : ' + n + '\n\nOuvre /admin sur ton serveur pour voir les messages et décider.');
  }

  /* ---------- Connexion ---------- */
  const sessions = new Map(); // hash du jeton -> { fin, csrf }
  const hash = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
  function session(req) {
    const m = /(?:^|;\s*)wx_admin=([a-f0-9]{64})/.exec(req.headers.cookie || '');
    const s = m && sessions.get(hash(m[1]));
    return s && s.fin > Date.now() ? s : null;
  }
  function cookie(req, res, valeur, duree) {
    const https = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `wx_admin=${valeur}; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=${duree}${https}`);
  }
  function ouvrirSession(req, res) {
    for (const [k, s] of sessions) if (s.fin <= Date.now()) sessions.delete(k);
    const jeton = crypto.randomBytes(32).toString('hex');
    sessions.set(hash(jeton), { fin: Date.now() + SESSION_MS, csrf: crypto.randomBytes(16).toString('hex') });
    cookie(req, res, jeton, SESSION_MS / 1000);
  }

  /* ---------- Mise en forme ---------- */
  const nb = (n) => Number(n || 0).toLocaleString('fr-FR').replace(/\u202f/g, '\u00a0');
  const deux = (n) => String(n).padStart(2, '0');
  const heure = (t) => { const d = new Date(t); return deux(d.getUTCHours()) + ':' + deux(d.getUTCMinutes()); };
  const dateHeure = (t) => { const d = new Date(t); return deux(d.getUTCDate()) + '/' + deux(d.getUTCMonth() + 1) + ' à ' + heure(t); };
  const duree = (s) => (s < 60 ? Math.round(s) + ' s' : s < 3600 ? Math.floor(s / 60) + ' min' + (s < 600 && Math.round(s % 60) ? ' ' + deux(Math.round(s % 60) % 60) : '') : Math.floor(s / 3600) + ' h ' + deux(Math.floor(s % 3600 / 60)));
  const moyenne = (j) => (j.dureeN ? duree(j.dureeS / j.dureeN) : '–');
  const jourCourt = (k) => k.slice(8, 10) + '/' + k.slice(5, 7);
  const tuile = (titre, valeur, note, cle) => `<div class="tuile"><span>${titre}</span><b${cle ? ` data-d="${cle}"` : ''}>${valeur}</b>${note ? `<small>${note}</small>` : ''}</div>`;

  /** Barres simples, une seule couleur ; la valeur exacte est dans l'infobulle et la plus haute est écrite. */
  function barres(titre, points, unite, courant) {
    const max = Math.max(1, ...points.map((p) => p.v));
    const L = 720; const H = 190; const bas = 24; const haut = 20;
    const pas = L / points.length;
    const large = Math.min(34, Math.max(4, pas - (points.length > 20 ? 3 : 8)));
    const iMax = points.findIndex((p) => p.v === max);
    const tous = Math.ceil(points.length / 8);
    const corps = points.map((p, i) => {
      const h = p.v ? Math.max(3, (H - bas - haut) * p.v / max) : 0;
      const x = i * pas + (pas - large) / 2;
      const y = H - bas - h;
      return `<g><title>${e(p.nom)} : ${nb(p.v)} ${e(unite)}</title><rect x="${(i * pas).toFixed(1)}" y="0" width="${pas.toFixed(1)}" height="${H - bas}" fill="transparent"/>`
        + (h ? `<path class="barre${i === courant ? ' ici' : ''}" d="M${x.toFixed(1)} ${H - bas}V${(y + 3).toFixed(1)}q0 -3 3 -3h${(large - 6).toFixed(1)}q3 0 3 3V${H - bas}z"/>` : '')
        + (i === iMax && p.v ? `<text class="val" x="${Math.min(L - 14, Math.max(14, x + large / 2)).toFixed(1)}" y="${(y - 6).toFixed(1)}">${nb(p.v)}</text>` : '')
        + (i % tous === 0 ? `<text x="${(i * pas + pas / 2).toFixed(1)}" y="${H - 6}">${e(p.court)}</text>` : '') + '</g>';
    }).join('');
    return `<section class="carte"><h2>${titre}</h2><svg class="graphe" viewBox="0 0 ${L} ${H}" role="img" aria-label="${e(titre)}"><line x1="0" x2="${L}" y1="${H - bas}" y2="${H - bas}"/>${corps}</svg></section>`;
  }

  const PAGES = [
    ['', 'Vue d’ensemble'], ['signalements', 'Signalements'], ['suspensions', 'Suspensions'], ['salons', 'Salons'],
    ['statistiques', 'Statistiques'], ['suggestions', 'Suggestions'], ['reglages', 'Réglages'], ['systeme', 'Système']
  ];
  const STYLE = `
*{box-sizing:border-box}html{color-scheme:dark}body{margin:0;background:#0b0f0e;color:#e7ecea;font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:#34d399}h1{font-size:24px;line-height:1.2;margin:0}h2{font-size:15px;margin:0 0 12px}p{margin:0 0 10px;color:#aab5b1}small{color:#93a09b}
.page{display:grid;grid-template-columns:220px minmax(0,1fr);min-height:100vh}
nav{border-right:1px solid #1f2926;padding:22px 14px;position:sticky;top:0;height:100vh;display:flex;flex-direction:column;gap:4px;overflow:auto}
nav strong{font-size:19px;padding:0 12px 14px}nav a{display:flex;justify-content:space-between;align-items:center;padding:10px 12px;border-radius:10px;color:#c3cdc9;text-decoration:none;white-space:nowrap}
nav a:hover{background:#141b19}nav a[aria-current]{background:#0e3b2c;color:#fff;font-weight:600}
.pastille{background:#e11d48;color:#fff;font-size:12px;font-weight:700;border-radius:99px;padding:1px 8px}.pastille[hidden]{display:none}nav form{margin-top:auto}
main{padding:26px 30px 60px;max-width:1080px;width:100%}.tete{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:20px;flex-wrap:wrap}
.tuiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:16px}
.tuile,.carte{background:#111715;border:1px solid #1f2926;border-radius:16px;padding:16px 18px}.tuile span{display:block;color:#aab5b1;font-size:13.5px}.tuile small span{display:inline;font-size:inherit;color:inherit}.tuile b{display:block;font-size:30px;line-height:1.25;color:#fff;font-variant-numeric:tabular-nums}
.carte{margin-bottom:16px}.deux{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px}.deux .carte{margin:0}.deux{margin-bottom:16px}
.alerte{border-color:#b45309;background:#1d160b}.alerte p,.ok p{color:#e7ecea;margin:0}.ok{border-color:#0f766e;background:#0c1f1a}
.defile{overflow-x:auto}table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{text-align:right;padding:9px 10px;border-bottom:1px solid #1f2926;white-space:nowrap}th:first-child,td:first-child{text-align:left}th{color:#93a09b;font-weight:500;font-size:13px}tr:last-child td{border:0}
button,.bouton{font:inherit;font-weight:600;padding:10px 16px;min-height:42px;border-radius:11px;border:1px solid #33413c;background:#1a2320;color:#e7ecea;cursor:pointer;text-decoration:none;display:inline-block}
button:hover,.bouton:hover{background:#22302b}button.v{background:#10b981;border-color:#10b981;color:#04150f}button.r{background:#9f1239;border-color:#9f1239;color:#fff}button.p{padding:5px 12px;min-height:34px;font-size:14px}
:focus-visible{outline:2px solid #34d399;outline-offset:2px}.act{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px;align-items:center}form{margin:0}
input,select,textarea{font:inherit;color:#fff;background:#0b0f0e;border:1px solid #33413c;border-radius:11px;padding:10px 12px;min-height:42px;max-width:100%}textarea{width:100%;min-height:76px;resize:vertical}label{display:block;margin-bottom:10px;color:#c3cdc9}label input,label select,label textarea{display:block;width:100%;margin-top:5px}
.m{padding:7px 11px;margin:5px 0;border-radius:10px;background:#1a2320;overflow-wrap:anywhere}.m.x{background:#2b1519}.m b{color:#93a09b;font-weight:600;margin-right:6px}.m.x b{color:#fda4af}
.etat{font-size:13px;font-weight:600;padding:3px 10px;border-radius:99px;background:#1a2320;color:#c3cdc9;white-space:nowrap}.etat.att{background:#4a2c05;color:#fcd34d}.etat.rouge{background:#4c0f20;color:#fda4af}.etat.vert{background:#0e3b2c;color:#6ee7b7}
.ligne{display:flex;justify-content:space-between;gap:12px;align-items:flex-start;flex-wrap:wrap}.ligne+.ligne{border-top:1px solid #1f2926;margin-top:12px;padding-top:12px}.ligne p{margin:0}
.graphe{width:100%;height:auto;display:block}.graphe line{stroke:#2b3833}.graphe text{fill:#93a09b;font-size:12px;text-anchor:middle}.graphe .val{fill:#fff;font-weight:600}.barre{fill:#0f8f66}.barre.ici{fill:#34d399}.graphe g:hover .barre{fill:#6ee7b7}
.vide{padding:22px;text-align:center;color:#93a09b}.connexion{max-width:380px;margin:12vh auto;padding:0 18px}.connexion h1{margin-bottom:8px}.connexion button{width:100%}
@media(max-width:820px){.page{display:block}nav{position:sticky;top:0;z-index:2;height:auto;flex-direction:row;overflow-x:auto;padding:10px;background:#0b0f0e;border:0;border-bottom:1px solid #1f2926}nav strong{display:none}nav a{gap:8px}nav form{margin:0}main{padding:20px 16px 50px}.tuiles{grid-template-columns:repeat(2,minmax(0,1fr))}.tuile b{font-size:25px}.t-salons td:first-child{white-space:normal}.carte{padding:14px 12px}.t-salons th,.t-salons td{padding:9px 5px}.t-salons button{padding:5px 9px}.t-salons th:nth-child(4),.t-salons td:nth-child(4){display:none}}`;

  function entetes(res, nonce) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; connect-src 'self'${nonce ? `; script-src 'nonce-${nonce}'` : ''}`);
  }
  const tete = (titre) => `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${titre} · Waxtaan admin</title><style>${STYLE}</style></head><body>`;
  function pageConnexion(message) {
    return tete('Connexion') + `<div class="connexion"><h1>Waxtaan admin</h1>${cleAdmin.length < 12
      ? '<p>L’accès n’est pas configuré. Sur Render, ajoute la variable ADMIN_KEY (12 caractères au minimum), puis redéploie.</p>'
      : `<p>Entre ta clé d’administration.</p>${message ? `<section class="carte alerte"><p role="alert">${message}</p></section>` : ''}<form method="post" action="/admin/connexion"><label>Clé<input type="password" name="key" autocomplete="current-password" required autofocus></label><button class="v">Se connecter</button></form>`}</div></body></html>`;
  }
  function gabarit(id, titre, corps, s, nonce) {
    const attente = ctx.rapports.filter((r) => r.statut === 'en attente').length;
    const compte = { signalements: attente, suggestions: ctx.suggestions.length };
    const liens = PAGES.map(([p, nom]) => `<a href="/admin${p ? '/' + p : ''}"${p === id ? ' aria-current="page"' : ''}>${nom}${p === 'signalements' ? `<span class="pastille" data-d="attente"${attente ? '' : ' hidden'}>${attente}</span>` : p === 'suggestions' && compte.suggestions ? `<small>${compte.suggestions}</small>` : ''}</a>`).join('');
    // Les chiffres en direct se mettent à jour toutes les 5 s, sans recharger la page.
    const script = `const ici=document.querySelector('nav [aria-current]');if(ici)ici.parentElement.scrollLeft=ici.offsetLeft-60;const maj=async()=>{if(document.hidden)return;try{const r=await fetch('/admin/direct');if(r.status===401){location.href='/admin';return}const d=await r.json();document.querySelectorAll('[data-d]').forEach(x=>{const v=d[x.dataset.d];if(v===undefined)return;x.textContent=v;if(x.classList.contains('pastille'))x.hidden=v==='0'})}catch(e){}};setInterval(maj,5000);document.addEventListener('submit',e=>{const q=e.target.dataset.confirme;if(q&&!confirm(q))e.preventDefault()});`;
    return tete(titre) + `<div class="page"><nav aria-label="Administration"><strong>Waxtaan</strong>${liens}<form method="post" action="/admin/deconnexion"><input type="hidden" name="csrf" value="${s.csrf}"><button class="p">Se déconnecter</button></form></nav><main><div class="tete"><h1>${titre}</h1></div>${corps}</main></div><script nonce="${nonce}">${script}</script></body></html>`;
  }

  /* ---------- Chiffres en direct ---------- */
  function direct() {
    const d = ctx.direct(); // { salons: { cle: { discussions, attente } }, confier, ecouter, groupes, causeurs }
    const j = aujourdhui();
    const total = Object.values(d.salons).reduce((n, x) => n + x.discussions, 0);
    const v = {
      enligne: ctx.enLigne(), discussions: total, groupes: d.groupes, causeurs: d.causeurs,
      file: Object.values(d.salons).reduce((n, x) => n + x.attente, 0) + d.confier + d.ecouter,
      confier: d.confier, ecouter: d.ecouter, attente: ctx.rapports.filter((r) => r.statut === 'en attente').length,
      suspendus: lots().length, vis: j.vis, pic: j.pic, disc: j.disc, msg: j.msg, conf: j.conf
    };
    for (const [cle] of ctx.salons) { const x = d.salons[cle] || { discussions: 0, attente: 0 }; v['sd-' + cle] = x.discussions; v['sa-' + cle] = cle === 'ecoute' ? d.confier + d.ecouter : x.attente; }
    return Object.fromEntries(Object.entries(v).map(([k, n]) => [k, nb(n)]));
  }
  /** Suspensions en cours, une ligne par décision (une décision pose plusieurs identifiants hachés). */
  function lots() {
    const l = new Map();
    for (const [cle, x] of ctx.sanctions) {
      if (x.fin <= Date.now()) continue;
      const id = x.lot || cle;
      const y = l.get(id);
      if (!y) l.set(id, { id, fin: x.fin, motif: x.motif, debut: x.debut || 0, ip: cle.startsWith('i:') });
      else { y.fin = Math.max(y.fin, x.fin); y.ip = y.ip || cle.startsWith('i:'); }
    }
    return [...l.values()].sort((a, b) => a.fin - b.fin);
  }

  /* ---------- Pages ---------- */
  const form = (s, action, champs, bouton, classe = '', confirme = '') => `<form method="post" action="/admin/${action}"${confirme ? ` data-confirme="${e(confirme)}"` : ''}><input type="hidden" name="csrf" value="${s.csrf}">${Object.entries(champs).map(([k, v]) => `<input type="hidden" name="${k}" value="${e(v)}">`).join('')}<button class="${classe}">${bouton}</button></form>`;

  const vues = {
    '': (s) => {
      const d = direct();
      const j = aujourdhui();
      const bandeaux = (reglages.pause ? '<section class="carte alerte"><p><b>Waxtaan est en pause.</b> Aucune nouvelle discussion ne démarre. <a href="/admin/reglages">Reprendre</a></p></section>' : '')
        + (d.attente !== '0' ? `<section class="carte alerte"><p><b>${d.attente} signalement(s) à traiter.</b> <a href="/admin/signalements">Décider maintenant</a></p></section>` : '');
      const h = new Date().getUTCHours();
      return bandeaux + `<div class="tuiles">${tuile('En ligne maintenant', d.enligne, '', 'enligne')}${tuile('Discussions en cours', d.discussions, '', 'discussions')}${tuile('En attente de quelqu’un', d.file, '', 'file')}${tuile('Groupes de Causerie', d.groupes, `<span data-d="causeurs">${d.causeurs}</span> personne(s)`, 'groupes')}</div>
<div class="deux"><section class="carte"><h2>Confessions</h2><table><tr><td>Discussions en cours</td><td data-d="sd-ecoute">${d['sd-ecoute']}</td></tr><tr><td>Attendent pour se confier</td><td data-d="confier">${d.confier}</td></tr><tr><td>Attendent pour écouter</td><td data-d="ecouter">${d.ecouter}</td></tr><tr><td>Mises en relation aujourd’hui</td><td data-d="conf">${d.conf}</td></tr></table></section>
<section class="carte"><h2>Aujourd’hui</h2><table><tr><td>Visiteurs uniques (estimation)</td><td data-d="vis">${d.vis}</td></tr><tr><td>Pic de connectés${j.pic ? ' (à ' + heure(j.picH) + ')' : ''}</td><td data-d="pic">${d.pic}</td></tr><tr><td>Discussions lancées</td><td data-d="disc">${d.disc}</td></tr><tr><td>Messages envoyés</td><td data-d="msg">${d.msg}</td></tr><tr><td>Durée moyenne d’une discussion</td><td>${moyenne(j)}</td></tr></table></section></div>
${barres('Connectés au plus haut de chaque heure, aujourd’hui', j.heures.map((v, i) => ({ v, court: i + ' h', nom: i + ' h' })), 'connecté(s)', h)}
<section class="carte"><h2>Dernières actions</h2>${journal.length ? journal.slice(0, 6).map((x) => `<div class="ligne"><p>${e(x.texte)}</p><small>${dateHeure(x.t)}</small></div>`).join('') : '<p>Aucune action pour le moment.</p>'}</section>`;
    },

    signalements: (s) => {
      if (!ctx.rapports.length) return '<section class="carte vide">Aucun signalement. Tout va bien.</section>';
      const tries = [...ctx.rapports].sort((a, b) => (b.statut === 'en attente') - (a.statut === 'en attente') || b.date - a.date);
      return '<p>Les signalements sont effacés après 48 h, ou au redémarrage du serveur. Contenu confidentiel : ne pas partager.</p>' + tries.map((r) => {
        const plusieurs = new Set(ctx.rapports.filter((x) => x.cles[0] === r.cles[0]).map((x) => x.rapporteur)).size;
        const att = r.statut === 'en attente';
        const messages = r.messages.map((m) => `<div class="m ${m.de === 'signalé' ? 'x' : ''}"><b>${e(m.de)}</b>${e(m.texte)}</div>`).join('')
          || `<p>${r.theme === 'ecoute' ? 'Confessions : aucun message conservé, seul le motif est connu.' : 'Aucun message.'}</p>`;
        const actions = att
          ? `<div class="act"><form method="post" action="/admin/ban" class="act" style="margin:0"><input type="hidden" name="csrf" value="${s.csrf}"><input type="hidden" name="id" value="${r.id}"><select name="heures" aria-label="Durée">${Object.entries(DUREES).map(([h, t]) => `<option value="${h}">${t}</option>`).join('')}</select><button class="r">Suspendre</button></form>${form(s, 'classer', { id: r.id }, 'Ne pas suspendre')}</div>`
          : r.statut.startsWith('banni') ? `<div class="act">${form(s, 'lever', { id: r.id }, 'Lever la suspension')}</div>` : '';
        return `<section class="carte"><div class="ligne"><h2>${e(ctx.motifs[r.motif] || r.motif)}</h2><span class="etat ${att ? 'att' : r.statut.startsWith('banni') ? 'rouge' : ''}">${e(r.statut.replace('banni', 'suspendu').replace('ban levé', 'suspension levée'))}</span></div><p>${dateHeure(r.date)} · ${e(nomSalon(r.theme))} · personne signalée ${e(r.cible)}</p>${plusieurs > 1 ? `<p><b style="color:#fcd34d">Signalée par ${plusieurs} personnes différentes en 48 h.</b></p>` : ''}${r.rafale ? '<p>Attention : le signaleur enchaîne les signalements très vite.</p>' : ''}${messages}${actions}</section>`;
      }).join('');
    },

    suspensions: (s) => {
      const l = lots();
      return '<p>Une suspension courte bloque aussi l’adresse IP. À partir de 24 h, seul l’appareil est bloqué, car beaucoup de gens partagent la même IP sur mobile.</p>' + (l.length
        ? `<section class="carte">${l.map((x) => `<div class="ligne"><div><b>${e(ctx.motifs[x.motif] || 'Motif non enregistré')}</b><p>Encore ${duree((x.fin - Date.now()) / 1000)} · jusqu’au ${dateHeure(x.fin)}${x.ip ? ' · appareil et IP' : ' · appareil'}</p></div>${form(s, 'lever-lot', { lot: x.id }, 'Lever', 'p')}</div>`).join('')}</section>`
        : '<section class="carte vide">Personne n’est suspendu.</section>');
    },

    salons: (s) => {
      const d = direct();
      const j = aujourdhui();
      return `<p>Fermer un salon le retire de l’accueil tout de suite. Discussion libre reste toujours ouverte. Les discussions en cours continuent, et ceux qui attendaient passent en Discussion libre.</p><section class="carte defile"><table class="t-salons"><tr><th>Salon</th><th>En cours</th><th>Attente</th><th>Aujourd’hui</th><th></th></tr>${ctx.salons.map(([cle, nom]) => `<tr><td>${e(nom)}${ferme(cle) ? ' <span class="etat rouge">fermé</span>' : ''}</td><td data-d="sd-${cle}">${d['sd-' + cle]}</td><td data-d="sa-${cle}">${d['sa-' + cle]}</td><td>${nb(j.themes[cle])}</td><td>${cle === 'libre' ? '' : form(s, 'salon', { salon: cle }, ferme(cle) ? 'Ouvrir' : 'Fermer', 'p')}</td></tr>`).join('')}<tr><td>Causerie (groupes)${ferme('causerie') ? ' <span class="etat rouge">fermé</span>' : ''}</td><td data-d="groupes">${d.groupes}</td><td>–</td><td>${nb(j.cz)} entrée(s)</td><td>${form(s, 'salon', { salon: 'causerie' }, ferme('causerie') ? 'Ouvrir' : 'Fermer', 'p')}</td></tr></table></section>`;
    },

    statistiques: () => {
      const cles = Object.keys(jours).sort();
      const derniers = cles.slice(-30);
      const somme = (n) => cles.reduce((t, k) => t + (jours[k][n] || 0), 0);
      const record = cles.reduce((m, k) => (jours[k].pic > m.v ? { v: jours[k].pic, k } : m), { v: 0, k: '' });
      const themes = {};
      for (const k of derniers) for (const [t, n] of Object.entries(jours[k].themes)) themes[t] = (themes[t] || 0) + n;
      const totalThemes = Object.values(themes).reduce((a, b) => a + b, 0) || 1;
      const points = (n) => derniers.map((k) => ({ v: jours[k][n], court: jourCourt(k), nom: jourCourt(k) }));
      const global = { dureeS: somme('dureeS'), dureeN: somme('dureeN') };
      return `<p>Depuis le ${jourCourt(cles[0])}, sur ${cles.length} jour(s) enregistré(s). Uniquement des totaux : aucun message ni identifiant n’est gardé.</p>${ctx.upstashActif ? '' : '<section class="carte alerte"><p><b>Ces chiffres seront perdus au prochain déploiement.</b> Ajoute Upstash pour les garder : voir <a href="/admin/systeme">Système</a>.</p></section>'}
<div class="tuiles">${tuile('Discussions', nb(somme('disc')))}${tuile('Messages', nb(somme('msg')))}${tuile('Record de connectés', nb(record.v), record.v ? 'le ' + jourCourt(record.k) : '')}${tuile('Durée moyenne', moyenne(global))}</div>
${barres('Visiteurs uniques par jour', points('vis'), 'visiteur(s)', derniers.length - 1)}${barres('Discussions par jour', points('disc'), 'discussion(s)', derniers.length - 1)}
<section class="carte defile"><h2>Salons les plus utilisés, 30 derniers jours</h2><table><tr><th>Salon</th><th>Discussions</th><th>Part</th></tr>${Object.entries(themes).sort((a, b) => b[1] - a[1]).map(([t, n]) => `<tr><td>${e(nomSalon(t))}</td><td>${nb(n)}</td><td>${Math.round(n * 100 / totalThemes)} %</td></tr>`).join('') || '<tr><td colspan="3">Rien pour le moment.</td></tr>'}</table></section>
<section class="carte defile"><h2>Détail par jour</h2><table><tr><th>Jour</th><th>Visiteurs</th><th>Pic</th><th>Discussions</th><th>Messages</th><th>Durée moy.</th><th>Confessions</th><th>Causerie</th><th>Retrouvailles</th><th>Signalements</th><th>Suspensions</th><th>Msg masqués</th></tr>${[...derniers].reverse().map((k) => { const j = jours[k]; return `<tr><td>${jourCourt(k)}</td><td>${nb(j.vis)}</td><td>${nb(j.pic)}</td><td>${nb(j.disc)}</td><td>${nb(j.msg)}</td><td>${moyenne(j)}</td><td>${nb(j.conf)}</td><td>${nb(j.cz)}</td><td>${nb(j.retr)}</td><td>${nb(j.sig)}</td><td>${nb(j.ban)}</td><td>${nb(j.filtre)}</td></tr>`; }).join('')}</table><div class="act"><a class="bouton" href="/admin/statistiques.csv">Télécharger pour Excel (CSV)</a></div></section>`;
    },

    suggestions: (s) => (ctx.suggestions.length
      ? '<p>Gardées au plus 30 jours, et perdues au redémarrage du serveur.</p>' + ctx.suggestions.map((x) => `<section class="carte"><div class="ligne"><span class="etat ${x.categorie === 'probleme' ? 'att' : 'vert'}">${e(ctx.categories[x.categorie] || x.categorie)}</span><small>${dateHeure(x.date)}</small></div><p style="white-space:pre-wrap;color:#e7ecea;margin-top:10px;overflow-wrap:anywhere">${e(x.texte)}</p>${form(s, 'suggestion-supprimer', { id: x.id }, 'Supprimer', 'p')}</section>`).join('')
      : '<section class="carte vide">Aucune suggestion pour le moment.</section>'),

    reglages: (s) => {
      const a = annonceActive();
      const f = soireeForcee();
      const cours = ctx.soiree();
      const oui = (b) => `<span class="etat ${b ? 'vert' : 'rouge'}">${b ? 'activé' : 'désactivé'}</span>`;
      const bascule = (titre, texte, cle) => `<div class="ligne"><div><b>${titre}</b> ${cle === 'alertes' && !ctx.emailActif ? '<span class="etat att">non configuré</span>' : oui(reglages[cle])}<p>${texte}</p></div>${form(s, 'bascule', { cle }, reglages[cle] ? 'Désactiver' : 'Activer', 'p')}</div>`;
      return `<p>Les changements s’appliquent tout de suite, sans redémarrer le serveur.</p>
<section class="carte${reglages.pause ? ' alerte' : ''}"><h2>Pause</h2><p>${reglages.pause ? 'Waxtaan est en pause. Les discussions en cours continuent, aucune nouvelle ne démarre.' : 'À utiliser avant un déploiement : les discussions en cours se terminent, aucune nouvelle ne démarre.'}</p><form method="post" action="/admin/pause"><input type="hidden" name="csrf" value="${s.csrf}">${reglages.pause ? '<button class="v">Reprendre</button>' : '<label>Message affiché<input name="texte" maxlength="140" placeholder="Petite mise à jour, on revient dans quelques minutes."></label><button class="r">Mettre en pause</button>'}</form></section>
<section class="carte"><h2>Annonce sur l’accueil</h2>${a ? `<p style="color:#e7ecea">« ${e(a.texte)} »</p><p>Affichée jusqu’au ${dateHeure(a.fin)}.</p>${form(s, 'annonce-retirer', {}, 'Retirer l’annonce')}` : `<form method="post" action="/admin/annonce"><input type="hidden" name="csrf" value="${s.csrf}"><label>Texte (160 caractères au plus)<textarea name="texte" maxlength="160" required></textarea></label><label>Durée<select name="heures"><option value="1">1 heure</option><option value="6">6 heures</option><option value="24" selected>24 heures</option><option value="72">3 jours</option></select></label><button class="v">Publier l’annonce</button></form>`}</section>
<section class="carte"><h2>Soirée confessions</h2><p>Programme habituel : chaque samedi de 20 h à 1 h. En ce moment : <b style="color:#fff">${cours ? 'en cours jusqu’à ' + heure(cours.fin) : 'pas de soirée'}</b>${f ? (f.mode === 'on' ? ' (lancée à la main)' : ' (arrêtée à la main)') : ''}.</p><div class="act">${cours ? form(s, 'soiree', { mode: 'off' }, 'Arrêter la soirée') : form(s, 'soiree', { mode: 'on' }, 'Lancer une soirée de 5 h', 'v')}${f ? form(s, 'soiree', { mode: 'auto' }, 'Revenir au programme') : ''}</div></section>
<section class="carte"><h2>Modération</h2>${bascule('Filtre des expressions', '« H ou F », « lo yor », « khour »… : le message est masqué pour l’autre, sans sanction.', 'filtreMots')}${bascule('Blocage des contacts', 'Numéros, liens et réseaux sociaux : bloqués jusqu’à 5 messages chacun, et toujours en Causerie et dans Confessions.', 'filtreContacts')}${bascule('E-mail pour les signalements graves', ctx.emailActif ? 'Possible mineur, contenu sexuel, harcèlement. Au plus un e-mail toutes les 5 minutes, sans les messages.' : 'Ajoute d’abord RESEND_API_KEY sur Render pour recevoir des e-mails.', 'alertes')}</section>
<section class="carte"><h2>Expressions masquées en plus</h2><p>Toute phrase qui contient l’expression sera masquée, avec ou sans accents. Évite les mots courants.</p>${reglages.expressions.map((x, i) => `<div class="ligne"><b>${e(x.texte)}</b>${form(s, 'expression-retirer', { i }, 'Retirer', 'p')}</div>`).join('')}<form method="post" action="/admin/expression" class="act"><input type="hidden" name="csrf" value="${s.csrf}"><input name="texte" maxlength="40" required aria-label="Expression à masquer" placeholder="Expression à masquer"><button>Ajouter</button></form></section>`;
    },

    systeme: () => {
      const m = process.memoryUsage();
      const etat = (ok, bien, mal) => `<span class="etat ${ok ? 'vert' : 'att'}">${ok ? bien : mal}</span>`;
      const l = (nom, valeur, note) => `<div class="ligne"><div><b>${nom}</b>${note ? `<p>${note}</p>` : ''}</div>${valeur}</div>`;
      const refusees = ctx.originesRefusees();
      return `<div class="tuiles">${tuile('En marche depuis', duree((Date.now() - demarrage) / 1000))}${tuile('Mémoire utilisée', Math.round(m.rss / 1048576) + ' Mo')}${tuile('Sessions en mémoire', nb(ctx.sessions()))}${tuile('Version en ligne', e(String(process.env.RENDER_GIT_COMMIT || '').slice(0, 7) || 'locale'))}</div>
<section class="carte"><h2>Configuration</h2>${l('Sauvegarde Upstash', etat(ctx.upstashActif && distantLu, 'active', ctx.upstashActif ? 'injoignable' : 'absente'), 'Garde les statistiques, les réglages et les suspensions après un déploiement. Variables : UPSTASH_REDIS_REST_URL et UPSTASH_REDIS_REST_TOKEN.')}${l('SALT_SECRET', etat(Boolean(process.env.SALT_SECRET), 'présent', 'absent'), 'Sans lui, les suspensions ne sont pas reconnues après un redémarrage.')}${l('E-mails (Resend)', etat(ctx.emailActif, 'actifs', 'absents'), 'Suggestions et signalements graves par e-mail. Variable : RESEND_API_KEY.')}${l('Suspension par adresse IP', etat(ctx.banIp, 'active', 'désactivée'), 'Pour les suspensions de 2 h seulement.')}</section>
${refusees.length ? `<section class="carte alerte"><h2>Sites refusés</h2><p>Ces adresses ont essayé de se connecter au serveur. Si l’une est à toi, ajoute-la à CLIENT_ORIGIN sur Render.</p>${refusees.slice(0, 10).map((o) => `<div class="m">${e(o)}</div>`).join('')}</section>` : ''}
<section class="carte"><h2>Journal des actions</h2>${journal.length ? journal.map((x) => `<div class="ligne"><p>${e(x.texte)}</p><small>${dateHeure(x.t)}</small></div>`).join('') : '<p>Aucune action pour le moment.</p>'}</section>`;
    }
  };
  const nomSalon = (cle) => (cle === 'causerie' ? 'Causerie' : (ctx.salons.find((x) => x[0] === cle) || [0, cle])[1]);

  /* ---------- Actions ---------- */
  const rapport = (b) => ctx.rapports.find((r) => String(r.id) === String(b.id));
  const actions = {
    ban(b) {
      const r = rapport(b);
      if (!r || r.statut !== 'en attente') return 'signalements';
      const h = DUREES[b.heures] ? Number(b.heures) : 2;
      for (const x of ctx.rapports) if (x.statut === 'en attente' && x.cles[0] === r.cles[0]) x.statut = 'banni ' + DUREES[h]; // même personne : réglés ensemble
      ctx.bannir(h > 2 ? r.cles.filter((c) => !c.startsWith('i:')) : r.cles, r.motif, h * 3600 * 1000);
      noter('ban');
      noterAction('Suspension de ' + DUREES[h] + ' : ' + (ctx.motifs[r.motif] || r.motif));
      return 'signalements';
    },
    classer(b) {
      const r = rapport(b);
      if (r && r.statut === 'en attente') { r.statut = 'classé sans suite'; noterAction('Signalement classé sans suite : ' + (ctx.motifs[r.motif] || r.motif)); }
      return 'signalements';
    },
    lever(b) {
      const r = rapport(b);
      if (!r || !r.statut.startsWith('banni')) return 'signalements';
      const memes = ctx.rapports.filter((x) => x.statut.startsWith('banni') && x.cles[0] === r.cles[0]);
      ctx.leverBan(memes.flatMap((x) => x.cles));
      for (const x of memes) x.statut = 'ban levé';
      noterAction('Suspension levée');
      return 'signalements';
    },
    'lever-lot'(b) {
      const cles = [...ctx.sanctions].filter(([cle, x]) => (x.lot || cle) === b.lot).map(([cle]) => cle);
      if (cles.length) {
        ctx.leverBan(cles);
        for (const r of ctx.rapports) if (r.statut.startsWith('banni') && r.cles.some((c) => cles.includes(c))) r.statut = 'ban levé';
        noterAction('Suspension levée');
      }
      return 'suspensions';
    },
    salon(b) {
      const cle = String(b.salon);
      if (cle === 'libre' || !(cle === 'causerie' || ctx.salons.some((x) => x[0] === cle))) return 'salons';
      const ouvre = ferme(cle);
      reglages.fermes = ouvre ? reglages.fermes.filter((x) => x !== cle) : [...reglages.fermes, cle];
      if (!ouvre) ctx.salonFerme(cle);
      noterAction((ouvre ? 'Salon ouvert : ' : 'Salon fermé : ') + nomSalon(cle));
      return 'salons';
    },
    pause(b) {
      reglages.pause = !reglages.pause;
      reglages.pauseTexte = reglages.pause ? propre(b.texte, 140) || 'Petite mise à jour, on revient dans quelques minutes.' : '';
      noterAction(reglages.pause ? 'Waxtaan mis en pause' : 'Fin de la pause');
      if (!reglages.pause) ctx.relancerFiles();
      return 'reglages';
    },
    annonce(b) {
      const texte = propre(b.texte, 160);
      const h = Math.min(72, Math.max(1, Number(b.heures) || 24));
      if (texte) { reglages.annonce = { id: crypto.randomBytes(6).toString('hex'), texte, fin: Date.now() + h * 3600 * 1000 }; noterAction('Annonce publiée : ' + texte); }
      return 'reglages';
    },
    'annonce-retirer'() { reglages.annonce = null; noterAction('Annonce retirée'); return 'reglages'; },
    soiree(b) {
      if (b.mode === 'on') reglages.soiree = { mode: 'on', fin: Date.now() + 5 * 3600 * 1000 };
      else if (b.mode === 'off') { const x = ctx.soiree(); reglages.soiree = x && !(reglages.soiree && reglages.soiree.mode === 'on' && !ctx.soireeProgrammee()) ? { mode: 'off', fin: (ctx.soireeProgrammee() || x).fin } : null; }
      else reglages.soiree = null;
      ctx.diffuserSoiree();
      noterAction({ on: 'Soirée confessions lancée', off: 'Soirée confessions arrêtée' }[b.mode] || 'Soirée : retour au programme');
      return 'reglages';
    },
    bascule(b) {
      const noms = { filtreMots: 'Filtre des expressions', filtreContacts: 'Blocage des contacts', alertes: 'E-mail des signalements graves' };
      if (Object.prototype.hasOwnProperty.call(noms, b.cle)) { reglages[b.cle] = !reglages[b.cle]; noterAction(noms[b.cle] + (reglages[b.cle] ? ' activé' : ' désactivé')); }
      return 'reglages';
    },
    expression(b) {
      const texte = propre(b.texte, 40);
      const simple = ctx.normaliser(texte);
      if (simple.length >= 3 && reglages.expressions.length < 60 && !reglages.expressions.some((x) => x.simple === simple)) {
        reglages.expressions.push({ texte, simple });
        noterAction('Expression masquée ajoutée : ' + texte);
      }
      return 'reglages';
    },
    'expression-retirer'(b) {
      const x = reglages.expressions[Number(b.i)];
      if (x) { reglages.expressions.splice(Number(b.i), 1); noterAction('Expression retirée : ' + x.texte); }
      return 'reglages';
    },
    'suggestion-supprimer'(b) {
      const i = ctx.suggestions.findIndex((x) => String(x.id) === String(b.id));
      if (i >= 0) ctx.suggestions.splice(i, 1);
      return 'suggestions';
    }
  };
  const propre = (t, max) => String(t || '').replace(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

  /* ---------- Adresses ---------- */
  function installer(app) {
    app.use('/admin', express.urlencoded({ extended: false, limit: '4kb' }));
    app.post('/admin/connexion', (req, res) => {
      entetes(res);
      if (!ctx.autorise(req, req.body && req.body.key)) return res.status(401).type('html').send(pageConnexion('Clé incorrecte, ou trop d’essais. Après 8 erreurs, attends 15 minutes.'));
      ouvrirSession(req, res);
      res.redirect(303, '/admin');
    });
    app.get('/admin/direct', (req, res) => { entetes(res); if (!session(req)) return res.status(401).json({}); res.json(direct()); });
    app.get('/admin/statistiques.csv', (req, res) => {
      entetes(res);
      if (!session(req)) return res.redirect(303, '/admin');
      const col = ['vis', 'pic', 'disc', 'msg', 'conf', 'cz', 'retr', 'sig', 'ban', 'sugg', 'filtre'];
      const lignes = Object.keys(jours).sort().map((k) => [k, ...col.map((c) => jours[k][c]), jours[k].dureeN ? Math.round(jours[k].dureeS / jours[k].dureeN) : ''].join(';'));
      res.setHeader('Content-Disposition', 'attachment; filename="waxtaan-statistiques.csv"');
      res.type('text/csv').send('\ufeffJour;Visiteurs;Pic;Discussions;Messages;Confessions;Causerie;Retrouvailles;Signalements;Suspensions;Suggestions;Messages masqués;Durée moyenne (s)\r\n' + lignes.join('\r\n') + '\r\n');
    });
    app.get(['/admin', '/admin/:page'], (req, res) => {
      const id = req.params.page || '';
      const nonce = crypto.randomBytes(12).toString('base64');
      entetes(res, nonce);
      // Ancien lien /admin?key=… : on ouvre la session puis on retire la clé de l'adresse.
      if (typeof req.query.key === 'string') {
        if (!ctx.autorise(req, req.query.key)) return res.status(401).type('html').send(pageConnexion('Clé incorrecte, ou trop d’essais. Après 8 erreurs, attends 15 minutes.'));
        ouvrirSession(req, res);
        return res.redirect(303, '/admin');
      }
      const s = session(req);
      if (!s) return res.status(401).type('html').send(pageConnexion(''));
      const page = PAGES.find((p) => p[0] === id);
      if (!page) return res.redirect(303, '/admin');
      releverPic();
      res.type('html').send(gabarit(id, page[1], vues[id](s), s, nonce));
    });
    app.post('/admin/:action', (req, res) => {
      entetes(res);
      const s = session(req);
      const b = req.body || {};
      if (!s || b.csrf !== s.csrf) return res.status(401).type('html').send(pageConnexion('Ta session a expiré. Reconnecte-toi.'));
      if (req.params.action === 'deconnexion') { for (const [k, x] of sessions) if (x === s) sessions.delete(k); cookie(req, res, '', 0); return res.redirect(303, '/admin'); }
      const agir = Object.prototype.hasOwnProperty.call(actions, req.params.action) && actions[req.params.action];
      if (!agir) return res.redirect(303, '/admin');
      const retour = agir(b);
      diffuser();
      res.redirect(303, '/admin/' + retour);
    });
  }

  return { installer, demarrer, enregistrer: () => { modifie = true; return enregistrer(); }, noter, noterTheme, noterDuree, noterVisiteur, reglages, etatPublic, ferme, soireeForcee, expressionAjoutee, alerter };
};
