'use strict';
/* Jeux de la Causerie (2 joueurs et plus), uniquement en mémoire vive.
 *
 * - quiz      : 10 niveaux de plus en plus difficiles (voir NIVEAUX_QUIZ), 1 point de plus pour la bonne réponse la plus rapide ;
 * - devinette : 5 énigmes, un indice toutes les 20 s, la réponse s'écrit dans la discussion ;
 * - prefere   : 5 dilemmes, puis on voit qui a choisi quoi (pas de points) ;
 * - mot       : chacun son tour fait deviner un mot dans la discussion, sans l'écrire.
 *
 * Un seul jeu à la fois par groupe. Personne n'est obligé de jouer : on n'attend que ceux qui participent.
 * La bonne réponse et le mot ne partent jamais avant la fin de la manche (sauf le mot, pour celui qui le fait deviner).
 * L'état complet ne part qu'au début et à la fin d'une manche (et à chaque indice) : entre les deux, seulement le nombre de réponses.
 */
const crypto = require('crypto');
const banqueQuiz = require('./quiz');

const TOURS = 5;
const MOT_TOURS_MAX = 6;
const DUREE = { prefere: 20000, mot: 75000, devinette: 75000 };
const PAUSE = { quiz: 7000, prefere: 6000, mot: 5000, devinette: 6000 };
const COMPTE_MS = 700;      // le nombre de réponses part au plus une fois toutes les 0,7 s
const INDICE_MS = 20000;    // devinettes : un indice de plus toutes les 20 s
const POINTS_DEVINETTE = [3, 2, 1, 1];
// Un niveau par question : difficulté, temps, points. « expert » : data/quiz/expert.json, commun à tous les thèmes.
const facile = { diff: 'medium', ms: 20000, pts: 1 };
const dur = { diff: 'hard', ms: 15000, pts: 2 };
const expert = { diff: 'expert', ms: 15000, pts: 3 };
const NIVEAUX_QUIZ = [facile, facile, facile, dur, dur, dur, dur, expert, expert, { diff: 'expert', ms: 20000, pts: 5 }];
const FIN_MS = 25000;
const DOMAINES = { foot: ['sport'], musique: ['musique'], diaspora: ['etranger', 'culture'], tech: ['tech', 'etudes'], conseils: ['conseils'], libre: ['libre', 'culture'], films: ['films'], livres: ['livres'], kdrama: ['kdrama'] };

const DILEMMES = [
  ['Vivre à Dakar toute ta vie', 'Vivre à l’étranger toute ta vie'],
  ['Du thiéboudiène tous les jours', 'Plus jamais de thiéboudiène'],
  ['Riche, mais loin des tiens', 'Modeste, mais entouré des tiens'],
  ['Toujours dire la vérité', 'Mentir un peu pour ne pas blesser'],
  ['Un mariage avec tout le quartier', 'Un mariage juste à deux'],
  ['Vivre sans réseaux sociaux', 'Vivre sans musique'],
  ['Savoir ce que les gens pensent de toi', 'Ne jamais le savoir'],
  ['Ataya, trois tournées', 'Café Touba, un seul verre'],
  ['Avoir raison, mais seul', 'Avoir tort, mais entouré'],
  ['Gagner au loto et le crier partout', 'Gagner au loto et ne rien dire'],
  ['Le calme du village', 'Le bruit de la ville'],
  ['Un ami fidèle mais fauché', 'Un ami riche mais peu fiable'],
  ['Revivre ton enfance', 'Voir ta vie dans 20 ans'],
  ['Thiéboudiène', 'Yassa'],
  ['Mafé', 'Domoda'],
  ['Coupure d’eau pendant un jour', 'Coupure de courant pendant un jour'],
  ['Être toujours en avance d’une heure', 'Être toujours en retard de dix minutes'],
  ['Parler toutes les langues', 'Jouer de tous les instruments'],
  ['Perdre ton téléphone', 'Perdre ton portefeuille'],
  ['Voyager seul', 'Voyager à dix'],
  ['Une semaine sans internet', 'Une semaine sans sortir'],
  ['Le car rapide', 'Le taxi, mais dans les bouchons'],
  ['La plage', 'La brousse'],
  ['Chanter devant 1 000 personnes', 'Danser devant ta belle-famille'],
  ['Te lever à 5 h tous les jours', 'Te coucher à 20 h tous les jours'],
  ['Un patron gentil mais mal payé', 'Un patron dur mais bien payé'],
  ['Lire dans les pensées', 'Devenir invisible'],
  ['Oublier tous les prénoms', 'Oublier tous les visages'],
  ['Manger sans piment', 'Manger sans sel'],
  ['Le Sénégal champion du monde', 'Un million pour toi tout de suite'],
  ['Recommencer l’école', 'Commencer la retraite demain'],
  ['Rire au mauvais moment', 'Pleurer devant tout le monde']
];

// [mot affiché, autres écritures acceptées…]
const MOTS = [
  ['Ataya', 'attaya'], ['Thiéboudiène', 'thieb', 'ceeb', 'ceebu jen', 'thiebou dieune', 'thiebou dieun', 'tieboudienne', 'thieboudienne'], ['Car rapide', 'cars rapides'], ['Baobab', 'baobabs'],
  ['Tabaski'], ['Kora'], ['Djembé'], ['Boubou', 'boubous'], ['Mafé', 'maafe'], ['Yassa'], ['Bissap'], ['Moustiquaire'], ['Teranga', 'teraanga'], ['Gorée', 'ile de goree'], ['Lac Rose'],
  ['Tailleur', 'couturier'], ['Pirogue', 'pirogues'], ['Lutteur', 'lutte', 'laamb'], ['Mouton', 'moutons'], ['Taxi', 'taxis'], ['Mariage'], ['Mangue', 'mangues'], ['Arachide', 'cacahuete', 'cacahuetes', 'arachides'],
  ['Coiffeur', 'coiffeuse'], ['Belle-mère', 'belle mere'], ['Passeport'], ['Aéroport'], ['Professeur', 'prof'], ['Examen', 'examens'], ['Gardien de but', 'gardien'], ['Hivernage'], ['Sable'], ['Parfum'],
  ['Encens', 'thiouraye', 'cuuray'], ['Café Touba'], ['Beignet', 'beignets'], ['Citron', 'citrons'], ['Piment', 'piments', 'kaani'], ['Moustique', 'moustiques'], ['Ventilateur'], ['Chargeur'], ['Batterie'], ['Dentiste'],
  ['Guitare'], ['Cinéma'], ['Vélo'], ['Anniversaire'], ['Cadeau', 'cadeaux'], ['Lion', 'lions', 'gaynde'], ['Crocodile'], ['Valise', 'valises'], ['Pluie'], ['Football', 'foot'], ['Président'], ['Miroir'], ['Escalier', 'escaliers'],
  ['Lunettes'], ['Parapluie'], ['Bouchon', 'embouteillage', 'embouteillages', 'bouchons'], ['Oreiller'], ['Savon'], ['Camion'], ['Dromadaire', 'chameau'], ['Pêcheur'], ['Tambour', 'sabar'], ['Tresses'], ['Fête', 'fetes']
];

// [réponse, autres écritures acceptées, énigme, catégorie (indice 1), détail (indice 2)] ; l'indice 3 est la première lettre
const DEVINETTES = [
  ['Ataya', ['attaya', 'the'], 'On me sert trois fois, et chaque fois je suis plus doux.', 'Une boisson', 'Je mousse, et je réunis les amis pendant des heures.'],
  ['Baobab', ['le baobab', 'guy', 'gouye'], 'Je suis si vieux que tes arrière-grands-parents m’ont connu, et je suis toujours debout.', 'Dans la nature', 'On fait du jus de bouye avec mes fruits.'],
  ['Ombre', ['l ombre', 'mon ombre', 'ton ombre'], 'Je te suis partout au soleil, mais je t’abandonne dans le noir.', 'Pas un être vivant', 'À midi je suis toute petite, le soir je suis très longue.'],
  ['Écho', ['l echo'], 'Je réponds toujours, sans jamais poser de question.', 'Un son', 'Crie en montagne, et tu m’entendras.'],
  ['Trou', ['un trou'], 'Plus on m’enlève de terre, plus je grandis.', 'On peut tomber dedans', 'Il y en a beaucoup sur certaines routes.'],
  ['Bougie', ['la bougie', 'bougies'], 'Plus je vis, plus je deviens petite.', 'Un objet de la maison', 'On me sort quand il y a une coupure, et sur les gâteaux.'],
  ['Âge', ['l age', 'ton age'], 'Je monte tout le temps et je ne redescends jamais.', 'Ça te concerne', 'On me fête une fois par an.'],
  ['Éponge', ['l eponge', 'eponges'], 'Je suis pleine de trous, et pourtant je garde l’eau.', 'Un objet de la cuisine', 'Tu me presses pour faire la vaisselle.'],
  ['Peigne', ['le peigne', 'peignes'], 'J’ai plein de dents, mais je ne mords jamais.', 'Un objet de la salle de bains', 'Le coiffeur ne travaille pas sans moi.'],
  ['Silence', ['le silence'], 'Dès qu’on prononce mon nom, je disparais.', 'Ça ne se voit pas', 'On me demande dans une salle d’examen.'],
  ['Prénom', ['ton prenom', 'mon prenom', 'nom', 'ton nom', 'mon nom'], 'Il est à toi, mais ce sont surtout les autres qui l’utilisent.', 'Ça te concerne', 'Tu l’as reçu quelques jours après ta naissance.'],
  ['Mortier', ['le mortier', 'gen', 'gueune'], 'On me frappe du matin au soir, et c’est pour nourrir toute la famille.', 'Un objet de la cuisine', 'Le pilon ne me quitte jamais.'],
  ['Pilon', ['le pilon', 'kuur', 'kour'], 'Je monte et je descends sans arrêt, mais je ne vais nulle part.', 'Un objet de la cuisine', 'Je travaille avec le mortier.'],
  ['Pirogue', ['la pirogue', 'gaal'], 'Je suis peinte de toutes les couleurs, et je pars avant le lever du soleil.', 'Un moyen de transport', 'Les pêcheurs de Kayar et de Soumbédioune m’utilisent.'],
  ['Moustique', ['le moustique', 'moustiques', 'yoo'], 'Je suis tout petit, et pourtant je t’empêche de dormir.', 'Un animal', 'Je chante près de ton oreille avant de piquer.'],
  ['Chaise', ['une chaise', 'la chaise', 'chaises'], 'J’ai quatre pieds et un dos, mais je ne marche pas.', 'Un objet de la maison', 'On m’en loue des centaines pour un baptême.'],
  ['Lettre', ['une lettre', 'la lettre', 'lettres'], 'Je voyage loin et je parle à ta place, sans avoir de bouche.', 'Du papier', 'Il me fallait un timbre.'],
  ['Clé', ['clef', 'la cle', 'une cle', 'cles', 'clefs'], 'Je suis minuscule, et pourtant c’est moi qui décide si tu dors dehors.', 'Un objet dans la poche', 'La serrure m’attend.'],
  ['Miroir', ['le miroir', 'un miroir', 'glace'], 'Je te montre toujours la vérité, mais à l’envers.', 'Un objet de la maison', 'Tu me regardes avant de sortir.'],
  ['Vent', ['le vent'], 'Je n’ai pas de mains, et pourtant je ferme les portes.', 'Dans la nature', 'Je pousse la poussière et les voiles.'],
  ['Route', ['la route', 'une route', 'chemin', 'le chemin'], 'Je vais de Dakar à Tambacounda sans jamais bouger.', 'Dehors', 'Les voitures me passent dessus.'],
  ['Fleuve', ['le fleuve', 'riviere', 'la riviere'], 'J’ai un lit, mais je ne dors jamais.', 'Dans la nature', 'Je passe à Matam, à Podor et à Saint-Louis.'],
  ['Mer', ['la mer', 'ocean', 'l ocean'], 'J’ai des vagues à l’âme et du sel plein la bouche.', 'Dans la nature', 'La Corniche me regarde toute la journée.'],
  ['Pluie', ['la pluie'], 'Je tombe souvent sans jamais me faire mal, et le paysan m’attend.', 'Dans la nature', 'On me voit surtout pendant l’hivernage.'],
  ['Kora', ['la kora'], 'J’ai une calebasse pour ventre et vingt et une cordes.', 'Un instrument', 'Les griots me font parler.'],
  ['Sabar', ['le sabar'], 'On me frappe avec une main et une baguette, et tout le quartier danse.', 'Un instrument', 'Je porte aussi le nom de la fête.'],
  ['Car rapide', ['le car rapide', 'cars rapides'], 'Je suis bleu, jaune et décoré, et malgré mon nom je m’arrête partout.', 'Un moyen de transport', 'Un apprenti crie à l’arrière.'],
  ['Mouton', ['le mouton', 'xar', 'khar', 'moutons', 'belier'], 'Une fois par an, tout le monde parle de mon prix.', 'Un animal', 'La Tabaski n’est pas ma fête préférée.'],
  ['Coq', ['le coq'], 'Je réveille tout le quartier et personne ne m’a jamais payé.', 'Un animal', 'Je chante avant le soleil.'],
  ['Caméléon', ['le cameleon', 'kakatar'], 'Je change de tenue sans jamais aller chez le tailleur.', 'Un animal', 'Mes yeux regardent dans deux directions.'],
  ['Tortue', ['la tortue', 'mbonaat', 'mbonatt'], 'Je ne quitte jamais ma maison, même en voyage.', 'Un animal', 'Dans la fable, j’ai battu le lièvre.'],
  ['Œuf', ['oeuf', 'l oeuf', 'un oeuf', 'oeufs'], 'Il faut me casser pour se servir de moi.', 'Ça se mange', 'La poule me connaît bien.'],
  ['Oignon', ['l oignon', 'oignons', 'soble'], 'Tu me déshabilles, et c’est toi qui pleures.', 'Ça se mange', 'Sans moi, pas de yassa.'],
  ['Piment', ['le piment', 'kaani', 'piments'], 'Je suis petit, mais je fais transpirer les plus costauds.', 'Ça se mange', 'On te demande toujours si tu en veux dans ton sandwich.'],
  ['Mangue', ['la mangue', 'mango', 'mangues'], 'J’ai un gros noyau, et je laisse des fils entre tes dents.', 'Ça se mange', 'La Casamance en a tant qu’elle en perd.'],
  ['Arachide', ['l arachide', 'cacahuete', 'cacahuetes', 'arachides', 'gerte', 'guerte'], 'Je pousse sous la terre, et je finis dans le mafé.', 'Ça se mange', 'Le bassin de Kaolack vit de moi.'],
  ['Téléphone', ['le telephone', 'portable', 'telephones', 'smartphone'], 'Tu me regardes des centaines de fois par jour, et tu paniques quand j’ai faim.', 'Un objet dans la poche', 'Tu me tiens peut-être en ce moment.'],
  ['Chaussures', ['chaussure', 'les chaussures', 'une chaussure'], 'Nous marchons toute la journée, et on nous laisse à la porte.', 'Ça se porte', 'Nous allons toujours par deux.'],
  ['Boubou', ['le boubou', 'grand boubou'], 'Je suis ample et bien amidonné, et le vendredi je suis de sortie.', 'Ça se porte', 'Le tailleur me promet toujours pour demain.'],
  ['Demain', [], 'J’arrive toujours, mais je ne suis jamais là aujourd’hui.', 'Une question de temps', 'Le tailleur adore dire mon nom.'],
  ['Secret', ['un secret', 'le secret', 'secrets'], 'Si tu m’as, tu veux me partager ; si tu me partages, tu ne m’as plus.', 'Ça ne se voit pas', 'On me dit à l’oreille.'],
  ['Promesse', ['une promesse', 'la promesse', 'parole'], 'On me donne facilement, et on me garde difficilement.', 'Ça ne se voit pas', 'Les politiciens en font beaucoup.'],
  ['Escalier', ['l escalier', 'un escalier', 'escaliers'], 'Je monte et je descends sans jamais bouger.', 'Dans une maison', 'J’ai des marches.'],
  ['Photo', ['une photo', 'la photo', 'photos', 'photographie'], 'Je garde ton sourire pendant des années, même quand tu es fâché.', 'Une image', 'On dit « cheese » pour moi.'],
  ['Allumette', ['une allumette', 'allumettes', 'l allumette'], 'J’ai une tête rouge et je ne sers qu’une seule fois.', 'Un objet de la cuisine', 'Je dors dans une petite boîte avec mes sœurs.']
];

const propre = (t) => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/œ/g, 'oe').replace(/[^a-z0-9]+/g, ' ').trim();
const melanger = (l) => { const t = l.slice(); for (let i = t.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [t[i], t[j]] = [t[j], t[i]]; } return t; };

/** ctx : { users, groupes, bloques(a, b), signalerQuestion(question, reponse) } */
module.exports = function creerJeux(ctx) {
  const presents = (g) => [...g.membres].map((id) => ctx.users.get(id)).filter((u) => u && !u.absent && u.groupe === g.id);
  const joueur = (g, mid) => presents(g).find((u) => u.mid === mid);

  /** Tirage sans répétition dans un même groupe. */
  function piocher(g, cle, liste) {
    g.jeuxVus = g.jeuxVus || {};
    let vus = g.jeuxVus[cle] || (g.jeuxVus[cle] = new Set());
    if (vus.size >= liste.length) vus = g.jeuxVus[cle] = new Set();
    const libres = liste.map((_, i) => i).filter((i) => !vus.has(i));
    const i = libres[crypto.randomInt(libres.length)];
    vus.add(i);
    return liste[i];
  }

  /** Ce que cette personne a le droit de voir. */
  function vue(g, user) {
    const j = g.jeu;
    if (!j || !j.phase) return null;
    const cache = (mid) => { const c = j.cles.get(mid); return Boolean(c && mid !== user.mid && ctx.bloques(user, c)); };
    const nom = (mid) => (cache(mid) ? null : { mid, pseudo: j.noms.get(mid) || '' });
    const v = {
      type: j.type, phase: j.phase, tour: j.tour, total: j.total, duree: j.duree, reste: Math.max(0, j.jusqua - Date.now()),
      scores: j.type === 'prefere' ? [] : [...j.scores].filter(([mid]) => !cache(mid)).map(([mid, pts]) => ({ mid, pseudo: j.noms.get(mid), pts })).sort((a, b) => b.pts - a.pts),
      arret: peutArreter(g, user)
    };
    if (j.phase === 'fin') return v;
    if (j.type === 'devinette') {
      v.enigme = j.mot.enigme;
      v.indices = j.mot.indices.slice(0, j.phase === 'resultat' ? 0 : j.indice);
      v.points = POINTS_DEVINETTE[j.indice];
      if (j.phase === 'resultat') { v.mot = j.mot.reponse; v.trouve = j.trouve ? nom(j.trouve) || { mid: '', pseudo: 'quelqu’un' } : null; }
      return v;
    }
    if (j.type === 'mot') {
      v.fait = nom(j.fait);
      v.monTour = j.fait === user.mid;
      if (v.monTour || j.phase === 'resultat') v.mot = j.mot[0];
      if (j.phase === 'resultat') v.trouve = j.trouve ? nom(j.trouve) || { mid: '', pseudo: 'quelqu’un' } : null;
      return v;
    }
    v.question = j.question;
    v.choix = j.choix;
    if (j.type === 'quiz') { v.niveau = j.niveau; v.points = j.points; }
    const mienne = j.reponses.get(user.mid);
    v.moi = mienne ? mienne.i : -1;
    v.repondu = j.reponses.size;
    if (j.phase === 'resultat') {
      v.par = j.choix.map((_, i) => [...j.reponses].filter(([mid, r]) => r.i === i && !cache(mid)).map(([mid]) => ({ mid, pseudo: j.noms.get(mid) })));
      if (j.type === 'quiz') { v.bonne = j.bonne; v.explain = j.explain; v.rapide = j.rapide ? nom(j.rapide) : null; }
    }
    return v;
  }
  function envoyer(g) { for (const u of presents(g)) u.socket.emit('causerie_jeu', vue(g, u)); }
  /** Entre deux états complets : le nombre de réponses seulement, au plus une fois toutes les 0,7 s. */
  function compter(g) {
    const j = g.jeu;
    if (j.compte) return;
    j.compte = setTimeout(() => {
      j.compte = null;
      if (g.jeu === j && j.phase === 'question') for (const u of presents(g)) u.socket.emit('causerie_jeu_compte', { tour: j.tour, n: j.reponses.size });
    }, COMPTE_MS);
    if (j.compte.unref) j.compte.unref();
  }
  function dire(g, texte) { for (const u of presents(g)) u.socket.emit('causerie_info', { texte }); }
  function minuter(g, ms, suite) {
    const j = g.jeu;
    clearTimeout(j.minuteur);
    j.duree = ms;
    j.jusqua = Date.now() + ms;
    j.minuteur = setTimeout(() => { if (ctx.groupes.get(g.id) === g && g.jeu === j) suite(); }, ms);
    if (j.minuteur.unref) j.minuteur.unref();
  }
  /** Devinette : prochain indice dans 20 s, puis fin de la manche. */
  function prochainIndice(g) {
    const j = g.jeu;
    clearTimeout(j.alarme);
    if (j.indice >= j.mot.indices.length) return;
    j.alarme = setTimeout(() => {
      if (ctx.groupes.get(g.id) !== g || g.jeu !== j || j.phase !== 'question') return;
      j.indice += 1;
      envoyer(g);
      prochainIndice(g);
    }, INDICE_MS);
    if (j.alarme.unref) j.alarme.unref();
  }
  function noterJoueurs(g) {
    for (const u of presents(g)) { g.jeu.noms.set(u.mid, u.pseudo); g.jeu.cles.set(u.mid, u); }
  }

  function clore(g, texte) {
    if (!g.jeu) return;
    clearTimeout(g.jeu.minuteur);
    clearTimeout(g.jeu.alarme);
    g.jeu = null;
    g.jeuFini = Date.now();
    envoyer(g);
    if (texte) dire(g, texte);
  }
  function terminer(g) {
    const j = g.jeu;
    const classement = [...j.scores].sort((a, b) => b[1] - a[1]);
    if (j.type === 'prefere') return clore(g, 'Fin de « Tu préfères ». Alors, qui a les mêmes goûts que toi ?');
    j.phase = 'fin';
    minuter(g, FIN_MS, () => clore(g));
    envoyer(g);
    const mieux = classement.length ? classement[0][1] : 0;
    if (mieux > 0) {
      const premiers = classement.filter(([, n]) => n === mieux).map(([mid]) => '@' + j.noms.get(mid));
      dire(g, premiers.length > 1 ? 'Égalité : ' + premiers.join(', ') + ' (' + mieux + ' pts).' : premiers[0] + ' gagne avec ' + mieux + (mieux > 1 ? ' pts !' : ' pt !'));
    }
  }

  /** Une question de cette difficulté, sans répétition dans le groupe ; à défaut d'experte, une difficile du thème. */
  async function question(g, domaine, diff) {
    const vues = g.quizVus || (g.quizVus = new Set());
    for (const [d, n] of diff === 'expert' ? [['expert', 'expert'], [domaine, 'hard']] : [[domaine, diff]]) {
      let banque = null;
      try { banque = await banqueQuiz.charger(d); } catch (e) { /* fichier absent */ }
      const liste = banque ? banque.questions.map((x, i) => [d + ':' + i, x]).filter(([, x]) => x.diff === n) : [];
      if (!liste.length) continue;
      let libres = liste.filter(([cle]) => !vues.has(cle));
      if (!libres.length) { for (const [cle] of liste) vues.delete(cle); libres = liste; }
      const [cle, x] = libres[crypto.randomInt(libres.length)];
      vues.add(cle);
      return x;
    }
    return null;
  }

  async function manche(g) {
    const j = g.jeu;
    noterJoueurs(g);
    if (presents(g).length < 2) return clore(g, 'Le jeu s’arrête : il faut être au moins deux.');
    if (j.tour >= j.total || j.vides >= 2) return j.vides >= 2 ? clore(g, 'Personne ne joue : le jeu s’arrête.') : terminer(g);
    if (j.type === 'mot') {
      const restants = j.ordre.filter((mid) => joueur(g, mid));
      if (!restants.length) return terminer(g);
      j.fait = restants[0];
      j.ordre = restants.slice(1);
      j.mot = piocher(g, 'mot', MOTS);
      j.trouve = null;
    } else if (j.type === 'devinette') {
      const [reponse, autres, enigme, categorie, detail] = piocher(g, 'devinette', DEVINETTES);
      const lettres = reponse.replace(/[^\p{L}]/gu, '');
      j.mot = { reponse, formes: [reponse, ...autres].map(propre), enigme, indices: [categorie, detail, 'Première lettre : ' + reponse[0].toUpperCase() + ', ' + lettres.length + ' lettres' + (/ /.test(reponse) ? ' en ' + reponse.split(' ').length + ' mots' : '')] };
      j.trouve = null;
      j.indice = 0;
      j.bavard = false;
    } else if (j.type === 'prefere') {
      j.question = 'Tu préfères…';
      j.choix = piocher(g, 'prefere', DILEMMES);
    } else {
      const niveau = NIVEAUX_QUIZ[j.tour];
      const x = await question(g, j.domaine, niveau.diff);
      if (g.jeu !== j || ctx.groupes.get(g.id) !== g) return; // arrêté pendant la lecture
      if (!x) return clore(g, 'Le quiz n’est pas disponible pour l’instant.');
      j.question = x.q;
      j.choix = melanger([x.correct, ...x.wrong]);
      j.bonne = j.choix.indexOf(x.correct);
      j.explain = x.explain;
      j.niveau = j.tour + 1;
      j.points = niveau.pts;
      j.ms = niveau.ms;
      j.signalee = false;
      j.rapide = null;
    }
    j.tour += 1;
    j.phase = 'question';
    j.reponses = new Map();
    minuter(g, j.type === 'quiz' ? j.ms : DUREE[j.type], () => resultat(g));
    if (j.type === 'devinette') prochainIndice(g);
    envoyer(g);
  }
  function ajouter(j, mid, n) { j.scores.set(mid, (j.scores.get(mid) || 0) + n); }
  function resultat(g) {
    const j = g.jeu;
    if (!j || j.phase !== 'question') return;
    if (j.type === 'mot') {
      if (j.trouve) { ajouter(j, j.trouve, 2); ajouter(j, j.fait, 1); }
    } else if (j.type === 'devinette') {
      clearTimeout(j.alarme);
      j.vides = j.trouve || j.bavard ? 0 : j.vides + 1;
      if (j.trouve) ajouter(j, j.trouve, POINTS_DEVINETTE[j.indice]);
    } else {
      j.vides = j.reponses.size ? 0 : j.vides + 1;
      j.actifs = new Set(j.reponses.keys());
      if (j.type === 'quiz') {
        const justes = [...j.reponses].filter(([, r]) => r.i === j.bonne).sort((a, b) => a[1].t - b[1].t);
        for (const mid of j.actifs) ajouter(j, mid, 0);
        justes.forEach(([mid], rang) => ajouter(j, mid, j.points + (rang === 0 && j.reponses.size > 1 ? 1 : 0)));
        j.rapide = justes.length && j.reponses.size > 1 ? justes[0][0] : null;
      }
    }
    j.phase = 'resultat';
    minuter(g, PAUSE[j.type], () => manche(g));
    envoyer(g);
  }
  /** Tous ceux qui jouent ont répondu : on n'attend pas la fin du temps. */
  function complet(g) {
    const j = g.jeu;
    const la = presents(g).map((u) => u.mid);
    const attendus = j.actifs ? la.filter((mid) => j.actifs.has(mid)) : la;
    return j.reponses.size > 0 && attendus.every((mid) => j.reponses.has(mid)) && (attendus.length > 1 || j.reponses.size === la.length);
  }
  function peutArreter(g, user) { return g.jeu.par === user.mid || !joueur(g, g.jeu.par); }

  return {
    vue,
    lancer(g, user, type) {
      if (!Object.prototype.hasOwnProperty.call(PAUSE, type)) return { ok: false };
      if (g.jeu && g.jeu.phase !== 'fin') return { ok: false, raison: 'encours' };
      const la = presents(g);
      if (la.length < 2) return { ok: false, raison: 'seul' };
      if (Date.now() - (g.jeuFini || 0) < 5000) return { ok: false, raison: 'vite' };
      if (g.jeu) clearTimeout(g.jeu.minuteur);
      const domaines = DOMAINES[g.theme] || DOMAINES.libre;
      g.jeu = {
        type, phase: '', tour: 0, par: user.mid, vides: 0, actifs: null, scores: new Map(), noms: new Map(), cles: new Map(), reponses: new Map(), minuteur: null, alarme: null, compte: null, duree: 0, jusqua: 0,
        total: type === 'mot' ? Math.min(MOT_TOURS_MAX, Math.max(la.length, 4)) : type === 'quiz' ? NIVEAUX_QUIZ.length : TOURS, domaine: domaines[crypto.randomInt(domaines.length)]
      };
      if (type === 'mot') { // chacun son tour, en recommençant si l'on est moins de quatre
        const base = melanger(la.map((u) => u.mid));
        g.jeu.ordre = Array.from({ length: g.jeu.total }, (_, i) => base[i % base.length]);
      }
      dire(g, '@' + user.pseudo + ' lance ' + { quiz: 'un quiz', prefere: '« Tu préfères »', mot: '« Mot mystère »', devinette: 'une série de devinettes' }[type] + '. Joue si tu veux !');
      manche(g);
      return { ok: true };
    },
    repondre(g, user, tour, i) {
      const j = g.jeu;
      if (!j || j.phase !== 'question' || j.type === 'mot' || j.type === 'devinette' || tour !== j.tour || !Number.isInteger(i) || i < 0 || i >= j.choix.length || j.reponses.has(user.mid)) return;
      j.noms.set(user.mid, user.pseudo);
      j.cles.set(user.mid, user);
      j.reponses.set(user.mid, { i, t: Date.now() });
      if (complet(g)) resultat(g); else compter(g);
    },
    arreter(g, user) {
      if (!g.jeu) return;
      if (g.jeu.phase !== 'fin' && !peutArreter(g, user)) return;
      clore(g, g.jeu.phase === 'fin' ? '' : '@' + user.pseudo + ' a arrêté le jeu.');
    },
    /** Celui qui fait deviner n'a pas le droit d'écrire le mot, même découpé. */
    trahit(g, user, texte) {
      const j = g.jeu;
      if (!j || j.type !== 'mot' || j.phase !== 'question' || j.fait !== user.mid) return false;
      const t = propre(texte);
      return j.mot.some((m) => new RegExp('(?:^| )' + propre(m).replace(/ /g, '').split('').join(' ?') + '(?: |$)').test(t));
    },
    /** À appeler après la diffusion d'un message : a-t-il trouvé ? */
    essai(g, user, texte) {
      const j = g.jeu;
      if (!j || j.phase !== 'question') return;
      const t = ' ' + propre(texte) + ' ';
      if (j.type === 'devinette') {
        j.bavard = true;
        if (!j.mot.formes.some((m) => t.includes(' ' + m + ' '))) return;
      } else {
        if (j.type !== 'mot' || j.fait === user.mid) return;
        const faiseur = joueur(g, j.fait);
        if (faiseur && ctx.bloques(user, faiseur)) return;
        if (!j.mot.some((m) => t.includes(' ' + propre(m) + ' '))) return;
      }
      j.trouve = user.mid;
      j.noms.set(user.mid, user.pseudo);
      j.cles.set(user.mid, user);
      resultat(g);
    },
    /** Quelqu'un est parti ou s'est déconnecté. */
    depart(g) {
      const j = g.jeu;
      if (!j) return;
      if (!g.membres.size) { clearTimeout(j.minuteur); clearTimeout(j.alarme); g.jeu = null; return; }
      if (j.phase === 'fin') return;
      if (g.membres.size < 2) return clore(g, 'Le jeu s’arrête : il faut être au moins deux.');
      if (j.phase !== 'question') return;
      if (j.type === 'mot') { if (![...g.membres].some((id) => ctx.users.get(id)?.mid === j.fait)) resultat(g); }
      else if (j.type === 'devinette') return;
      else if (complet(g)) resultat(g);
      else compter(g);
    },
    /** « Signaler cette question » : une fois par question, sans dire qui. */
    signaler(g, tour) {
      const j = g.jeu;
      if (!j || j.type !== 'quiz' || j.phase !== 'resultat' || tour !== j.tour) return false;
      if (!j.signalee) { j.signalee = true; ctx.signalerQuestion(j.question, j.choix[j.bonne]); }
      return true;
    }
  };
};
module.exports.MOTS = MOTS;
module.exports.DILEMMES = DILEMMES;
module.exports.DEVINETTES = DEVINETTES;
