/**
 * WAXTAAN : serveur de chat anonyme et éphémère
 * ------------------------------------------------------------
 * - Ce serveur est hébergé sur Render. La page (HTML) est
 *   hébergée à part sur Vercel et s'y connecte via Socket.io.
 * - Tout vit en mémoire vive (RAM) : aucune base de données,
 *   aucun journal de messages. Seuls les 50 derniers messages d'une
 *   room ouverte restent en RAM (reprise après coupure), effacés à sa fermeture.
 * - Matchmaking par salon : "all" | "senegal" | "diaspora".
 * - Anti-flood, échappement HTML, limite de taille.
 * - WebSocket pur (pas de polling) : consommation mémoire divisée par ~3.
 * - Place et fil gardés après une coupure : 5 min en 1-à-1, 60 s en Causerie (écran verrouillé, 4G, actualisation).
 *
 * COMMANDE DE DÉMARRAGE RENDER (Settings > Start Command) :
 *     node --max-old-space-size=420 server.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const creerAdmin = require('./admin');

/* ------------------------------------------------------------
 * 0. Chargement minimal du fichier .env (sans dépendance externe)
 * ---------------------------------------------------------- */
function chargerEnv() {
  try {
    const fichier = path.join(__dirname, '.env');
    if (!fs.existsSync(fichier)) return;
    fs.readFileSync(fichier, 'utf8')
      .split(/\r?\n/)
      .forEach((ligne) => {
        const m = ligne.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
        if (m && !(m[1] in process.env)) {
          process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
        }
      });
  } catch (err) {
    console.warn('[waxtaan] Lecture du .env impossible :', err.message);
  }
}
chargerEnv();

process.on('uncaughtException', (err) => console.error('[waxtaan] Exception non gérée :', err));
process.on('unhandledRejection', (err) => console.error('[waxtaan] Promesse rejetée :', err));
const GRACE_MS = 5 * 60 * 1000;         // 1-à-1 : la discussion est gardée 5 min après une coupure (WhatsApp, écran verrouillé, 4G)
const GRACE_GROUPE_MS = 60 * 1000;      // Causerie : la place et le pseudo sont gardés 60 s (5 places seulement)
const TOKEN_RE = /^[a-zA-Z0-9-]{20,64}$/;

/* ------------------------------------------------------------
 * 1. Configuration
 * ---------------------------------------------------------- */
const PORT = parseInt(process.env.PORT, 10) || 3000;

// Origines autorisées (la page hébergée sur Vercel), séparées par des virgules,
// des espaces ou des points-virgules. Le joker * est accepté pour UN sous-domaine
// (ex. https://*.vercel.app pour les prévisualisations Vercel).
/** Nettoie une origine : retire guillemets, espaces, chemin, slash final, majuscules. */
function normaliserOrigine(brut) {
  let o = String(brut || '').trim().replace(/^["']+|["']+$/g, '').trim();
  if (!o) return '';
  const m = o.match(/^(https?:\/\/[^\/?#\s]+)/i);
  if (m) {
    o = m[1];                                              // on garde schéma + hôte (+ port)
  } else if (/^[a-z0-9*.-]+(:\d+)?$/i.test(o)) {
    o = 'https://' + o;                                    // "waxtaan.vercel.app" sans schéma
  }
  return o.toLowerCase();
}

const ORIGINES_AUTORISEES = String(process.env.CLIENT_ORIGIN || '')
  .split(/[\s,;]+/)
  .map(normaliserOrigine)
  .filter(Boolean);

const MAX_MESSAGE = 500;            // caractères par message
const FLOOD_MAX = 5;                // messages max…
const FLOOD_FENETRE_MS = 3000;      // …par fenêtre de 3 secondes
const FIND_MATCH_MIN_MS = 400;      // anti-spam du bouton "Suivant"
const BLOCAGE_MS = 24 * 60 * 60 * 1000; // un signalement bloque la paire 24 h (puis purge mémoire)
const BAN_MS = 2 * 60 * 60 * 1000;   // bannissement : 2 heures
const HIST_MAX = 30;                // derniers messages joints à un signalement
const REPRISE_MAX = 50;             // derniers messages gardés en RAM par room pour restaurer le fil
const RAPPORTS_MAX = 200;           // signalements gardés en mémoire
const RAPPORT_TTL_MS = 48 * 60 * 60 * 1000;
const RAFALE_MS = 90 * 1000;        // garde-fou : au-delà de RAFALE_MAX signalements en 90 s par la même personne…
const RAFALE_MAX = 3;
const QUARANTAINE_MS = 30 * 60 * 1000; // …les suivants attendent une confirmation dans /admin pendant 30 min
const SERIE_MAX = 3;                // 3 personnes différentes signalées d'affilée : priorité + bouton « Changer de salon »
const BAN_IP = process.env.BAN_IP === '1'; // coupé : une IP est partagée par toute une maison ou un quartier (4G). BAN_IP=1 pour bloquer aussi l'adresse
// Causerie : le nombre maximum de membres (5, 8 ou 10) se règle dans /admin → Réglages
const GROUPE_VISE = 6;              // on remplit d'abord les rooms jusqu'à 6 ; au-delà, seulement si toutes celles du thème y sont
const GROUPE_LARGE_MS = 20 * 1000;  // toujours seul après 20 s : une room d'un autre thème convient aussi
const GROUPE_SEUL_MS = 12 * 1000;   // seul depuis 12 s : déplacé vers une room active qui a de la place
const GROUPE_FLOOD_MS = 5 * 1000;   // Causerie : FLOOD_MAX messages max par fenêtre de 5 s
const TEMOINS_REQUIS = 2;           // Causerie : signalements indépendants (appareils et adresses différents) pour exclure…
const TEMOINS_GRAND = 3;            // … et 3 à partir de 7 personnes
const RECENT_MS = 5 * 60 * 1000;    // fenêtre pour retrouver la dernière personne (coupure, départ, sortie par erreur)
const SAVE_DEMANDE_MS = 60 * 1000;  // une demande de sauvegarde expire après 60 s
const ECOUTE_COMPTEURS_MS = 4000;   // salon Écoute : les compteurs des files sont diffusés au plus toutes les 4 s
const ECOUTE_SUIVANT_MAX = 3;       // salon Écoute : 3 « Suivant » d'un écoutant…
const ECOUTE_SUIVANT_FENETRE_MS = 30 * 1000; // …en moins de 30 s : pause
const ECOUTE_PAUSE_MS = 5 * 60 * 1000;       // durée de la pause anti-chasse
const ECOUTE_BLOCAGE_MS = 30 * 60 * 1000;    // rôle d'écoutant bloqué après un signalement
const SUGG_MIN = 10;                // boîte à suggestions : longueur minimale…
const SUGG_MAX = 600;               // …et maximale du texte
const SUGG_DELAI_MS = 30 * 1000;    // une suggestion toutes les 30 s par connexion
const SUGG_PAR_JOUR = 3;            // 3 suggestions par jour et par appareil (empreinte)
const SUGG_MEMOIRE_MAX = 300;       // suggestions gardées en mémoire vive
const SUGG_TTL_MS = 30 * 24 * 60 * 60 * 1000; // gardées au plus 30 jours (ou jusqu'au redémarrage du serveur)
// Réception par e-mail (API HTTPS de Resend : le SMTP est bloqué sur l'offre gratuite de Render). Actif seulement si RESEND_API_KEY est défini.
const RESEND_API_KEY = String(process.env.RESEND_API_KEY || '').trim();
const SUGGESTION_EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(process.env.SUGGESTION_EMAIL || '') ? process.env.SUGGESTION_EMAIL : 'muridologue@gmail.com';
const EMAIL_API_URL = process.env.EMAIL_API_URL || 'https://api.resend.com/emails'; // surchargeable pour les tests
const SUGGESTION_WEBHOOK_URL = /^https:\/\//.test(process.env.SUGGESTION_WEBHOOK_URL || '') ? process.env.SUGGESTION_WEBHOOK_URL : ''; // facultatif : reçois chaque suggestion sur Discord / Slack
const ADMIN_KEY = process.env.ADMIN_KEY || ''; // page /admin désactivée si absente ou trop courte (< 12 caractères)
const SEL = process.env.SALT_SECRET || crypto.randomBytes(32).toString('hex');

const THEMES = {
  conseils: ['Sur quoi aimerais-tu un avis en ce moment ?', 'Quel est le meilleur conseil qu’on t’ait donné ?', 'Une décision te fait hésiter ? Raconte.', 'Qu’aurais-tu aimé savoir à 20 ans ?', 'Comment gères-tu un désaccord en famille ?', 'Quel conseil donnerais-tu à quelqu’un qui doute de lui ?', 'Qu’est-ce qui t’aide quand la semaine est lourde ?', 'Quel projet hésites-tu à lancer ?', 'Quel défaut as-tu fini par accepter chez toi ?', 'Quel est le pire conseil qu’on t’ait donné ?', 'À quel moment as-tu eu raison de dire non ?', 'Comment sais-tu qu’il est temps d’arrêter quelque chose ?', 'Qu’est-ce que tu remets toujours à demain ?', 'Qui appelles-tu en premier quand ça va mal ?', 'Quelle dispute regrettes-tu, avec le recul ?', 'Qu’est-ce qui te rend fier de toi en ce moment ?'],
  anime: ['Quel anime conseillerais-tu à un débutant ?', 'Quel personnage de manga te ressemble le plus ?', 'Quel arc t’a le plus marqué, sans divulgâcher la fin ?', 'Quel anime t’a fait pleurer ?', 'Opening ou ending : lequel écoutes-tu en boucle ?', 'Quel personnage aurais-tu voulu être ?', 'Sous-titré ou doublé : quel est ton camp ?', 'Quel anime mérite plus de succès ?', 'Quel méchant avait raison, au fond ?', 'Quel personnage survivrait une journée à Sandaga ?', 'Quel anime t’a déçu alors que tout le monde l’adore ?', 'Naruto, One Piece ou Dragon Ball : lequel sauves-tu ?', 'Quel pouvoir choisirais-tu pour éviter les bouchons ?', 'Quelle mort de personnage ne pardonnes-tu pas ?', 'Quel anime regardes-tu en cachette ?', 'Manga papier ou scan sur téléphone ?'],
  libre: ['Quel est ton meilleur souvenir de cette année ?', 'Ataya : plutôt le premier ou le troisième verre ?', 'Quel coin du Sénégal recommandes-tu ?', 'Quel plat te rappelle ton enfance ?', 'Quelle est la dernière chose qui t’a fait rire aux éclats ?', 'Quelle habitude sénégalaise ne changerais-tu jamais ?', 'Quel conseil aimerais-tu avoir reçu plus tôt ?', 'Si tu pouvais dîner avec quelqu’un, qui serait-ce ?', 'Quelle est ta plus grosse honte en public ?', 'Tu gagnes un million aujourd’hui : première dépense ?', 'Quel talent inutile possèdes-tu ?', 'Quelle phrase ta mère répète-t-elle tout le temps ?', 'Quel mensonge d’enfance n’as-tu jamais avoué ?', 'Quelle odeur te ramène à la maison ?', 'Si ta vie était un plat, ce serait lequel ?', 'Qu’est-ce que les gens croient de toi, et qui est faux ?'],
  debats: ['Faut-il quitter son pays pour réussir ?', 'Les réseaux sociaux rapprochent-ils vraiment ?', 'Quelle mesure changerait le plus le quotidien ?', 'Réussir, est-ce gagner de l’argent ou être libre ?', 'Le téléphone nous isole-t-il ou nous connecte-t-il ?', 'Faut-il plus de place pour les jeunes en politique ?', 'Quelle tradition faut-il absolument garder ?', 'Le mariage est-il encore une priorité pour ta génération ?', 'Peut-on être ami avec son ex ?', 'Faut-il tout dire à son conjoint ?', 'Les grandes cérémonies : solidarité ou gaspillage ?', 'Une amitié peut-elle survivre à une dette ?', 'Les enfants doivent-ils soutenir leurs parents toute leur vie ?', 'Vaut-il mieux être aimé ou respecté ?', 'Qui devrait payer au premier rendez-vous ?', 'La politesse nous empêche-t-elle de dire la vérité ?'],
  culture: ['Quel fait historique t’a le plus surpris ?', 'Quel pays rêves-tu de découvrir, et pourquoi ?', 'Quel proverbe wolof te parle le plus ?', 'Quel livre t’a marqué, et pourquoi ?', 'Quelle personnalité africaine admires-tu ?', 'Quel film as-tu revu plusieurs fois ?', 'Quelle langue aimerais-tu apprendre ?', 'Quelle ville du Sénégal a le plus d’histoire selon toi ?', 'Quel mot wolof est impossible à traduire ?', 'Quel personnage historique inviterais-tu à prendre l’ataya ?', 'Quelle légende te racontait-on enfant ?', 'Quelle invention aurait dû venir de chez nous ?', 'Quel monument du Sénégal mérite plus de visiteurs ?', 'Quelle époque aimerais-tu visiter pendant une semaine ?', 'Qu’as-tu appris trop tard à l’école de la vie ?', 'Quelle idée reçue sur l’Afrique t’énerve le plus ?'],
  religion: ['Quel enseignement t’accompagne au quotidien ?', 'Comment prépares-tu les grandes fêtes ?', 'Quelle valeur spirituelle manque le plus aujourd’hui ?', 'Quel moment de recueillement te fait du bien ?', 'Quelle leçon de vie as-tu retenue de ta famille ?', 'Que signifie pour toi vivre avec sincérité ?', 'Quel conseil de sagesse t’a aidé dans une épreuve ?', 'Comment la foi t’aide-t-elle dans les moments difficiles ?', 'Quel est ton plus beau souvenir de Ramadan, de Noël ou de Magal ?', 'Comment la foi change-t-elle ta façon de pardonner ?', 'Qu’est-ce que les autres religions t’ont appris ?', 'Quel geste simple te rapproche des autres ?', 'Comment parles-tu de spiritualité avec tes amis ?', 'Quelle question te poses-tu encore ?', 'Quel lieu te donne la paix ?', 'Comment gardes-tu l’essentiel quand tout va vite ?'],
  travail: ['Quel métier rêvais-tu de faire enfant ?', 'Salariat ou indépendance : ton choix ?', 'Quel conseil pour une première recherche d’emploi ?', 'Quelle compétence veux-tu développer cette année ?', 'Travailler au pays ou à l’étranger : où te vois-tu ?', 'Quel est le meilleur conseil de carrière reçu ?', 'Quel projet professionnel te fait peur et t’attire à la fois ?', 'Quel métier mériterait plus de respect ?', 'Quelle est ta pire anecdote d’entretien ?', 'Quel collègue as-tu vraiment envie d’éviter ?', 'Accepterais-tu un travail ennuyeux mais très bien payé ?', 'Ton rêve d’enfant et ton métier : quel rapport ?', 'Quelle est la réunion la plus inutile que tu aies vécue ?', 'Comment annonces-tu que tu veux partir ?', 'Que ferais-tu si l’argent ne comptait pas ?', 'Quel mensonge écrit-on toujours sur un CV ?'],
  etudes: ['Quelle matière t’a le plus marqué ?', 'Comment tiens-tu en période d’examens ?', 'Quelle compétence l’école devrait-elle enseigner ?', 'Quelle filière conseillerais-tu aujourd’hui ?', 'Étudier au pays ou à l’étranger : ton avis ?', 'Quel professeur t’a le plus inspiré ?', 'Quelle astuce de révision marche vraiment pour toi ?', 'Quelle formation te ferait envie maintenant ?', 'Quelle excuse as-tu inventée pour un devoir non rendu ?', 'Quelle matière ne t’a jamais servi depuis ?', 'Réviser la nuit ou à l’aube ?', 'Quel surnom donnait-on à ton prof le plus sévère ?', 'L’école t’a-t-elle appris à penser ou à réciter ?', 'Que dirais-tu à toi-même le jour du bac ?', 'Quelle étude ferais-tu juste pour le plaisir ?', 'Travail de groupe : tu portes ou on te porte ?'],
  sport: ['Ton meilleur souvenir des Lions de la Teranga ?', 'Lutte ou football : que regardes-tu en premier ?', 'Quel sport pratiques-tu vraiment ?', 'Qui est ton joueur sénégalais préféré, toutes époques ?', 'Quel lutteur te fait vibrer ?', 'Quel match mémorable as-tu suivi avec des amis ?', 'Quel sport aimerais-tu voir plus au Sénégal ?', 'Quel est ton rituel avant un grand match ?', 'Quelle défaite n’as-tu toujours pas digérée ?', 'Quel joueur aurait dû gagner le Ballon d’or ?', 'Messi, Ronaldo ou un autre : tranche.', 'Quel est ton plus beau but, même en navétane ?', 'La lutte avec ou sans frappe ?', 'Quel sportif inviterais-tu à dîner ?', 'Quel commentateur te fait rire ?', 'Que donnerais-tu pour revivre la finale de la CAN 2022 ?'],
  gaming: ['Quel jeu t’a pris le plus d’heures ?', 'Mobile, console ou PC ?', 'Quel jeu devrait se dérouler à Dakar ?', 'Quel jeu te détend le plus ?', 'Quel jeu mérite d’être plus connu ?', 'Jeux en solo ou en équipe : ta préférence ?', 'Quel jeu de ton enfance te manque ?', 'Quel est ton meilleur souvenir de partie entre amis ?', 'Quel boss t’a fait jeter la manette ?', 'Contre qui n’acceptes-tu jamais de perdre ?', 'Quel jeu as-tu acheté et jamais fini ?', 'FIFA entre amis : qui triche ?', 'Quel personnage de jeu te ressemble ?', 'Quel jeu ferais-tu découvrir à tes parents ?', 'Les jeux vidéo rendent-ils plus patient ou plus nerveux ?', 'Quelle est ta pire excuse après une défaite ?'],
  musique: ['Quel morceau tourne en boucle chez toi ?', 'Mbalax, rap galsen ou autre ?', 'Quel artiste mérite plus de reconnaissance ?', 'Quelle chanson te rappelle un moment précis ?', 'Quel concert rêverais-tu de voir ?', 'Quel instrument aimerais-tu savoir jouer ?', 'Quelle musique écoutes-tu quand tu travailles ?', 'Quel artiste sénégalais te fait voyager ?', 'Quelle chanson as-tu honte d’aimer ?', 'Quel morceau mets-tu à un mariage pour remplir la piste ?', 'Quelle chanson te fait penser à quelqu’un que tu ne vois plus ?', 'Écoutes-tu d’abord les paroles ou le rythme ?', 'Quel duo impossible rêves-tu d’entendre ?', 'Quel son te met en colère dès la première note ?', 'Youssou, Baaba Maal ou Omar Pène ?', 'Quelle chanson raconterait ta vie en ce moment ?'],
  tech: ['Quelle application manque au Sénégal ?', 'Quel outil numérique t’a changé la vie ?', 'Quel projet lancerais-tu avec un petit budget ?', 'Quelle innovation africaine t’a impressionné ?', 'L’intelligence artificielle : chance ou danger pour les jeunes ?', 'Quelle application utilises-tu tous les jours ?', 'Quel métier du numérique te tente ?', 'Quel service numérique devrait être gratuit pour tous ?', 'Combien d’onglets as-tu ouverts, là, maintenant ?', 'Quelle application supprimerais-tu de la planète ?', 'L’IA va-t-elle changer ton métier ?', 'Quel bug t’a fait perdre une journée entière ?', 'Apprendre à coder : utile à tous ou à la mode ?', 'Pourrais-tu vivre un mois sans téléphone ?', 'Quelle idée d’application gardes-tu secrète ?', 'Ton pire message envoyé à la mauvaise personne ?'],
  sante: ['Quelle habitude simple t’aide à rester en forme ?', 'Comment gères-tu le stress au quotidien ?', 'Quel remède de grand-mère te réussit vraiment ?', 'Dors-tu assez, et comment améliores-tu ton sommeil ?', 'Quel sport ou activité te fait du bien ?', 'Comment prends-tu soin de ton moral ?', 'Quel plat sénégalais trouves-tu le plus équilibré ?', 'Quel conseil de bien-être donnerais-tu à un ami ?', 'Quelle est ta vraie dernière séance de sport ?', 'Quel aliment sain détestes-tu ?', 'Qu’est-ce qui te vide le plus d’énergie ?', 'Comment te reposes-tu vraiment ?', 'Marcher ou rester assis : combien de pas aujourd’hui ?', 'À qui parles-tu quand tu es fatigué moralement ?', 'Quelle petite habitude veux-tu tenir un mois ?', 'Le café : plaisir ou besoin ?'],
  business: ['Quelle activité lancerais-tu avec peu de moyens ?', 'Quel commerce marche bien dans ton quartier ?', 'Comment trouves-tu tes premiers clients ?', 'Mieux vaut-il vendre en ligne ou en boutique ?', 'Quel est ton meilleur conseil pour gérer son argent ?', 'Quel produit sénégalais mérite d’être exporté ?', 'Seul ou associé : que préfères-tu pour entreprendre ?', 'Quelle erreur de débutant faut-il éviter ?', 'Quelle est ton idée de business la plus folle ?', 'Comment réagis-tu quand un ami demande un prix d’ami ?', 'Quel client impossible n’oublieras-tu jamais ?', 'Prêter de l’argent à la famille : oui ou non ?', 'Quel métier de rue admires-tu le plus ?', 'Que ferais-tu avec 100 000 F et un mois ?', 'Vaut-il mieux échouer vite ou attendre d’être prêt ?', 'Quel commerce manque dans ta ville ?'],
  elevage: ['Quels animaux élèves-tu ou aimerais-tu élever ?', 'Comment nourris-tu ton bétail en saison sèche ?', 'Quelle race te paraît la plus rentable ?', 'Mouton de Tabaski : comment bien le choisir ?', 'Poulets de chair ou pondeuses : ton choix ?', 'Quel est le plus grand défi de l’éleveur aujourd’hui ?', 'Comment protèges-tu tes animaux des maladies ?', 'Quel conseil donnerais-tu à un jeune éleveur ?', 'Quel est le prix le plus fou entendu pour un mouton ?', 'As-tu déjà donné un prénom à un animal ?', 'Ladoum, Touabire ou Peul-peul ?', 'Quel animal a le plus sale caractère ?', 'Élever sur la terrasse : bonne ou mauvaise idée ?', 'Quelle erreur de débutant t’a coûté cher ?', 'Le métier d’éleveur attire-t-il encore les jeunes ?', 'Quel souvenir gardes-tu des animaux de ton enfance ?'],
  agriculture: ['Que cultives-tu ou aimerais-tu cultiver ?', 'Comment se passe ton hivernage cette année ?', 'Quelle culture est la plus rentable selon toi ?', 'Comment gères-tu l’eau et l’irrigation ?', 'Quel outil ou machine t’a changé la vie au champ ?', 'Quelle technique traditionnelle faut-il garder ?', 'Comment vends-tu ta récolte ?', 'Quel conseil donnerais-tu à un jeune qui veut se lancer ?', 'Quel légume est impossible à réussir chez toi ?', 'Aurais-tu envie de quitter la ville pour cultiver ?', 'Mil, riz ou maïs : que devrait-on manger plus ?', 'Quelle odeur de la terre préfères-tu ?', 'Que peut-on faire pousser sur un balcon ?', 'Peut-on vraiment vivre de la terre aujourd’hui ?', 'Quel fruit d’ici mérite d’être connu partout ?', 'Quel conseil de grand-père marche encore ?'],
  etranger: ['Dans quel pays vis-tu, et depuis quand ?', 'Qu’est-ce qui te manque le plus du Sénégal ?', 'Quel plat sénégalais cuisines-tu là-bas ?', 'Quelle a été ta plus grande surprise en arrivant ?', 'Comment gardes-tu le lien avec la famille ?', 'Quel conseil donnerais-tu à quelqu’un qui veut partir ?', 'Comptes-tu rentrer un jour au pays ?', 'Quelle différence de mentalité t’a le plus marqué ?', 'Quel malentendu drôle as-tu vécu en arrivant ?', 'Qu’as-tu emporté dans ta valise d’inutile ?', 'Combien de kilos de thiakry dans ta dernière valise ?', 'Te sens-tu d’ici, de là-bas ou des deux ?', 'Qu’est-ce que la famille ne comprend pas de ta vie là-bas ?', 'Quel est le pire hiver que tu aies connu ?', 'Rentrer : rêve, projet ou peur ?', 'Quelle habitude d’ailleurs as-tu adoptée ?'],
  films: ['Quel film peux-tu revoir dix fois ?', 'Quel film t’a fait pleurer sans que tu l’avoues ?', 'Quelle fin de film changerais-tu ?', 'Quel film t’a fait dormir alors que tout le monde l’adore ?', 'Quel acteur jouerait ta vie ?', 'Quelle réplique cites-tu tout le temps ?', 'Quel film sénégalais conseillerais-tu à un étranger ?', 'Regarder un film au téléphone : crime ou pratique ?', 'Quel méchant préfères-tu au héros ?', 'Quel film t’a fait changer d’avis sur quelque chose ?', 'Film d’horreur : seul dans le noir ou jamais ?', 'Quelle histoire de ton quartier mériterait un film ?', 'Le livre est-il toujours meilleur que le film ?', 'Quelle série as-tu regrettée de commencer ?', 'Version française ou version originale ?', 'Qui parle pendant le film chez toi ?'],
  livres: ['Quel livre t’a empêché de dormir ?', 'Quel livre as-tu fait semblant d’avoir lu ?', 'Quel personnage de roman aimerais-tu rencontrer ?', 'Quel livre lu à l’école as-tu fini par aimer ?', 'Papier, téléphone ou audio ?', 'Quel livre offrirais-tu à quelqu’un qui ne lit jamais ?', '« Une si longue lettre » : que t’en reste-t-il ?', 'Quelle première phrase t’a marqué ?', 'Quel livre a changé ta façon de voir la famille ?', 'Abandonnes-tu un livre ennuyeux ou vas-tu au bout ?', 'Quel auteur africain faut-il lire en premier ?', 'Si tu écrivais un livre, quel en serait le titre ?', 'Quel livre relis-tu quand ça ne va pas ?', 'Prêter un livre : le revoit-on un jour ?', 'Lire en wolof ou en pulaar : as-tu essayé ?', 'Quel livre mériterait un film ?'],
  kdrama: ['Quel K-drama t’a fait passer une nuit blanche ?', 'Second rôle ou rôle principal : pour qui craques-tu ?', 'Quel K-drama conseillerais-tu à un débutant ?', 'Quelle fin t’a mis en colère ?', 'Quel plat coréen as-tu voulu goûter à cause d’une série ?', 'Quelle scène sous la pluie n’oublieras-tu jamais ?', 'Quel personnage a la pire belle-mère ?', 'Combien de mots coréens connais-tu grâce aux séries ?', 'Romance, thriller ou historique ?', 'Quelle musique de série écoutes-tu encore ?', 'Un K-drama tourné à Dakar : raconte l’histoire.', 'Quel couple aurait dû finir ensemble ?', 'Seize épisodes : trop long ou trop court ?', 'Quel méchant de K-drama t’a vraiment fait peur ?', 'Sous-titres ou doublage ?', 'Qui t’a fait découvrir les K-dramas ?']
};

/* ------------------------------------------------------------
 * Modération : blocage du message seulement (aucun bannissement)
 * ------------------------------------------------------------ */
const SUBSTITUTIONS = { '@': 'a', '4': 'a', '3': 'e', '0': 'o', '1': 'i', '$': 's', '5': 's' };

function normaliserModeration(texte) {
  return String(texte)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[@43015$]/g, (c) => SUBSTITUTIONS[c])
    .replace(/[^a-z]+/g, ' ')
    .replace(/\b(?:[a-z] ){2,}[a-z]\b/g, (m) => m.replace(/ /g, '')) // "s e x e" -> "sexe"
    .replace(/(.)\1+/g, '$1')                                         // "khourrr" -> "khour"
    .trim();
}

/* --- Seules expressions ciblées : non transmises au destinataire, sans alerte, sans compteur ni sanction.
 *
 * Le texte passe d'abord par normaliserModeration : minuscules, sans accents, ponctuation retirée,
 * lettres espacées recollées, répétitions réduites (« Khooouur !! » -> « khour », « homme » -> « home »). --- */
const EXPRESSIONS_MASQUEES = [
  /\b(h (ou|wala) f|f (ou|wala) h)\b/,                        // « H ou F »
  /^(h ?f|f ?h)$/,                                             // « h/f », « HF ? » envoyé seul
  /^((tu es|t es|es tu) )?((un|une) )?(home ou (une )?feme|feme ou (un )?home)$/, // la question seule
  /\blo ?yor\b/,                                              // « lo yor »
  /\bplan ?(de )?(q|cul)\b/,                                   // « plan de Q »
  /\b(kh|x)our\b/,                                            // « khour »
  /\b(mec ou meuf|meuf ou mec)\b/,
  /\b(h (o|or|wla|oubien|ou bien) f|f (o|or|wla|oubien|ou bien) h)\b/ // « h oubien f », « h or f »
];
/* Variantes de la même question (« slt h/f ? », « cc fille ou garçon ? », « goor wala jigen ? ») : masquées seulement
 * si le message ne contient rien d'autre qu'une salutation. « Un homme ou une femme peut réussir » passe. */
const MOTS_AUTOUR = new Set(('salut slt slm salam salamalekum salamaleikum salamalaikum aleikum alaikum malekum cc coucou bonsoir bsr bjr bonjour hey hi hello yo wa aw ay eh oh ' +
  'stp svp plait sil te vous plz toi t tu es etes c cest ce ca va cava dis moi nga ngay yow la mon ami amie bro frere asc nanga def na alors donc deja dabord juste').split(' '));
const HOMME = '(?:un |une )?(?:h|m|g|home|garcon|gars|gar|mec|male|gor|boy)';
const FEMME = '(?:un |une )?(?:f|feme|file|fil|meuf|nana|femele|jigen|jiguen|djigen|djiguen|girl)';
const LIEN_HF = '(?: (?:ou|o|or|wala|wla|oubien|ou bien))? ';
const QUESTION_HF = new RegExp('^(?:(?:' + HOMME + LIEN_HF + FEMME + ')|(?:' + FEMME + LIEN_HF + HOMME + ')|h(?:ou|o)?f|f(?:ou|o)?h)$');
function contenuInterdit(texte) {
  const simple = normaliserModeration(texte);
  if (EXPRESSIONS_MASQUEES.some((r) => r.test(simple)) || tableau.expressionAjoutee(simple)) return true;
  if (simple.length > 80) return false;
  return QUESTION_HF.test(simple.replace(/\bet (?=toi|vous)/, '').split(' ').filter((m) => !MOTS_AUTOUR.has(m)).join(' '));
}

/* --- Numéros de téléphone, liens et réseaux sociaux --- */
const CHIFFRES = {
  zero: '0', un: '1', deux: '2', trois: '3', quatre: '4', cinq: '5', six: '6', sept: '7', huit: '8', neuf: '9',
  dix: '10', onze: '11', douze: '12', treize: '13', quatorze: '14', quinze: '15', seize: '16', vingt: '20',
  trente: '30', quarante: '40', cinquante: '50', soixante: '60', cent: '100',
  tus: '0', benn: '1', naar: '2', nett: '3', nent: '4', juroom: '5', fukk: '10'
};
const MOTS_CHIFFRES = new RegExp('\\b(' + Object.keys(CHIFFRES).join('|') + ')\\b', 'g');
const LIENS = /https?|www\.|wa\.me|t\.me|instagram|\binsta\b|snap(chat)?\b|tik\s*tok|facebook|\bwhats\s*app|telegram|[a-z0-9-]\s*(\.|\bpoint\b|\bdot\b)(com|sn|net|org|io|me|fr)\b|(^|\s)@[a-z0-9_.]{2,}/;

function sansAccents(texte) {
  return String(texte).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

const CONTACTS_APRES = 5; // en 1-à-1, contacts autorisés quand chacun des deux a envoyé 5 messages (jamais en Causerie ni dans Confessions)
/** Date, suite d'années ou suite de montants ronds : ce n'est pas un numéro de téléphone. */
const PAS_UN_NUMERO = /^(\d{1,2}[\s./-]+\d{1,2}[\s./-]+(19|20)\d\d|(19|20)\d\d([\s,./-]+(19|20)\d\d)+|\d{1,3}[05]00([\s,/-]+\d{1,3}[05]00)+)$/;
function contientContact(texte, user) {
  const brut = sansAccents(texte).replace(/(https?:\/\/)?(www\.)?\bwaxtaan\.net\/?(?=[\s,.!?)]|$)/g, ' '); // notre propre site est permis
  if (LIENS.test(brut)) return true;
  if (/\b(sept (sept|huit|six|zero|cinq)|trois trois)\b/.test(brut)) return true;
  const chiffres = brut.replace(/-/g, ' ').replace(MOTS_CHIFFRES, (m) => CHIFFRES[m]);
  if (/(\+|00)\s*221/.test(chiffres)) return true;
  const suites = chiffres.match(/\d(?:[\s.,_\-/()*]*\d)*/g) || [];
  if (suites.some((x) => x.replace(/\D/g, '').length >= 7 && !PAS_UN_NUMERO.test(x))) return true;
  if (PAS_UN_NUMERO.test(chiffres.trim())) return false;
  // Numéro découpé en plusieurs messages faits uniquement de chiffres
  if (/^[\d\s.,_\-/()+*]+$/.test(chiffres)) {
    user.suite += chiffres.replace(/\D/g, '');
    return user.suite.length >= 7;
  }
  user.suite = '';
  return false;
}

/* Blocages et bannissements : en mémoire vive, remis à zéro au redémarrage. */
const blockedPairs = new Map(); // paire d'empreintes -> fin du blocage
const recents = new Map();   // jeton -> { avec, theme, fin, propose, historique } : dernière discussion terminée, retrouvable 5 min avec ses messages (RAM)
const reprises = new Map();  // jeton de la personne sollicitée -> { de, exp } : demande de reprise en attente
const paire = (a, b) => [a, b].sort().join(':');
function pairBloquee(cle) {
  const fin = blockedPairs.get(cle);
  if (!fin) return false;
  if (fin <= Date.now()) { blockedPairs.delete(cle); return false; }
  return true;
}

/* ------------------------------------------------------------
 * 2. Serveur Express + Socket.io
 * ---------------------------------------------------------- */
const originesRefuseesVues = new Set();

/** Vérifie si l'origine de la page (Vercel) est autorisée à parler à ce serveur. */
function origineAutorisee(origine) {
  // Pas d'en-tête Origin (curl, sondes de santé…) : on laisse passer
  if (!origine) return true;
  const propre = normaliserOrigine(origine);

  // Développement local : tout localhost / 127.0.0.1, quel que soit le port
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(propre)) return true;

  const ok = ORIGINES_AUTORISEES.some((modele) => {
    if (!modele.includes('*')) return modele === propre;
    const regex = new RegExp(
      '^' + modele.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[a-z0-9-]+') + '$'
    );
    return regex.test(propre);
  });

  // Un refus de handshake WebSocket apparaît côté navigateur comme une erreur 400 :
  // on l'écrit dans les journaux Render (une seule fois par origine) pour le diagnostiquer.
  if (!ok && !originesRefuseesVues.has(propre)) {
    originesRefuseesVues.add(propre);
    console.warn(`[waxtaan] Origine REFUSÉE : ${propre} → ajoute-la à CLIENT_ORIGIN sur Render.`);
  }
  return ok;
}

const corsOptions = {
  origin: (origine, callback) => callback(null, origineAutorisee(origine)),
  methods: ['GET', 'POST']
};

const app = express();
app.disable('x-powered-by');
const server = http.createServer(app);
const io = new Server(server, {
  cors: corsOptions,
  // WebSocket pur : pas de requêtes HTTP de polling, donc beaucoup moins de mémoire par client.
  transports: ['websocket'],
  allowUpgrades: false,
  perMessageDeflate: false,   // pas de compression par socket (RAM et CPU à 1 000+ connectés)
  httpCompression: false,
  allowEIO3: true,            // accepte aussi les anciens clients Socket.io (protocole v3)
  connectTimeout: 45000,      // laisse le temps au premier échange après un réveil
  // Le CORS ne protège pas le WebSocket : on vérifie aussi l'origine à la main.
  allowRequest: (req, callback) => {
    callback(null, origineAutorisee(req.headers.origin));
  },
  maxHttpBufferSize: 4096,     // 4 Ko max par paquet : suffisant pour 500 caractères
  pingInterval: 25000,
  pingTimeout: 90000           // 90 s : survit aux micro-coupures 4G
});

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

// Plus de fichiers statiques ici : la page est servie par Vercel.
app.get('/', (req, res) => res.type('text').send('Waxtaan : serveur Socket.io en ligne.'));
app.get('/health', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.json({ ok: true, enLigne: enLigne() });
});

/* ------------------------------------------------------------
 * 3. État en mémoire vive
 * ---------------------------------------------------------- */
/**
 * users : Map<socketId, {
 *   id, socket, salon, partner,
 *   horodatages: number[], dernierFind, dernierReport, signalements
 * }>
 */
const users = new Map();
/** File d'attente : tableau d'identifiants de sockets, par ordre d'arrivée. */
let file = [];
/** Salon « Écoute & Bienveillance » : deux files séparées, en mémoire vive uniquement (identifiants de sessions). */
let queue_ecoute_speaker = [];
let queue_ecoute_listener = [];

/* ------------------------------------------------------------
 * 4. Utilitaires
 * ---------------------------------------------------------- */
/** Échappement HTML strict (côté serveur). */
function echapperHtml(texte) {
  return String(texte)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Retire les caractères de contrôle (sauf retour à la ligne) et normalise. */
function nettoyerTexte(brut) {
  return String(brut)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const banqueQuiz = require('./quiz'); // banques par domaine (data/quiz/<domaine>.json), chargées à la demande

/* --- Quiz à deux : 50 questions ou plus par thème ---
 * Chaque question : [intitulé, bonne réponse, mauvaise 1, mauvaise 2].
 * La bonne réponse est toujours en première position dans la banque (les choix sont mélangés à l'envoi).
 * Le quiz pioche uniquement dans le thème de la salle, sans jamais répéter une question dans une même discussion. */
const QUIZ_PAR_THEME = {
  libre: [
    ['Quelle est la capitale du Sénégal ?', 'Dakar', 'Thiès', 'Saint-Louis'],
    ['Quel jour fête-t-on l’indépendance du Sénégal ?', '4 avril', '20 août', '1er janvier'],
    ['Qui fut le premier président du Sénégal ?', 'Léopold Sédar Senghor', 'Abdou Diouf', 'Mamadou Dia'],
    ['Qui a fondé le mouridisme ?', 'Cheikh Ahmadou Bamba', 'El Hadj Malick Sy', 'El Hadj Oumar Tall'],
    ['Dans quelle ville se tient le Grand Magal ?', 'Touba', 'Tivaouane', 'Kaolack'],
    ['Quelle île est un lieu de mémoire de la traite négrière ?', 'Gorée', 'Ngor', 'Carabane'],
    ['Quel est l’autre nom du lac Rose ?', 'Lac Retba', 'Lac de Guiers', 'Lac Tanma'],
    ['Quelle ville est célèbre pour le pont Faidherbe ?', 'Saint-Louis', 'Ziguinchor', 'Thiès'],
    ['Dans quel pays se jouait la CAN remportée par le Sénégal en 2022 ?', 'Cameroun', 'Égypte', 'Gabon'],
    ['Le parc du Djoudj est surtout connu pour ses...', 'Oiseaux', 'Éléphants', 'Gorilles'],
    ['Quel fleuve sépare le Sénégal de la Mauritanie ?', 'Sénégal', 'Gambie', 'Casamance'],
    ['Qui a écrit « Une si longue lettre » ?', 'Mariama Bâ', 'Aminata Sow Fall', 'Ken Bugul'],
    ['Quelle ville est connue pour le Gamou des tidjanes ?', 'Tivaouane', 'Touba', 'Mbour'],
    ['Quelle est la monnaie utilisée au Sénégal ?', 'Franc CFA', 'Dalasi', 'Cedi'],
    ['Quel plat est préparé avec du poulet, des oignons et du citron ?', 'Yassa', 'Thieboudienne', 'Soupou kandia'],
    ['Quelle boisson est faite à partir de fleurs d’hibiscus ?', 'Bissap', 'Gnamakoudji', 'Bouye'],
    ['Comment appelle-t-on le thé vert préparé en trois services ?', 'Ataya', 'Kinkéliba', 'Café Touba'],
    ['Quelle langue nationale est la plus parlée au Sénégal ?', 'Wolof', 'Pulaar', 'Sérère'],
    ['Quelle est la langue officielle du Sénégal ?', 'Français', 'Wolof', 'Anglais'],
    ['Quel sport est considéré comme le sport national du Sénégal ?', 'La lutte', 'Le football', 'Le basket'],
    ['Quel pays est presque enclavé dans le Sénégal ?', 'La Gambie', 'La Guinée-Bissau', 'La Mauritanie'],
    ['Combien de régions compte le Sénégal ?', '14', '10', '12'],
    ['Ziguinchor est la grande ville de quelle région naturelle ?', 'La Casamance', 'Le Sine-Saloum', 'Le Fouta'],
    ['Dans quelle ville se trouve le Monument de la Renaissance africaine ?', 'Dakar', 'Thiès', 'Touba'],
    ['Quel animal est le symbole de l’équipe nationale de football du Sénégal ?', 'Le lion', 'Le léopard', 'L’éléphant'],
    ['De quelle couleur est l’étoile du drapeau du Sénégal ?', 'Verte', 'Rouge', 'Jaune'],
    ['Quel arbre géant est un symbole du paysage sénégalais ?', 'Le baobab', 'L’eucalyptus', 'Le sapin'],
    ['Dans quelle ville se tient le festival Saint-Louis Jazz ?', 'Saint-Louis', 'Dakar', 'Mbour'],
    ['Quelle fête musulmane est appelée Tabaski au Sénégal ?', 'L’Aïd el-Kébir', 'L’Aïd el-Fitr', 'Le Mawlid'],
    ['Comment appelle-t-on la fête de fin du Ramadan au Sénégal ?', 'Korité', 'Tabaski', 'Gamou'],
    ['Que signifie le mot wolof « teranga » ?', 'L’hospitalité', 'Le thé', 'Une danse'],
    ['Sur quelle presqu’île est située Dakar ?', 'La presqu’île du Cap-Vert', 'La Petite Côte', 'Le delta du Saloum'],
    ['Quel point est le plus à l’ouest de l’Afrique continentale ?', 'La pointe des Almadies', 'Cap Skirring', 'La pointe de Sangomar'],
    ['Quelle station balnéaire est située en Casamance ?', 'Cap Skirring', 'Saly', 'Popenguine'],
    ['Saly se trouve près de quelle ville ?', 'Mbour', 'Thiès', 'Kaolack'],
    ['Quel est l’indicatif téléphonique du Sénégal ?', '+221', '+225', '+223'],
    ['Quel océan borde le Sénégal ?', 'L’océan Atlantique', 'L’océan Indien', 'L’océan Pacifique'],
    ['Quel train express régional relie Dakar à Diamniadio ?', 'Le TER', 'Le Petit Train bleu', 'Le Dakar-Niger'],
    ['Comment s’appelle l’aéroport international situé à Diass ?', 'Blaise Diagne', 'Léopold Sédar Senghor', 'Abdou Diouf'],
    ['Quelle université de Dakar porte le nom d’un célèbre historien et égyptologue ?', 'Cheikh Anta Diop', 'Gaston Berger', 'Assane Seck'],
    ['Qui a écrit « L’Aventure ambiguë » ?', 'Cheikh Hamidou Kane', 'Ousmane Sembène', 'Birago Diop'],
    ['Quel cinéaste est surnommé le père du cinéma africain ?', 'Ousmane Sembène', 'Djibril Diop Mambéty', 'Mahama Johnson Traoré'],
    ['Quel film de Mati Diop a reçu le Grand Prix à Cannes en 2019 ?', 'Atlantique', 'Touki Bouki', 'Hyènes'],
    ['Quel est le nom wolof de la lutte sénégalaise ?', 'Laamb', 'Mbalax', 'Ndëpp'],
    ['Quel tambour est emblématique des fêtes sénégalaises ?', 'Le sabar', 'Le djembé', 'Le balafon'],
    ['Qui a écrit « Le Ventre de l’Atlantique » ?', 'Fatou Diome', 'Mariama Bâ', 'Aminata Sow Fall'],
    ['Quel plat est considéré comme le plat national du Sénégal ?', 'Le thieboudienne', 'Le mafé', 'Le yassa'],
    ['Quel plat est un ragoût à base de pâte d’arachide ?', 'Le mafé', 'Le thiéré', 'Le yassa'],
    ['Quelle céréale est à la base du thiéré ?', 'Le mil', 'Le riz', 'Le maïs'],
    ['Avec quel fruit prépare-t-on le jus de bouye ?', 'Le fruit du baobab', 'La mangue', 'Le tamarin'],
    ['Quel est le nom du jus de gingembre très populaire au Sénégal ?', 'Gnamakoudji', 'Bissap', 'Ditax'],
    ['Qui a écrit les paroles de l’hymne national du Sénégal ?', 'Léopold Sédar Senghor', 'Cheikh Anta Diop', 'Birago Diop']
  ],
  anime: [
    ['Qui est l’auteur du manga One Piece ?', 'Eiichiro Oda', 'Masashi Kishimoto', 'Akira Toriyama'],
    ['Quel est le rêve de Luffy dans One Piece ?', 'Devenir le Roi des pirates', 'Trouver All Blue', 'Devenir le meilleur épéiste du monde'],
    ['Quelle est la fonction de Nami dans l’équipage de Luffy ?', 'Navigatrice', 'Médecin', 'Archéologue'],
    ['Quel est le rôle de Sanji à bord du navire de Luffy ?', 'Cuisinier', 'Médecin', 'Navigateur'],
    ['Quel est le nom du village du ninja Naruto ?', 'Konoha', 'Suna', 'Kiri'],
    ['Qui est l’auteur de Naruto ?', 'Masashi Kishimoto', 'Tite Kubo', 'Hajime Isayama'],
    ['Qui est le sensei de l’équipe 7 dans Naruto ?', 'Kakashi Hatake', 'Jiraiya', 'Iruka Umino'],
    ['Quel démon est scellé en Naruto ?', 'Kyubi, le renard à neuf queues', 'Shukaku', 'Gyuki'],
    ['Qui est l’auteur de Dragon Ball ?', 'Akira Toriyama', 'Eiichiro Oda', 'Hiromu Arakawa'],
    ['Quel est le nom saiyan de Son Goku ?', 'Kakarot', 'Vegeta', 'Raditz'],
    ['Quelle technique est la signature de Goku ?', 'Le Kamehameha', 'Le Final Flash', 'Le Galick Gun'],
    ['Qui est le prince des Saiyans ?', 'Vegeta', 'Piccolo', 'Trunks'],
    ['Combien de Dragon Balls faut-il réunir pour invoquer Shenron ?', '7', '5', '9'],
    ['Qui est l’auteur de L’Attaque des Titans ?', 'Hajime Isayama', 'Tsugumi Ohba', 'Yoshihiro Togashi'],
    ['Comment s’appelle le héros de L’Attaque des Titans ?', 'Eren Jäger', 'Armin Arlert', 'Jean Kirstein'],
    ['Quel soldat est surnommé le plus fort de l’humanité dans L’Attaque des Titans ?', 'Livaï Ackerman', 'Erwin Smith', 'Reiner Braun'],
    ['Comment s’appelle le dieu de la mort qui suit Light dans Death Note ?', 'Ryuk', 'Rem', 'Gelus'],
    ['Quel est le nom de code du détective qui traque Kira dans Death Note ?', 'L', 'Near', 'Mello'],
    ['Comment s’appellent les frères héros de Fullmetal Alchemist ?', 'Edward et Alphonse Elric', 'Roy et Riza', 'Scar et Envy'],
    ['Quel réalisateur a cofondé le studio Ghibli et réalisé Le Voyage de Chihiro ?', 'Hayao Miyazaki', 'Makoto Shinkai', 'Mamoru Hosoda'],
    ['Quel film de Makoto Shinkai est sorti en 2016 ?', 'Your Name', 'Les Enfants du temps', 'Suzume'],
    ['Quel film de Miyazaki met en scène une jeune sorcière livreuse ?', 'Kiki la petite sorcière', 'Ponyo sur la falaise', 'Arrietty'],
    ['Dans quel film Chihiro travaille-t-elle dans des bains pour les esprits ?', 'Le Voyage de Chihiro', 'Princesse Mononoké', 'Le Château ambulant'],
    ['Quel est le numéro de Pikachu dans le Pokédex national ?', '25', '1', '150'],
    ['Comment s’appelle le héros de l’anime Pokémon en version française ?', 'Sacha', 'Pierre', 'Ondine'],
    ['Comment s’appelle le héros de My Hero Academia ?', 'Izuku Midoriya', 'Katsuki Bakugo', 'Shoto Todoroki'],
    ['Comment s’appelle le héros de Demon Slayer ?', 'Tanjiro Kamado', 'Zenitsu Agatsuma', 'Inosuke Hashibira'],
    ['Comment s’appelle la sœur de Tanjiro, transformée en démon ?', 'Nezuko', 'Shinobu', 'Kanao'],
    ['Qui est l’auteur de Bleach ?', 'Tite Kubo', 'Kohei Horikoshi', 'Gege Akutami'],
    ['Comment s’appelle le roi des fléaux dans Jujutsu Kaisen ?', 'Sukuna', 'Mahito', 'Geto'],
    ['Quel est le prénom du héros de Hunter x Hunter ?', 'Gon', 'Kurapika', 'Leorio'],
    ['Comment s’appelle le meilleur ami de Gon dans Hunter x Hunter ?', 'Killua Zoldyck', 'Kurapika', 'Hisoka'],
    ['Qui est l’auteur du manga Sailor Moon ?', 'Naoko Takeuchi', 'Rumiko Takahashi', 'Hiromu Arakawa'],
    ['Quel mecha est piloté par Shinji Ikari dans Evangelion ?', 'L’Eva-01', 'Le RX-78-2', 'Gurren Lagann'],
    ['Comment s’appelle le héros de One Punch Man ?', 'Saitama', 'Genos', 'Garou'],
    ['Comment s’appelle le cyborg disciple de Saitama ?', 'Genos', 'Sonic le Sonique', 'Tatsumaki'],
    ['Quel sport est au cœur de Haikyu !! ?', 'Le volley-ball', 'Le basket-ball', 'Le tennis'],
    ['Quel sport est au cœur de Slam Dunk ?', 'Le basket-ball', 'Le baseball', 'Le football'],
    ['Quel est le titre français de Captain Tsubasa ?', 'Olive et Tom', 'Goal Fever', 'Les Mystérieuses Cités d’or'],
    ['Quel est le titre français de Saint Seiya ?', 'Les Chevaliers du Zodiaque', 'Ken le survivant', 'Dragon Ball Z'],
    ['Quel est le titre français de Hokuto no Ken ?', 'Ken le survivant', 'Cobra', 'Dr Slump'],
    ['Qui est surnommé le dieu du manga et a créé Astro Boy ?', 'Osamu Tezuka', 'Leiji Matsumoto', 'Go Nagai'],
    ['Quel est le titre français de UFO Robo Grendizer ?', 'Goldorak', 'Albator', 'Capitaine Flam'],
    ['Quel pirate de l’espace a été créé par Leiji Matsumoto ?', 'Albator', 'Goldorak', 'Capitaine Flam'],
    ['Comment appelle-t-on une bande dessinée japonaise ?', 'Un manga', 'Un anime', 'Un cosplay'],
    ['Que désigne le mot « cosplay » ?', 'Se déguiser en personnage', 'Un magazine de manga', 'Un style de dessin'],
    ['Dans quel sens lit-on traditionnellement un manga ?', 'De droite à gauche', 'De gauche à droite', 'De bas en haut'],
    ['Comment appelle-t-on un manga destiné surtout aux jeunes garçons ?', 'Shonen', 'Seinen', 'Shojo'],
    ['Comment appelle-t-on un manga destiné surtout aux jeunes filles ?', 'Shojo', 'Shonen', 'Seinen'],
    ['Quel éditeur publie le magazine Weekly Shonen Jump ?', 'Shueisha', 'Kodansha', 'Square Enix'],
    ['Comment s’appelle la petite télépathe de Spy x Family ?', 'Anya', 'Yor', 'Becky'],
    ['Quel est le nom de code de Loid Forger dans Spy x Family ?', 'Twilight', 'Fox', 'Eagle']
  ],
  debats: [
    ['En quelle année l’ONU a-t-elle été fondée ?', '1945', '1919', '1960'],
    ['Dans quelle ville se trouve le siège principal de l’ONU ?', 'New York', 'Genève', 'Paris'],
    ['En quelle année a été adoptée la Déclaration universelle des droits de l’homme ?', '1948', '1789', '1965'],
    ['Combien de membres permanents compte le Conseil de sécurité de l’ONU ?', '5', '3', '7'],
    ['Quelle organisation a remplacé l’OUA en 2002 ?', 'L’Union africaine', 'La CEDEAO', 'L’Union du Maghreb arabe'],
    ['Dans quelle ville se trouve le siège de l’Union africaine ?', 'Addis-Abeba', 'Dakar', 'Nairobi'],
    ['Dans quelle ville se trouve le siège de la CEDEAO ?', 'Abuja', 'Dakar', 'Accra'],
    ['Dans quelle ville se trouve le siège de la BCEAO ?', 'Dakar', 'Abidjan', 'Lomé'],
    ['Quel est l’âge minimum pour voter au Sénégal ?', '18 ans', '21 ans', '16 ans'],
    ['Quelle est la durée du mandat présidentiel au Sénégal depuis 2016 ?', '5 ans', '7 ans', '4 ans'],
    ['Comment s’appelle le parlement du Sénégal ?', 'L’Assemblée nationale', 'Le Sénat', 'Le Conseil constitutionnel'],
    ['Combien de députés siègent à l’Assemblée nationale du Sénégal ?', '165', '150', '120'],
    ['En quelle année a eu lieu la première alternance démocratique au Sénégal ?', '2000', '1990', '2012'],
    ['Quelle est la devise du Sénégal ?', 'Un Peuple, Un But, Une Foi', 'Unité, Travail, Progrès', 'Liberté, Égalité, Fraternité'],
    ['Quel mouvement citoyen sénégalais est né en 2011 ?', 'Y’en a marre', 'Set Setal', 'Le Balai citoyen'],
    ['Quel ancien président sénégalais a dirigé l’Organisation internationale de la Francophonie ?', 'Abdou Diouf', 'Abdoulaye Wade', 'Léopold Sédar Senghor'],
    ['Que signifie l’acronyme ONG ?', 'Organisation non gouvernementale', 'Organisation nationale générale', 'Office national de gestion'],
    ['Que signifie l’acronyme PIB ?', 'Produit intérieur brut', 'Prix intérieur brut', 'Produit international brut'],
    ['Comment appelle-t-on la hausse générale et durable des prix ?', 'L’inflation', 'La déflation', 'La récession'],
    ['Comment appelle-t-on le droit de vote pour tous les citoyens adultes ?', 'Le suffrage universel', 'Le suffrage censitaire', 'L’abstention'],
    ['Comment appelle-t-on le fait de ne pas voter ?', 'L’abstention', 'L’absentéisme', 'L’abdication'],
    ['Quel principe sépare l’État et les religions ?', 'La laïcité', 'Le fédéralisme', 'Le mercantilisme'],
    ['Quel texte fonde l’organisation d’un État ?', 'La Constitution', 'Le Code pénal', 'Un traité commercial'],
    ['Quelle institution regroupe les experts du climat de l’ONU ?', 'Le GIEC', 'L’UNESCO', 'L’OMC'],
    ['Quel accord international de 2015 vise à limiter le réchauffement climatique ?', 'L’Accord de Paris', 'Le Protocole de Kyoto', 'L’Accord de Montréal'],
    ['Quel est le principal gaz à effet de serre émis par les activités humaines ?', 'Le dioxyde de carbone', 'L’oxygène', 'L’azote'],
    ['Quelle part de la surface de la Terre est couverte d’eau ?', 'Environ 70 %', 'Environ 50 %', 'Environ 90 %'],
    ['Quelle est la population mondiale actuelle ?', 'Plus de 8 milliards', 'Environ 6 milliards', 'Plus de 10 milliards'],
    ['Quel est le pays le plus peuplé d’Afrique ?', 'Le Nigeria', 'L’Éthiopie', 'L’Égypte'],
    ['Quel est le pays le plus peuplé du monde ?', 'L’Inde', 'La Chine', 'Les États-Unis'],
    ['Qui a reçu le prix Nobel de la paix en 2014 pour son combat pour l’éducation des filles ?', 'Malala Yousafzai', 'Wangari Maathai', 'Ellen Johnson Sirleaf'],
    ['Quelle Africaine a reçu le prix Nobel de la paix en 2004 pour son action environnementale ?', 'Wangari Maathai', 'Ellen Johnson Sirleaf', 'Leymah Gbowee'],
    ['Qui est devenu président d’Afrique du Sud en 1994 après la fin de l’apartheid ?', 'Nelson Mandela', 'Desmond Tutu', 'Thabo Mbeki'],
    ['Comment s’appelait le régime de ségrégation raciale en Afrique du Sud ?', 'L’apartheid', 'La négritude', 'Le panafricanisme'],
    ['Qui fut le premier président du Ghana indépendant et un père du panafricanisme ?', 'Kwame Nkrumah', 'Julius Nyerere', 'Sékou Touré'],
    ['Combien y a-t-il d’Objectifs de développement durable (ODD) ?', '17', '10', '12'],
    ['Quelle organisation internationale s’occupe de la santé mondiale ?', 'L’OMS', 'Le FMI', 'L’UNESCO'],
    ['Dans quelle ville se trouve le siège du FMI ?', 'Washington', 'Genève', 'Londres'],
    ['Quelle institution régule le commerce international ?', 'L’OMC', 'La Banque mondiale', 'L’OCDE'],
    ['Quelle juridiction internationale juge les crimes de guerre et contre l’humanité ?', 'La Cour pénale internationale', 'L’OMC', 'Interpol'],
    ['Dans quelle ville siège la Cour internationale de justice ?', 'La Haye', 'Genève', 'Bruxelles'],
    ['Que signifie RSE dans le monde de l’entreprise ?', 'Responsabilité sociétale des entreprises', 'Revenu salarial effectif', 'Réseau social étudiant'],
    ['Quelle journée internationale célèbre-t-on le 8 mars ?', 'Les droits des femmes', 'Le travail', 'L’environnement'],
    ['En quelle année la France a-t-elle aboli définitivement l’esclavage dans ses colonies ?', '1848', '1789', '1905'],
    ['En quelle année le Sénégal a-t-il adopté la loi sur la parité dans les fonctions électives ?', '2010', '2000', '2016'],
    ['Quel est le sigle de l’Union économique et monétaire ouest-africaine ?', 'UEMOA', 'CEMAC', 'SADC'],
    ['Quelle monnaie est partagée par les pays de l’UEMOA ?', 'Le franc CFA (XOF)', 'Le naira', 'Le cedi'],
    ['Que désigne un référendum ?', 'Un vote direct des citoyens sur une question', 'Une élection de députés', 'Un recensement'],
    ['Quel droit permet à des travailleurs de cesser collectivement le travail pour revendiquer ?', 'Le droit de grève', 'Le droit d’asile', 'Le droit de réserve'],
    ['Quel droit protège une personne persécutée dans son pays en l’accueillant dans un autre ?', 'Le droit d’asile', 'Le droit de grève', 'Le droit de réserve'],
    ['Qu’appelle-t-on la diaspora ?', 'Les personnes d’un pays qui vivent à l’étranger', 'Les habitants d’une capitale', 'Un parti politique'],
    ['Que désigne le mot « corruption » ?', 'Abuser d’une fonction pour un avantage personnel', 'Une maladie contagieuse', 'Un impôt sur le revenu'],
    ['Que mesure l’Indice de développement humain (IDH) ?', 'Santé, éducation et niveau de vie', 'Le nombre d’habitants', 'La superficie d’un pays'],
    ['Quel est le sens du mot « démocratie » ?', 'Le pouvoir du peuple', 'Le pouvoir d’un seul', 'Le pouvoir des riches']
  ],
  culture: [
    ['Quelle est la capitale du Japon ?', 'Tokyo', 'Kyoto', 'Osaka'],
    ['Quel est le plus long fleuve d’Afrique ?', 'Le Nil', 'Le Congo', 'Le Niger'],
    ['Quel est le plus grand océan du monde ?', 'Le Pacifique', 'L’Atlantique', 'L’Indien'],
    ['Quel est le plus haut sommet du monde ?', 'L’Everest', 'Le K2', 'Le Kilimandjaro'],
    ['Quel est le plus haut sommet d’Afrique ?', 'Le Kilimandjaro', 'Le mont Kenya', 'Le mont Cameroun'],
    ['Quelle planète est la plus proche du Soleil ?', 'Mercure', 'Vénus', 'Mars'],
    ['Quelle planète est surnommée la planète rouge ?', 'Mars', 'Jupiter', 'Saturne'],
    ['Quel est le symbole chimique de l’or ?', 'Au', 'Ag', 'Fe'],
    ['Quelle est la formule chimique de l’eau ?', 'H2O', 'CO2', 'O2'],
    ['Combien de pays africains sont membres de l’ONU ?', '54', '48', '60'],
    ['Qui a écrit « Les Misérables » ?', 'Victor Hugo', 'Émile Zola', 'Molière'],
    ['Qui a peint la Joconde ?', 'Léonard de Vinci', 'Michel-Ange', 'Raphaël'],
    ['Qui fut le premier homme à marcher sur la Lune ?', 'Neil Armstrong', 'Buzz Aldrin', 'Youri Gagarine'],
    ['Qui fut le premier homme dans l’espace ?', 'Youri Gagarine', 'Neil Armstrong', 'Alan Shepard'],
    ['En quelle année le mur de Berlin est-il tombé ?', '1989', '1991', '1985'],
    ['En quelle année s’est terminée la Seconde Guerre mondiale ?', '1945', '1944', '1950'],
    ['En quelle année a commencé la Première Guerre mondiale ?', '1914', '1918', '1939'],
    ['En quelle année a eu lieu la Révolution française ?', '1789', '1799', '1848'],
    ['Dans quel pays se trouve le Machu Picchu ?', 'Le Pérou', 'Le Mexique', 'La Bolivie'],
    ['Dans quel pays se trouvent les pyramides de Gizeh ?', 'L’Égypte', 'Le Soudan', 'La Libye'],
    ['En quelle année la tour Eiffel a-t-elle été inaugurée ?', '1889', '1900', '1850'],
    ['Quel est le plus grand pays du monde par la superficie ?', 'La Russie', 'Le Canada', 'La Chine'],
    ['Quel est le plus petit pays du monde ?', 'Le Vatican', 'Monaco', 'Saint-Marin'],
    ['Quelle est la capitale du Brésil ?', 'Brasilia', 'Rio de Janeiro', 'São Paulo'],
    ['Quelle est la capitale de l’Australie ?', 'Canberra', 'Sydney', 'Melbourne'],
    ['Quelle est la capitale du Canada ?', 'Ottawa', 'Toronto', 'Montréal'],
    ['Quelle est la capitale de la Turquie ?', 'Ankara', 'Istanbul', 'Izmir'],
    ['Quelle est la capitale du Maroc ?', 'Rabat', 'Casablanca', 'Marrakech'],
    ['Quelle est la capitale du Mali ?', 'Bamako', 'Gao', 'Ségou'],
    ['Quelle ville est la capitale politique de la Côte d’Ivoire ?', 'Yamoussoukro', 'Abidjan', 'Bouaké'],
    ['Quelle est la capitale du Nigeria ?', 'Abuja', 'Lagos', 'Kano'],
    ['Quelle est la capitale du Ghana ?', 'Accra', 'Kumasi', 'Tamale'],
    ['Quelle est la capitale du Kenya ?', 'Nairobi', 'Mombasa', 'Kisumu'],
    ['Quelle langue compte le plus de locuteurs natifs dans le monde ?', 'Le mandarin', 'L’anglais', 'L’espagnol'],
    ['Qui a découvert la pénicilline ?', 'Alexander Fleming', 'Louis Pasteur', 'Marie Curie'],
    ['Qui a formulé la théorie de la relativité ?', 'Albert Einstein', 'Isaac Newton', 'Galilée'],
    ['Quel savant est associé à la loi de la gravitation universelle ?', 'Isaac Newton', 'Albert Einstein', 'Galilée'],
    ['Qui a reçu deux prix Nobel scientifiques dans deux disciplines différentes ?', 'Marie Curie', 'Rosalind Franklin', 'Ada Lovelace'],
    ['Combien d’os compte le squelette d’un adulte ?', '206', '150', '300'],
    ['Quel gaz les plantes absorbent-elles pour la photosynthèse ?', 'Le dioxyde de carbone', 'L’oxygène', 'L’hélium'],
    ['Quel est le plus grand désert chaud du monde ?', 'Le Sahara', 'Le Gobi', 'Le Kalahari'],
    ['Quel est le plus grand animal terrestre ?', 'L’éléphant d’Afrique', 'La girafe', 'Le rhinocéros'],
    ['Quel est l’animal terrestre le plus rapide ?', 'Le guépard', 'Le lion', 'L’antilope'],
    ['Quelle est approximativement la vitesse de la lumière ?', '300 000 km/s', '30 000 km/s', '3 000 000 km/s'],
    ['Quelle mer sépare l’Europe de l’Afrique ?', 'La Méditerranée', 'La mer Rouge', 'La mer Noire'],
    ['Quel canal relie la Méditerranée à la mer Rouge ?', 'Le canal de Suez', 'Le canal de Panama', 'Le canal du Midi'],
    ['Dans quel pays se trouve le Taj Mahal ?', 'L’Inde', 'Le Pakistan', 'Le Bangladesh'],
    ['Dans quel pays se trouve la Grande Muraille ?', 'La Chine', 'Le Japon', 'La Mongolie'],
    ['Dans quelle ville se trouve le Colisée ?', 'Rome', 'Athènes', 'Madrid'],
    ['Quelle est la monnaie du Japon ?', 'Le yen', 'Le won', 'Le yuan'],
    ['Dans quelle ville se trouve le siège de l’UNESCO ?', 'Paris', 'Genève', 'New York'],
    ['Qui a écrit « Roméo et Juliette » ?', 'William Shakespeare', 'Molière', 'Dante'],
    ['Qui a inventé l’imprimerie à caractères mobiles en Europe ?', 'Johannes Gutenberg', 'Christophe Colomb', 'Léonard de Vinci'],
    ['En quelle année Christophe Colomb a-t-il atteint l’Amérique ?', '1492', '1392', '1592'],
    ['Quel pays a offert la statue de la Liberté aux États-Unis ?', 'La France', 'Le Royaume-Uni', 'L’Espagne']
  ],
  religion: [
    ['Combien y a-t-il de piliers dans l’islam ?', '5', '6', '4'],
    ['Comment s’appelle le livre sacré de l’islam ?', 'Le Coran', 'La Torah', 'L’Évangile'],
    ['Quel mois du calendrier musulman est celui du jeûne ?', 'Ramadan', 'Mouharram', 'Chaabane'],
    ['Combien de sourates compte le Coran ?', '114', '99', '120'],
    ['Combien de prières quotidiennes sont obligatoires en islam ?', '5', '3', '7'],
    ['Vers quelle ville les musulmans se rendent-ils en pèlerinage (Hajj) ?', 'La Mecque', 'Médine', 'Jérusalem'],
    ['Quel est le nom du grand pèlerinage à La Mecque ?', 'Le Hajj', 'L’Omra', 'La Zakat'],
    ['Quel mois du calendrier hégirien est celui du pèlerinage ?', 'Dhou al-Hijja', 'Mouharram', 'Rajab'],
    ['Comment appelle-t-on l’aumône légale obligatoire en islam ?', 'La Zakat', 'La Sadaqa', 'Le Hajj'],
    ['Combien de fois le pèlerin fait-il le tour de la Kaaba lors du tawaf ?', '7', '5', '3'],
    ['Dans quelle ville se trouve la tombe du Prophète Muhammad ?', 'Médine', 'La Mecque', 'Jérusalem'],
    ['Que commémore le début du calendrier hégirien ?', 'L’émigration du Prophète vers Médine', 'La naissance du Prophète', 'La prise de La Mecque'],
    ['En quelle année de l’ère chrétienne commence le calendrier hégirien ?', '622', '570', '632'],
    ['Comment s’appelle la prière collective du vendredi ?', 'La Joumou’a', 'Les Tarawih', 'Le Tahajjud'],
    ['Comment s’appelle l’appel à la prière ?', 'L’adhan', 'Le hadith', 'La sunna'],
    ['Quelle fête célèbre la naissance du Prophète (Gamou ou Maouloud) ?', 'Le Mawlid', 'La Tabaski', 'La Korité'],
    ['Quel mois suit le Ramadan dans le calendrier hégirien ?', 'Chawwal', 'Chaabane', 'Dhou al-Hijja'],
    ['Combien de jours dure le mois de Ramadan ?', '29 ou 30 jours', '28 jours', '40 jours'],
    ['Comment s’appelle la Nuit du Destin, très sainte, pendant le Ramadan ?', 'Laylat al-Qadr', 'Laylat al-Miraj', 'Achoura'],
    ['Comment appelle-t-on l’Achoura au Sénégal ?', 'La Tamkharit', 'La Korité', 'Le Gamou'],
    ['Que signifie « Bismillah » ?', 'Au nom de Dieu', 'Dieu est grand', 'Louange à Dieu'],
    ['Que signifie « Alhamdulillah » ?', 'Louange à Dieu', 'Au nom de Dieu', 'Si Dieu le veut'],
    ['Que signifie « Inchallah » ?', 'Si Dieu le veut', 'Que Dieu te bénisse', 'Au nom de Dieu'],
    ['Que signifie « Allahou akbar » ?', 'Dieu est le plus grand', 'Dieu est miséricordieux', 'Dieu est unique'],
    ['Quel marabout est associé à Kaolack, à Médina Baye et à la Fayda tidjane ?', 'Cheikh Ibrahima Niasse', 'Cheikh Ahmadou Bamba', 'El Hadj Malick Sy'],
    ['Qui a fondé la voie baye fall au sein du mouridisme ?', 'Cheikh Ibra Fall', 'Cheikh Anta Mbacké', 'Cheikh Saad Bouh'],
    ['Quelle confrérie a été fondée à Yoff par Seydina Limamou Laye ?', 'Les Layènes', 'Les Mourides', 'Les Tidjanes'],
    ['Dans quel pays Cheikh Ahmadou Bamba a-t-il été exilé de 1895 à 1902 ?', 'Le Gabon', 'La Mauritanie', 'Le Mali'],
    ['Quel surnom porte Cheikh Ahmadou Bamba ?', 'Serigne Touba', 'Baye Niasse', 'Maodo'],
    ['Que commémore le Grand Magal de Touba ?', 'Le départ en exil de Cheikh Ahmadou Bamba', 'La naissance du Prophète', 'La fin du Ramadan'],
    ['Quel pèlerinage catholique annuel a lieu à Popenguine ?', 'Le pèlerinage marial', 'Le Magal', 'Le Gamou'],
    ['Quel pape a visité le Sénégal en 1992 ?', 'Jean-Paul II', 'Benoît XVI', 'François'],
    ['Qui fut le premier cardinal sénégalais ?', 'Hyacinthe Thiandoum', 'Théodore-Adrien Sarr', 'Benjamin Ndiaye'],
    ['Quelle cathédrale est le siège de l’archevêque de Dakar ?', 'La cathédrale du Souvenir africain', 'La cathédrale Notre-Dame', 'La basilique Saint-Pierre'],
    ['Quel est le premier livre de la Bible ?', 'La Genèse', 'L’Exode', 'Les Psaumes'],
    ['Combien d’apôtres Jésus a-t-il choisis ?', '12', '10', '7'],
    ['Dans quelle ville les Évangiles situent-ils la naissance de Jésus ?', 'Bethléem', 'Nazareth', 'Jérusalem'],
    ['Quel jour fête-t-on Noël en général ?', 'Le 25 décembre', 'Le 6 janvier', 'Le 1er janvier'],
    ['Qui a reçu les Dix Commandements sur le mont Sinaï ?', 'Moïse', 'Abraham', 'David'],
    ['Qui a construit l’arche pour survivre au déluge ?', 'Noé', 'Moïse', 'Jonas'],
    ['Quel apôtre a trahi Jésus ?', 'Judas', 'Pierre', 'Thomas'],
    ['Quelle fête chrétienne célèbre la résurrection de Jésus ?', 'Pâques', 'La Pentecôte', 'L’Épiphanie'],
    ['Combien d’évangiles compte le Nouveau Testament ?', '4', '3', '5'],
    ['Comment s’appelle le livre sacré du judaïsme (les cinq premiers livres) ?', 'La Torah', 'Le Coran', 'Les Védas'],
    ['Comment appelle-t-on le jour de repos dans le judaïsme ?', 'Le Shabbat', 'Yom Kippour', 'Pessah'],
    ['Quel est le livre sacré le plus ancien de l’hindouisme ?', 'Les Védas', 'Le Tripitaka', 'Le Guru Granth'],
    ['Qui est le fondateur du bouddhisme ?', 'Siddhartha Gautama', 'Confucius', 'Lao Tseu'],
    ['Quelle est la religion qui compte le plus de fidèles dans le monde ?', 'Le christianisme', 'L’islam', 'L’hindouisme'],
    ['Quelle ville est sainte pour les juifs, les chrétiens et les musulmans ?', 'Jérusalem', 'Rome', 'Istanbul'],
    ['Dans quelle ville se déroule le Gamou de la Tidjaniyya au Sénégal ?', 'Tivaouane', 'Touba', 'Mbour'],
    ['Que signifie le mot « sadaqa » ?', 'Une aumône volontaire', 'Un pèlerinage', 'Une prière du vendredi'],
    ['Comment appelle-t-on la prière de nuit surérogatoire du Ramadan ?', 'Les Tarawih', 'La Joumou’a', 'La Zakat'],
    ['Que signifie le mot « amen » ?', 'Ainsi soit-il', 'Louange', 'Pardon']
  ],
  travail: [
    ['Quelle journée célèbre-t-on le 1er mai ?', 'La fête du Travail', 'La journée de la femme', 'La journée de l’environnement'],
    ['Que signifie CV ?', 'Curriculum vitae', 'Compte vérifié', 'Carte de visite'],
    ['Que signifie CDI ?', 'Contrat à durée indéterminée', 'Contrat de développement individuel', 'Certificat de droit interne'],
    ['Que signifie CDD ?', 'Contrat à durée déterminée', 'Contrat de droit divers', 'Certificat de dépôt direct'],
    ['Que signifie RH dans une entreprise ?', 'Ressources humaines', 'Relations hiérarchiques', 'Rapport hebdomadaire'],
    ['Que signifie PME ?', 'Petite et moyenne entreprise', 'Pôle des métiers émergents', 'Programme minimum d’emploi'],
    ['Que signifie SARL ?', 'Société à responsabilité limitée', 'Société d’aide au revenu local', 'Syndicat des artisans et revendeurs locaux'],
    ['Que signifie SA pour une société ?', 'Société anonyme', 'Société associée', 'Service administratif'],
    ['Que signifie NINEA au Sénégal ?', 'Numéro d’identification national des entreprises et associations', 'Numéro d’inscription nationale des employés actifs', 'Niveau d’indice national des entreprises agréées'],
    ['Que signifie IPRES au Sénégal ?', 'Institution de prévoyance retraite du Sénégal', 'Institut public de recherche économique du Sénégal', 'Impôt sur le revenu des entreprises sénégalaises'],
    ['Que signifie SMIG ?', 'Salaire minimum interprofessionnel garanti', 'Service minimum d’intérêt général', 'Statut moyen des indépendants et gérants'],
    ['Que signifie ANSD au Sénégal ?', 'Agence nationale de la statistique et de la démographie', 'Association nationale des services de distribution', 'Autorité nationale de sécurité et de défense'],
    ['Quel organisme sénégalais finance les jeunes et les femmes entrepreneurs ?', 'La DER/FJ', 'L’ANSD', 'La BCEAO'],
    ['Que signifie OHADA ?', 'Organisation pour l’harmonisation en Afrique du droit des affaires', 'Office haut-africain des activités agricoles', 'Organisation humanitaire pour l’aide au développement africain'],
    ['Quel est le taux normal de TVA au Sénégal ?', '18 %', '10 %', '20 %'],
    ['Que signifie TVA ?', 'Taxe sur la valeur ajoutée', 'Taxe de vente annuelle', 'Taux de valeur actuelle'],
    ['Combien d’heures par semaine dure la durée légale du travail au Sénégal ?', '40 heures', '35 heures', '48 heures'],
    ['Que désigne un travailleur « freelance » ?', 'Un travailleur indépendant', 'Un salarié à temps plein', 'Un stagiaire'],
    ['Que signifie ROI ?', 'Retour sur investissement', 'Registre officiel des impôts', 'Réseau d’orientation interne'],
    ['Que signifie KPI ?', 'Indicateur clé de performance', 'Kit de promotion interne', 'Contrat de prestation individuel'],
    ['Que signifie CEO ?', 'Directeur général', 'Directeur financier', 'Directeur technique'],
    ['Que signifie CFO ?', 'Directeur financier', 'Directeur général', 'Directeur commercial'],
    ['Que signifie CTO ?', 'Directeur technique', 'Directeur financier', 'Directeur des ressources humaines'],
    ['Que signifie PDG ?', 'Président-directeur général', 'Premier directeur de gestion', 'Poste de direction générale'],
    ['À quoi sert un réseau professionnel comme LinkedIn ?', 'À se connecter à des professionnels et à des offres', 'À jouer en ligne', 'À partager des photos de vacances'],
    ['Quel document formalise la relation entre un employeur et un salarié ?', 'Le contrat de travail', 'La facture', 'Le reçu'],
    ['Quel document récapitule le salaire mensuel d’un salarié ?', 'Le bulletin de paie', 'Le devis', 'La quittance de loyer'],
    ['Que désigne le chiffre d’affaires ?', 'Le total des ventes sur une période', 'Le bénéfice net', 'Le capital de départ'],
    ['Quel salaire est calculé avant les cotisations ?', 'Le salaire brut', 'Le salaire net', 'Le salaire médian'],
    ['Que désigne le télétravail ?', 'Travailler à distance', 'Travailler de nuit', 'Travailler à temps partiel'],
    ['Que signifie le « networking » ?', 'Le réseautage professionnel', 'Le travail en équipe', 'L’entretien d’embauche'],
    ['Quel document accompagne généralement un CV ?', 'La lettre de motivation', 'La lettre de démission', 'La facture'],
    ['Que désigne une reconversion professionnelle ?', 'Changer de métier', 'Obtenir une promotion', 'Être licencié'],
    ['Quel secteur économique regroupe l’agriculture et la pêche ?', 'Le secteur primaire', 'Le secteur secondaire', 'Le secteur tertiaire'],
    ['Quel secteur économique regroupe les services ?', 'Le secteur tertiaire', 'Le secteur primaire', 'Le secteur secondaire'],
    ['Que désigne le « burn-out » ?', 'L’épuisement professionnel', 'Un licenciement', 'Une promotion'],
    ['Que désigne l’« onboarding » ?', 'L’intégration d’un nouvel employé', 'Le départ à la retraite', 'L’évaluation annuelle'],
    ['Que signifie « deadline » ?', 'La date limite', 'La pause', 'La réunion'],
    ['Qu’est-ce qu’un mentor ?', 'Une personne expérimentée qui guide', 'Un concurrent', 'Un client'],
    ['Qu’est-ce qu’un « pitch » en entrepreneuriat ?', 'Une présentation courte d’un projet', 'Un contrat de vente', 'Un bilan comptable'],
    ['Qu’est-ce qu’un business plan ?', 'Un plan d’affaires', 'Une facture', 'Un bilan annuel'],
    ['Que défend un syndicat ?', 'Les droits des travailleurs', 'Les actionnaires', 'Les clients'],
    ['Que contient le portfolio d’un créatif ?', 'Un dossier de ses réalisations', 'Son compte bancaire', 'Son assurance'],
    ['Que désigne le mot « brainstorming » ?', 'Une séance de recherche d’idées en groupe', 'Un entretien individuel', 'Un rapport écrit'],
    ['Que désigne le « SaaS » en entreprise ?', 'Un logiciel proposé sous forme de service en ligne', 'Un contrat de travail', 'Un statut juridique'],
    ['À quoi sert une période d’essai ?', 'À évaluer la collaboration avant l’engagement définitif', 'À payer des impôts', 'À prendre des congés'],
    ['Qu’est-ce qu’un stage ?', 'Une période de formation en entreprise', 'Un contrat à vie', 'Un emprunt bancaire'],
    ['Que désigne un « recruteur » ?', 'Une personne qui sélectionne des candidats', 'Un contrôleur fiscal', 'Un syndicaliste'],
    ['Que signifie « salaire net » ?', 'Ce que le salarié perçoit après cotisations', 'Le salaire avant impôts et cotisations', 'La prime annuelle'],
    ['Quel est le but d’une cotisation retraite ?', 'Financer la pension future du travailleur', 'Payer l’assurance auto', 'Rembourser un prêt étudiant'],
    ['Qu’est-ce qu’un entrepreneur ?', 'Une personne qui crée et dirige une activité', 'Un employé de banque uniquement', 'Un fonctionnaire uniquement'],
    ['Qu’est-ce qu’un indépendant ?', 'Quelqu’un qui travaille pour son propre compte', 'Un salarié du public', 'Un stagiaire non rémunéré']
  ],
  etudes: [
    ['Que signifie BAC ?', 'Baccalauréat', 'Brevet d’aptitude commerciale', 'Bourse d’aide aux cadres'],
    ['Que signifie BFEM au Sénégal ?', 'Brevet de fin d’études moyennes', 'Bourse fédérale d’études mixtes', 'Baccalauréat de fin d’études moyennes'],
    ['Que signifie CFEE au Sénégal ?', 'Certificat de fin d’études élémentaires', 'Certificat fédéral d’études économiques', 'Concours de fin d’études d’entreprise'],
    ['Quelle est la plus ancienne université du Sénégal ?', 'L’UCAD de Dakar', 'L’UGB de Saint-Louis', 'L’UASZ de Ziguinchor'],
    ['Que signifie UCAD ?', 'Université Cheikh Anta Diop', 'Université centrale de l’Afrique de Dakar', 'Union des campus africains de Dakar'],
    ['Dans quelle ville se trouve l’Université Gaston Berger (UGB) ?', 'Saint-Louis', 'Thiès', 'Ziguinchor'],
    ['Dans quelle ville se trouve l’Université Assane Seck (UASZ) ?', 'Ziguinchor', 'Kolda', 'Kaolack'],
    ['Dans quelle ville se trouve l’Université Iba Der Thiam (UIDT) ?', 'Thiès', 'Diourbel', 'Louga'],
    ['Que signifie LMD ?', 'Licence-Master-Doctorat', 'Lettres-Mathématiques-Droit', 'Licence-Maîtrise-Diplôme'],
    ['Combien d’années dure une licence dans le système LMD ?', '3 ans', '2 ans', '5 ans'],
    ['Combien d’années dure un master dans le système LMD ?', '2 ans', '1 an', '3 ans'],
    ['Quel diplôme vient après le master ?', 'Le doctorat', 'La licence', 'Le BTS'],
    ['Que signifie BTS ?', 'Brevet de technicien supérieur', 'Brevet de technologie spécialisée', 'Bachelor technique et scientifique'],
    ['Que signifie DUT ?', 'Diplôme universitaire de technologie', 'Diplôme unique de travail', 'Diplôme d’utilité terrain'],
    ['Que signifie MOOC ?', 'Cours en ligne ouvert et massif', 'Module d’orientation ouvert et commun', 'Master en organisation et conduite'],
    ['Quel programme européen favorise la mobilité des étudiants ?', 'Erasmus+', 'Fulbright', 'Chevening'],
    ['Quel pays propose les bourses Chevening ?', 'Le Royaume-Uni', 'Les États-Unis', 'Le Canada'],
    ['Quel programme de bourses d’excellence français porte le nom d’une tour parisienne ?', 'Eiffel', 'Montparnasse', 'Défense'],
    ['Quel test évalue le niveau d’anglais ?', 'TOEFL', 'DELF', 'DELE'],
    ['Quel diplôme certifie le niveau de français ?', 'DELF', 'TOEFL', 'IELTS'],
    ['Combien de niveaux compte le Cadre européen commun de référence pour les langues ?', '6', '4', '5'],
    ['Quel est le niveau le plus avancé du CECRL ?', 'C2', 'A1', 'B2'],
    ['Que signifie le mot « plagiat » ?', 'Copier un travail sans citer la source', 'Corriger une copie', 'Traduire un texte'],
    ['Comment appelle-t-on la liste des sources d’un travail ?', 'La bibliographie', 'L’index', 'Le glossaire'],
    ['Quel concours récompense les meilleurs élèves du Sénégal ?', 'Le Concours général', 'Le BFEM', 'Le CFEE'],
    ['Qui a créé la pédagogie qui porte son nom et met l’enfant en autonomie ?', 'Maria Montessori', 'Jean Piaget', 'Célestin Freinet'],
    ['Quel ministre a instauré l’école gratuite et obligatoire en France dans les années 1880 ?', 'Jules Ferry', 'Napoléon Bonaparte', 'Victor Hugo'],
    ['Combien de minutes dure un cycle Pomodoro classique ?', '25 minutes', '45 minutes', '60 minutes'],
    ['Combien de crédits ECTS correspondent à une licence ?', '180', '120', '240'],
    ['Combien de crédits ECTS correspondent à un master après la licence ?', '120', '60', '180'],
    ['Quel outil de Google recherche des articles scientifiques ?', 'Google Scholar', 'Google Maps', 'Google Lens'],
    ['Que signifie DOI pour un article scientifique ?', 'Identifiant d’objet numérique', 'Diplôme d’orientation internationale', 'Dossier d’origine interne'],
    ['En quoi consiste une formation en alternance ?', 'Alterner périodes de cours et périodes en entreprise', 'Étudier à l’étranger', 'Redoubler une année'],
    ['Que signifie redoubler une classe ?', 'Refaire la même année scolaire', 'Passer à la classe supérieure', 'Changer d’école'],
    ['Dans un triangle rectangle, que vaut le carré de l’hypoténuse ?', 'La somme des carrés des deux autres côtés', 'Le produit des deux autres côtés', 'La somme des deux autres côtés'],
    ['Quelle est la valeur approchée de π ?', '3,14', '2,71', '1,62'],
    ['Combien font 12 × 12 ?', '144', '124', '132'],
    ['Quelle est la racine carrée de 144 ?', '12', '14', '11'],
    ['Qui a écrit « Discours de la méthode » ?', 'René Descartes', 'Voltaire', 'Jean-Jacques Rousseau'],
    ['Combien de lettres compte l’alphabet français ?', '26', '24', '28'],
    ['Combien d’années dure l’école élémentaire au Sénégal ?', '6 ans', '5 ans', '4 ans'],
    ['Combien d’années dure le cycle moyen (collège) au Sénégal ?', '4 ans', '3 ans', '5 ans'],
    ['Combien d’années dure le lycée au Sénégal ?', '3 ans', '2 ans', '4 ans'],
    ['Que signifie ESP à l’UCAD ?', 'École supérieure polytechnique', 'École sénégalaise de physique', 'École spéciale de pédagogie'],
    ['Où se déroulent les cours magistraux à l’université ?', 'Dans un amphithéâtre', 'Dans un réfectoire', 'Dans un préau'],
    ['Que désigne un mémoire à l’université ?', 'Un travail de recherche rédigé en fin de cursus', 'Un examen oral de langue', 'Une bourse d’études'],
    ['Que désigne une thèse ?', 'Le travail de recherche menant au doctorat', 'Un cours de philosophie', 'Un test d’entrée'],
    ['Quelle matière étudie les êtres vivants ?', 'La biologie', 'La géologie', 'La chimie'],
    ['Quelle matière étudie les événements du passé ?', 'L’histoire', 'La géographie', 'L’économie'],
    ['Quelle technique de révision consiste à se tester sans regarder le cours ?', 'Le rappel actif', 'La relecture passive', 'Le surlignage'],
    ['Quelle plateforme éducative gratuite a été créée par Salman Khan ?', 'Khan Academy', 'Coursera', 'Duolingo'],
    ['Quel est le rôle d’un tuteur ou d’un répétiteur ?', 'Aider un élève dans son apprentissage', 'Surveiller les examens', 'Gérer le budget de l’école'],
    ['Que désigne un campus universitaire ?', 'L’ensemble des bâtiments et espaces d’une université', 'Un examen oral', 'Une bourse d’études']
  ],
  sport: [
    ['Combien de joueurs une équipe de football aligne-t-elle sur le terrain ?', '11', '9', '10'],
    ['Combien de minutes dure un match de football (hors prolongation) ?', '90', '80', '100'],
    ['Où s’est déroulée la Coupe du monde de football 2022 ?', 'Au Qatar', 'En Russie', 'Au Brésil'],
    ['Quelle équipe a gagné la Coupe du monde de football 2022 ?', 'L’Argentine', 'La France', 'La Croatie'],
    ['Quelle équipe a gagné la Coupe du monde de football 2018 ?', 'La France', 'La Croatie', 'La Belgique'],
    ['Quel pays a remporté le plus de Coupes du monde masculines ?', 'Le Brésil', 'L’Allemagne', 'L’Italie'],
    ['En quelle année a eu lieu la première Coupe du monde de football ?', '1930', '1950', '1900'],
    ['Qui a remporté la CAN jouée en 2022 au Cameroun ?', 'Le Sénégal', 'L’Égypte', 'Le Cameroun'],
    ['Qui entraînait le Sénégal lors de la CAN remportée en 2022 ?', 'Aliou Cissé', 'Claude Le Roy', 'Amara Traoré'],
    ['Quel joueur a marqué le tir au but décisif en finale de la CAN 2021 pour le Sénégal ?', 'Sadio Mané', 'Idrissa Gana Gueye', 'Kalidou Koulibaly'],
    ['Qui a remporté la CAN 2023 jouée en 2024 ?', 'La Côte d’Ivoire', 'Le Nigeria', 'La RD Congo'],
    ['Quelle équipe africaine a atteint les demi-finales de la Coupe du monde 2022 ?', 'Le Maroc', 'Le Sénégal', 'Le Ghana'],
    ['Quel pays a accueilli la CAN 2025 ?', 'Le Maroc', 'L’Égypte', 'La Côte d’Ivoire'],
    ['Qui a remporté le Ballon d’or africain en 2019 et en 2022 ?', 'Sadio Mané', 'Mohamed Salah', 'Riyad Mahrez'],
    ['Quel Africain a remporté le Ballon d’or en 1995 ?', 'George Weah', 'Samuel Eto’o', 'Didier Drogba'],
    ['Quel footballeur détient le plus de Ballons d’or ?', 'Lionel Messi', 'Cristiano Ronaldo', 'Michel Platini'],
    ['Quel club a remporté le plus de Ligues des champions ?', 'Le Real Madrid', 'L’AC Milan', 'Liverpool'],
    ['Comment appelle-t-on la position illégale d’un attaquant plus proche du but que le dernier défenseur ?', 'Hors-jeu', 'Penalty', 'Corner'],
    ['Quel pays a codifié le football moderne ?', 'L’Angleterre', 'Le Brésil', 'L’Espagne'],
    ['Comment s’appelle le stade inauguré à Diamniadio en 2022 ?', 'Stade Abdoulaye Wade', 'Stade Demba Diop', 'Stade Iba Mar Diop'],
    ['Quelle ville a accueilli les premiers Jeux olympiques modernes en 1896 ?', 'Athènes', 'Paris', 'Londres'],
    ['Où se sont déroulés les Jeux olympiques d’été de 2024 ?', 'Paris', 'Los Angeles', 'Tokyo'],
    ['Quelle ville accueille les Jeux olympiques de la jeunesse de 2026 ?', 'Dakar', 'Lausanne', 'Buenos Aires'],
    ['Combien d’anneaux compte le symbole olympique ?', '5', '4', '6'],
    ['Combien de joueurs une équipe de basket aligne-t-elle sur le terrain ?', '5', '6', '7'],
    ['Avec quelle équipe Michael Jordan a-t-il remporté six titres NBA ?', 'Les Chicago Bulls', 'Les Lakers', 'Les Celtics'],
    ['Quel basketteur sénégalais a joué en NBA ?', 'Gorgui Dieng', 'Dikembe Mutombo', 'Hakeem Olajuwon'],
    ['Combien de joueurs une équipe de volley-ball aligne-t-elle sur le terrain ?', '6', '5', '7'],
    ['Combien de sets faut-il gagner pour remporter un match masculin du Grand Chelem en tennis ?', '3', '2', '5'],
    ['Quel tournoi du Grand Chelem se joue sur terre battue à Paris ?', 'Roland-Garros', 'Wimbledon', 'L’US Open'],
    ['Sur quelle surface se joue Wimbledon ?', 'Le gazon', 'La terre battue', 'Le dur'],
    ['Combien de fois Rafael Nadal a-t-il remporté Roland-Garros ?', '14', '10', '12'],
    ['Quel boxeur était surnommé The Greatest ?', 'Muhammad Ali', 'Mike Tyson', 'Floyd Mayweather'],
    ['Combien de rounds compte un combat de championnat du monde de boxe professionnelle ?', '12', '10', '15'],
    ['Quel est le record du monde d’Usain Bolt au 100 mètres ?', '9,58 s', '9,69 s', '9,48 s'],
    ['Quelle est la distance d’un marathon ?', '42,195 km', '40 km', '45 km'],
    ['De quelle couleur est le maillot du leader du Tour de France ?', 'Jaune', 'Vert', 'Blanc'],
    ['Quel sport se joue avec un volant ?', 'Le badminton', 'Le squash', 'Le tennis de table'],
    ['Combien de joueurs compte une équipe de rugby à XV ?', '15', '13', '11'],
    ['Quelle équipe a remporté la Coupe du monde de rugby 2023 ?', 'L’Afrique du Sud', 'La Nouvelle-Zélande', 'La France'],
    ['Quel lutteur sénégalais est surnommé le Roi des arènes ?', 'Yékini', 'Modou Lô', 'Balla Gaye 2'],
    ['Quelle discipline sénégalaise de lutte autorise les coups de poing en plus des prises ?', 'La lutte avec frappe', 'La lutte gréco-romaine', 'La lutte libre'],
    ['Quel sport se pratique sur un green ?', 'Le golf', 'Le cricket', 'Le hockey'],
    ['Combien de trous compte un parcours complet de golf ?', '18', '9', '12'],
    ['Quel sport est pratiqué par Serena Williams ?', 'Le tennis', 'Le golf', 'L’athlétisme'],
    ['Quelle discipline athlétique consiste à franchir une barre avec une perche ?', 'Le saut à la perche', 'Le lancer du javelot', 'Le saut en longueur'],
    ['Combien de joueurs une équipe de handball aligne-t-elle sur le terrain ?', '7', '6', '11'],
    ['Combien de points vaut un panier derrière la ligne à trois points au basket ?', '3', '2', '4'],
    ['Quelle équipe de football porte le surnom de Lions de la Teranga ?', 'Le Sénégal', 'Le Cameroun', 'Le Maroc'],
    ['Quel est le surnom de l’équipe nationale de football du Maroc ?', 'Les Lions de l’Atlas', 'Les Aigles de Carthage', 'Les Pharaons'],
    ['Quel est le surnom de l’équipe nationale de football d’Égypte ?', 'Les Pharaons', 'Les Éléphants', 'Les Super Eagles'],
    ['Quel est le surnom de l’équipe nationale de football de Côte d’Ivoire ?', 'Les Éléphants', 'Les Lions indomptables', 'Les Étalons'],
    ['Quelle couleur de carton exclut un joueur du match ?', 'Rouge', 'Jaune', 'Vert'],
    ['Combien de joueurs compte une équipe de cricket sur le terrain ?', '11', '9', '15']
  ],
  gaming: [
    ['Qui a créé le personnage de Mario ?', 'Shigeru Miyamoto', 'Hideo Kojima', 'Satoru Iwata'],
    ['Quel est le nom du héros de la série The Legend of Zelda ?', 'Link', 'Zelda', 'Ganon'],
    ['Quel studio a créé la série GTA ?', 'Rockstar Games', 'Ubisoft', 'Electronic Arts'],
    ['Quelle ville fictive sert de décor à GTA V ?', 'Los Santos', 'Vice City', 'Liberty City'],
    ['Quel jeu de blocs a été créé par Markus Persson, dit Notch ?', 'Minecraft', 'Roblox', 'Terraria'],
    ['Comment s’appelle la créature verte qui explose dans Minecraft ?', 'Le creeper', 'L’enderman', 'Le zombie'],
    ['Comment s’appelle la dimension de feu de Minecraft ?', 'Le Nether', 'L’End', 'L’Overworld'],
    ['Quel jeu battle royale est édité par Epic Games ?', 'Fortnite', 'Minecraft', 'Roblox'],
    ['Quelle est la monnaie virtuelle de Fortnite ?', 'Les V-Bucks', 'Les Robux', 'Les Gems'],
    ['Quelle est la monnaie virtuelle de Roblox ?', 'Les Robux', 'Les V-Bucks', 'Les Coins'],
    ['Quelle entreprise fabrique la PlayStation ?', 'Sony', 'Microsoft', 'Nintendo'],
    ['Quelle entreprise fabrique la Xbox ?', 'Microsoft', 'Sony', 'Sega'],
    ['Quelle console Nintendo est sortie en 2017 ?', 'La Switch', 'La Wii U', 'La 3DS'],
    ['Quelle console portable de Nintendo a accueilli Pokémon en 1996 ?', 'La Game Boy', 'La DS', 'La PSP'],
    ['Quel jeu d’Atari de 1972 simule du tennis de table ?', 'Pong', 'Tetris', 'Space Invaders'],
    ['Quel jeu de puzzle utilise des tétrominos ?', 'Tetris', 'Snake', 'Pong'],
    ['Quel jeu de combat oppose notamment Ryu et Ken ?', 'Street Fighter', 'Tekken', 'Mortal Kombat'],
    ['Quelle série met en scène le Master Chief ?', 'Halo', 'Gears of War', 'Destiny'],
    ['Quel est le métier de Lara Croft ?', 'Archéologue', 'Détective', 'Soldat'],
    ['Dans quelle série incarne-t-on Kratos ?', 'God of War', 'Dark Souls', 'Devil May Cry'],
    ['Quel est le but des imposteurs dans Among Us ?', 'Saboter et éliminer l’équipage', 'Construire une base', 'Gagner une course'],
    ['Quel MOBA est édité par Riot Games ?', 'League of Legends', 'Dota 2', 'Smite'],
    ['Quel jeu de tir tactique a été lancé par Riot Games en 2020 ?', 'Valorant', 'Overwatch', 'Apex Legends'],
    ['Dans quel jeu trouve-t-on des cartes comme Dust2 ?', 'Counter-Strike', 'Call of Duty', 'Halo'],
    ['Quelle plateforme de Valve vend des jeux PC ?', 'Steam', 'Origin', 'Uplay'],
    ['Que signifie RPG dans le jeu vidéo ?', 'Jeu de rôle (Role-Playing Game)', 'Jeu de course (Racing Play Game)', 'Jeu de tir (Rapid Play Game)'],
    ['Que signifie NPC ?', 'Personnage non joueur', 'Nouveau profil de compte', 'Niveau de pouvoir critique'],
    ['Que signifie PvP ?', 'Joueur contre joueur', 'Partie en ville payante', 'Pause virtuelle de partie'],
    ['Que signifie GG à la fin d’une partie ?', 'Good game', 'Get going', 'Great goal'],
    ['Que signifie AFK ?', 'Away from keyboard (loin du clavier)', 'All for kills', 'Always fast killer'],
    ['Que désigne le « lag » dans un jeu en ligne ?', 'Un retard de réaction dû à la latence', 'Un bonus de score', 'Une mise à jour'],
    ['Quel jeu mobile battle royale est développé par Garena ?', 'Free Fire', 'PUBG Mobile', 'Call of Duty Mobile'],
    ['Quel éditeur est derrière Clash of Clans ?', 'Supercell', 'Garena', 'Zynga'],
    ['Quel jeu de 2016 a popularisé la réalité augmentée sur mobile ?', 'Pokémon GO', 'Ingress', 'Minecraft Earth'],
    ['Quel éditeur publie la série Call of Duty ?', 'Activision', 'Electronic Arts', 'Ubisoft'],
    ['Quel studio polonais a créé The Witcher 3 ?', 'CD Projekt Red', 'BioWare', 'Bethesda'],
    ['Quel studio a créé Skyrim ?', 'Bethesda', 'Ubisoft', 'Capcom'],
    ['Quel jeu de FromSoftware sorti en 2022 a été imaginé avec George R. R. Martin ?', 'Elden Ring', 'Sekiro', 'Bloodborne'],
    ['Quel éditeur est derrière Assassin’s Creed ?', 'Ubisoft', 'Capcom', 'Konami'],
    ['Quel jeu de course de Nintendo propose des carapaces à lancer ?', 'Mario Kart', 'Gran Turismo', 'Need for Speed'],
    ['Quel jeu de course est développé par Polyphony Digital ?', 'Gran Turismo', 'Forza', 'F1'],
    ['Quel jeu de simulation de vie est développé par Maxis ?', 'Les Sims', 'Animal Crossing', 'Stardew Valley'],
    ['Quel moteur de jeu est développé par Epic Games ?', 'Unreal Engine', 'Unity', 'Godot'],
    ['Qui a créé la série Metal Gear ?', 'Hideo Kojima', 'Shigeru Miyamoto', 'Yu Suzuki'],
    ['Quelle série a pour mascotte un hérisson bleu ?', 'Sonic', 'Crash Bandicoot', 'Kirby'],
    ['Quel éditeur publie la série FIFA devenue EA Sports FC ?', 'Electronic Arts', 'Konami', 'Sega'],
    ['Quel jeu de football est édité par Konami ?', 'eFootball', 'EA Sports FC', 'Football Manager'],
    ['Quel est le but du jeu Pac-Man ?', 'Manger les pac-gommes en évitant les fantômes', 'Construire des maisons', 'Gagner une course de voitures'],
    ['Quel est le genre du jeu Stardew Valley ?', 'Simulation de ferme', 'Jeu de tir', 'Jeu de course'],
    ['Quel éditeur publie la série Pokémon avec Game Freak ?', 'Nintendo', 'Sony', 'Capcom'],
    ['Quelle console 2025 de Nintendo succède à la Switch ?', 'La Switch 2', 'La Wii U', 'Le GameCube'],
    ['Comment appelle-t-on le fait de jouer à des jeux vidéo en compétition organisée ?', 'L’e-sport', 'Le speedrun uniquement', 'Le cosplay']
  ],
  musique: [
    ['Quel artiste est surnommé le roi du mbalax ?', 'Youssou N’Dour', 'Baaba Maal', 'Ismaël Lô'],
    ['Quel chanteur sénégalais a chanté « Seven Seconds » avec Neneh Cherry ?', 'Youssou N’Dour', 'Ismaël Lô', 'Omar Pène'],
    ['Quel groupe sénégalais est dirigé par Omar Pène ?', 'Le Super Diamono', 'L’Étoile de Dakar', 'L’Orchestra Baobab'],
    ['Quel groupe sénégalais a enregistré l’album « Specialist in All Styles » ?', 'L’Orchestra Baobab', 'Le Super Étoile', 'Xalam'],
    ['Quel chanteur sénégalais est l’auteur de « Tajabone » ?', 'Ismaël Lô', 'Youssou N’Dour', 'Baaba Maal'],
    ['Quel instrument d’Afrique de l’Ouest possède 21 cordes ?', 'La kora', 'Le balafon', 'Le djembé'],
    ['Quel instrument africain ressemble à un xylophone ?', 'Le balafon', 'La kora', 'Le sabar'],
    ['Comment appelle-t-on le tambour d’aisselle ou tambour parlant ?', 'Le tama', 'La kora', 'Le djembé'],
    ['Quel groupe de rap sénégalais pionnier a été fondé par Didier Awadi et Duggy-Tee ?', 'Positive Black Soul', 'Daara J', 'Pee Froiss'],
    ['Qui a chanté « Pata Pata » ?', 'Miriam Makeba', 'Angélique Kidjo', 'Cesária Évora'],
    ['Quelle chanteuse du Cap-Vert était surnommée la diva aux pieds nus ?', 'Cesária Évora', 'Miriam Makeba', 'Angélique Kidjo'],
    ['Quel artiste nigérian est le pionnier de l’afrobeat ?', 'Fela Kuti', 'Burna Boy', 'Wizkid'],
    ['Quel artiste nigérian a remporté un Grammy en 2021 pour « Twice as Tall » ?', 'Burna Boy', 'Wizkid', 'Davido'],
    ['Quel chanteur jamaïcain a popularisé le reggae dans le monde ?', 'Bob Marley', 'Peter Tosh', 'Jimmy Cliff'],
    ['Quel artiste a sorti l’album « Thriller » ?', 'Michael Jackson', 'Prince', 'Stevie Wonder'],
    ['Quel groupe britannique a chanté « Hey Jude » ?', 'The Beatles', 'Queen', 'The Rolling Stones'],
    ['Qui était le chanteur du groupe Queen ?', 'Freddie Mercury', 'David Bowie', 'Elton John'],
    ['Combien de cordes a une guitare classique ?', '6', '4', '7'],
    ['Combien de touches compte un piano standard ?', '88', '76', '100'],
    ['Combien de notes compte la gamme de do majeur ?', '7', '5', '12'],
    ['Quel compositeur devenu sourd a écrit la 9e symphonie ?', 'Ludwig van Beethoven', 'Wolfgang Amadeus Mozart', 'Jean-Sébastien Bach'],
    ['Quel compositeur a écrit « La Flûte enchantée » ?', 'Mozart', 'Beethoven', 'Verdi'],
    ['Quel instrument fait partie de la famille des cuivres ?', 'La trompette', 'La flûte', 'La clarinette'],
    ['Quel genre musical est né à La Nouvelle-Orléans ?', 'Le jazz', 'La salsa', 'Le reggae'],
    ['Dans quel quartier de New York est né le hip-hop ?', 'Le Bronx', 'Harlem', 'Brooklyn'],
    ['Quelle chanteuse a interprété « Waka Waka » ?', 'Shakira', 'Beyoncé', 'Rihanna'],
    ['Quelle artiste est surnommée la reine de la pop ?', 'Madonna', 'Beyoncé', 'Rihanna'],
    ['Quelle artiste a sorti l’album « Lemonade » en 2016 ?', 'Beyoncé', 'Rihanna', 'Adele'],
    ['Quelle chanteuse a sorti l’album « 21 » ?', 'Adele', 'Taylor Swift', 'Lady Gaga'],
    ['Quel chanteur belge a sorti « Alors on danse » ?', 'Stromae', 'Angèle', 'Dadju'],
    ['Qui a peint « La Nuit étoilée » ?', 'Vincent van Gogh', 'Claude Monet', 'Pablo Picasso'],
    ['Qui a peint « Guernica » ?', 'Pablo Picasso', 'Salvador Dalí', 'Joan Miró'],
    ['Dans quel musée est exposée la Joconde ?', 'Le Louvre', 'Le Prado', 'Les Offices'],
    ['Quel artiste a peint le plafond de la chapelle Sixtine ?', 'Michel-Ange', 'Léonard de Vinci', 'Raphaël'],
    ['Quel architecte a conçu la Sagrada Família ?', 'Antoni Gaudí', 'Le Corbusier', 'Frank Gehry'],
    ['Quel peintre est associé au mouvement impressionniste ?', 'Claude Monet', 'Pablo Picasso', 'Salvador Dalí'],
    ['Quelle couleur obtient-on en mélangeant du bleu et du jaune ?', 'Le vert', 'L’orange', 'Le violet'],
    ['Combien de couleurs primaires compte-t-on en peinture traditionnelle ?', '3', '2', '4'],
    ['Comment s’appelle la biennale d’art contemporain de Dakar ?', 'Dak’Art', 'Le FESPACO', 'La Biennale de Venise'],
    ['Quel festival de cinéma panafricain a lieu à Ouagadougou ?', 'Le FESPACO', 'Dak’Art', 'Le festival de Cannes'],
    ['Quel musée dakarois inauguré en 2018 est consacré aux civilisations noires ?', 'Le Musée des Civilisations noires', 'Le Musée de la Femme', 'Le Musée de la Mer'],
    ['Quel sculpteur sénégalais est célèbre pour ses monumentales sculptures de lutteurs nouba ?', 'Ousmane Sow', 'Iba Ndiaye', 'Souleymane Keïta'],
    ['Quel cinéaste a réalisé « Touki Bouki » ?', 'Djibril Diop Mambéty', 'Ousmane Sembène', 'Moussa Sène Absa'],
    ['Qui a réalisé « La Noire de… » en 1966 ?', 'Ousmane Sembène', 'Abderrahmane Sissako', 'Mahamat-Saleh Haroun'],
    ['Quel instrument à clavier fonctionne avec des tuyaux et des pédales ?', 'L’orgue', 'L’accordéon', 'Le synthétiseur'],
    ['Quel style musical est associé à la Côte d’Ivoire et au coupé-décalé ?', 'Le coupé-décalé', 'Le mbalax', 'L’afrobeat'],
    ['De quel pays vient la rumba congolaise ?', 'Du Congo (RDC et Congo-Brazzaville)', 'Du Mali', 'Du Sénégal'],
    ['Quel instrument à cordes pincées est typique de la musique mandingue ?', 'La kora', 'Le violon', 'Le saxophone'],
    ['Quel instrument est joué par Louis Armstrong ?', 'La trompette', 'Le piano', 'La batterie'],
    ['Quel style de musique est célèbre pour ses rimes et ses beats ?', 'Le rap', 'La valse', 'Le blues'],
    ['Quel est le nom de l’instrument à vent en bois avec une anche simple ?', 'La clarinette', 'La trompette', 'Le trombone'],
    ['Comment appelle-t-on la personne qui dirige un orchestre ?', 'Un chef d’orchestre', 'Un metteur en scène', 'Un producteur'],
    ['Qu’est-ce qu’un « beat » en musique ?', 'Le rythme de base d’un morceau', 'Un instrument à cordes', 'Un type de micro']
  ],
  tech: [
    ['Qui a cofondé Microsoft avec Paul Allen ?', 'Bill Gates', 'Steve Jobs', 'Mark Zuckerberg'],
    ['Qui a cofondé Apple avec Steve Wozniak ?', 'Steve Jobs', 'Bill Gates', 'Elon Musk'],
    ['Qui a créé Facebook ?', 'Mark Zuckerberg', 'Jack Dorsey', 'Larry Page'],
    ['Quelle entreprise possède Instagram ?', 'Meta', 'Snap', 'ByteDance'],
    ['Qui a fondé Amazon ?', 'Jeff Bezos', 'Jack Ma', 'Larry Ellison'],
    ['Qui a fondé Alibaba ?', 'Jack Ma', 'Pony Ma', 'Robin Li'],
    ['Quel entrepreneur dirige SpaceX ?', 'Elon Musk', 'Jeff Bezos', 'Richard Branson'],
    ['Que signifie HTML ?', 'HyperText Markup Language', 'High Tech Modern Language', 'Home Tool Markup Level'],
    ['Que signifie URL ?', 'Uniform Resource Locator', 'Universal Reading Link', 'United Remote Layer'],
    ['Que signifie USB ?', 'Universal Serial Bus', 'United System Base', 'Ultra Speed Bridge'],
    ['Que signifie GPS ?', 'Global Positioning System', 'General Place Service', 'Global Phone Signal'],
    ['Que désigne la RAM d’un ordinateur ?', 'La mémoire vive', 'Le processeur', 'La carte mère'],
    ['Que désigne le CPU ?', 'Le processeur', 'La carte graphique', 'Le disque dur'],
    ['Que signifie SSD ?', 'Solid State Drive', 'Super Speed Disk', 'System Storage Device'],
    ['Combien de bits contient un octet ?', '8', '4', '16'],
    ['Que signifie VPN ?', 'Réseau privé virtuel', 'Protocole de navigation vérifié', 'Pare-feu public numérique'],
    ['Que désigne une PWA ?', 'Une application web installable', 'Un virus informatique', 'Un langage de programmation'],
    ['Quel langage structure le contenu des pages web ?', 'HTML', 'Python', 'SQL'],
    ['Quel langage met en forme les pages web ?', 'CSS', 'HTML', 'PHP'],
    ['Quel langage de programmation s’exécute dans les navigateurs ?', 'JavaScript', 'C++', 'Rust'],
    ['Quel langage a pour logo deux serpents bleu et jaune ?', 'Python', 'Java', 'Ruby'],
    ['Que signifie API ?', 'Interface de programmation applicative', 'Application pour internet', 'Accès public à l’information'],
    ['Quel système mobile est développé par Google ?', 'Android', 'iOS', 'Windows Phone'],
    ['Quel est le moteur de recherche le plus utilisé au monde ?', 'Google', 'Bing', 'Yahoo'],
    ['Quel service de paiement mobile est très utilisé au Sénégal ?', 'Wave', 'PayPal', 'Venmo'],
    ['Quel service d’argent mobile appartient à Orange au Sénégal ?', 'Orange Money', 'M-Pesa', 'MTN MoMo'],
    ['Quel opérateur de télécommunications est historique au Sénégal ?', 'Sonatel', 'Free', 'Expresso'],
    ['Dans quel pays est né le service M-Pesa ?', 'Au Kenya', 'Au Nigeria', 'Au Ghana'],
    ['Quelle application de messagerie est la plus utilisée au Sénégal ?', 'WhatsApp', 'Telegram', 'Signal'],
    ['En quelle année le premier iPhone est-il sorti ?', '2007', '2005', '2010'],
    ['Qui a inventé le World Wide Web ?', 'Tim Berners-Lee', 'Vint Cerf', 'Linus Torvalds'],
    ['Qui a créé le noyau Linux ?', 'Linus Torvalds', 'Bill Gates', 'Dennis Ritchie'],
    ['Qu’est-ce que Linux ?', 'Un système d’exploitation libre', 'Un navigateur web', 'Un langage de programmation'],
    ['Quel site d’hébergement de code appartient à Microsoft ?', 'GitHub', 'GitLab', 'Bitbucket'],
    ['Qui est considérée comme la première programmeuse de l’histoire ?', 'Ada Lovelace', 'Grace Hopper', 'Margaret Hamilton'],
    ['Que désigne le cloud computing ?', 'Des services informatiques accessibles via Internet', 'La météo en ligne', 'Un type de câble'],
    ['Que signifie SaaS ?', 'Logiciel en tant que service', 'Serveur à accès sécurisé', 'Système d’archivage associé'],
    ['Que signifie UX ?', 'Expérience utilisateur', 'Unité d’extension', 'Utilitaire express'],
    ['Que désigne le phishing ?', 'Une arnaque par hameçonnage', 'Un logiciel de pêche', 'Une mise à jour'],
    ['Que signifie MVP pour une startup ?', 'Produit minimum viable', 'Meilleur joueur de la valeur', 'Marché à valeur privée'],
    ['Que désigne une licorne dans le monde des startups ?', 'Une startup valorisée à plus d’un milliard de dollars', 'Une startup en faillite', 'Une startup de moins d’un an'],
    ['Que désigne une levée de fonds ?', 'Chercher des investisseurs pour financer l’entreprise', 'Fermer une entreprise', 'Payer ses impôts'],
    ['Quel est le nom d’un célèbre accélérateur de startups de la Silicon Valley ?', 'Y Combinator', 'Station F', 'Flat6Labs'],
    ['Dans quel État américain se trouve la Silicon Valley ?', 'La Californie', 'Le Texas', 'New York'],
    ['Quelle entreprise a créé ChatGPT ?', 'OpenAI', 'Anthropic', 'Google'],
    ['Que signifie LLM dans l’intelligence artificielle ?', 'Grand modèle de langage', 'Logique de lecture mobile', 'Lien local multimédia'],
    ['Quelle technologie sous-tend le Bitcoin ?', 'La blockchain', 'Le cloud', 'Le Wi-Fi'],
    ['Qui est le créateur présumé du Bitcoin sous pseudonyme ?', 'Satoshi Nakamoto', 'Vitalik Buterin', 'Elon Musk'],
    ['Que signifie 5G ?', 'La cinquième génération de réseau mobile', 'Cinq gigaoctets de données', 'Cinq gigahertz de fréquence'],
    ['Qu’est-ce qu’un bug informatique ?', 'Une erreur dans un programme', 'Un virus volontaire', 'Une mise à jour'],
    ['Que signifie open source ?', 'Code source accessible et modifiable', 'Logiciel payant', 'Logiciel sans Internet'],
    ['Quel outil sert à créer des applications mobiles multiplateformes avec JavaScript ?', 'React Native', 'Photoshop', 'Excel'],
    ['Que désigne le sigle FAI ?', 'Fournisseur d’accès à Internet', 'Fichier d’archive interne', 'Forum d’aide informatique'],
    ['Que désigne un mot de passe robuste ?', 'Long, varié et unique', 'Le prénom de l’utilisateur', 'La date de naissance'],
    ['Que permet l’authentification à deux facteurs ?', 'Renforcer la sécurité d’un compte', 'Accélérer la connexion', 'Supprimer son compte'],
    ['Quel est le rôle d’un pare-feu informatique ?', 'Filtrer le trafic réseau pour protéger un système', 'Refroidir l’ordinateur', 'Augmenter la mémoire'],
    ['Que signifie IA ?', 'Intelligence artificielle', 'Interface avancée', 'Instruction automatique']
  ]
};

const melanger = (liste) => liste.map((v) => [Math.random(), v]).sort((x, y) => x[0] - y[0]).map((p) => p[1]);
function envoyerQuiz(u) {
  if (u.quiz && !u.absent) {
    u.socket.emit('quiz', { question: u.quiz.question, choix: u.quiz.choix, niveau: u.quiz.niveau || '', repondu: u.quiz.reponses.has(u.id) });
  }
}

/** Diffuse le nombre d'utilisateurs connectés. */
let enLigneMemo = { t: 0, n: 0 };
function enLigne() {
  // Mémorisé 2 s : évite de parcourir tous les utilisateurs à chaque connexion.
  const maintenant = Date.now();
  if (maintenant - enLigneMemo.t > 2000) {
    let n = 0;
    for (const u of users.values()) if (!u.absent) n += 1;
    enLigneMemo = { t: maintenant, n };
  }
  return enLigneMemo.n;
}
// Le compteur est envoyé au plus toutes les 10 secondes, pas à chaque connexion.
let compteurAChanger = false;
function diffuserCompteur() {
  compteurAChanger = true;
}
setInterval(() => {
  if (!compteurAChanger) return;
  compteurAChanger = false;
  io.emit('online_count', enLigne());
}, 10000);

/** Envoi confirmé : le message reste en attente tant que le destinataire ne l'a pas reçu. */
const MODIF_MS = 15 * 60 * 1000; // un message reste modifiable 15 minutes
/**
 * Modifie un message de `user` dans un historique en RAM. Mêmes filtres qu'à l'envoi.
 * L'ancien texte reste joint à un éventuel signalement : modifier n'efface pas une insulte.
 */
function modifierMessage(user, historique, donnees, contactsLibres, texteContact) {
  const m = donnees && typeof donnees.text === 'string' && historique.find((x) => x.id === donnees.id && x.de === user.id);
  const maintenant = Date.now();
  if (!m || maintenant - m.t > MODIF_MS) return { ok: false, raison: 'delai' };
  user.horodatages = user.horodatages.filter((t) => maintenant - t < FLOOD_FENETRE_MS);
  if (user.horodatages.length >= FLOOD_MAX) return { ok: false, raison: 'vite' };
  const propre = nettoyerTexte(donnees.text).slice(0, MAX_MESSAGE);
  if (!propre) return { ok: false, raison: 'vide' };
  user.horodatages.push(maintenant);
  if (tableau.reglages.filtreMots && contenuInterdit(propre)) { // comme à l'envoi : l'auteur voit son texte, l'autre garde l'ancien
    tableau.noter('filtre');
    m.vuAuteur = propre;
    return { ok: true };
  }
  if (tableau.reglages.filtreContacts && !contactsLibres && contientContact(texteContact ? texteContact(propre) : propre, user)) return { ok: false, bloque: true };
  delete m.vuAuteur;
  if (m.texte === propre) return { ok: true };
  if (!m.prive) { m.avant = [...(m.avant || []), m.texte].slice(-5); m.modifie = true; }
  m.texte = propre;
  return { ok: true, message: m.prive ? null : m };
}
const texteVu = (m, user) => (m.de === user.id && m.vuAuteur) || m.texte;
const pieceJointe = (m, de) => ({ de, texte: m.texte, t: m.t, avant: m.avant });
/** Messages modifiés d'un fil : renvoyés au retour d'une coupure, pour corriger ce qui était déjà affiché. */
const modifies = (liste, user) => liste.filter((m) => m.modifie || (m.de === user.id && m.vuAuteur)).map((m) => ({ id: m.id, text: echapperHtml(texteVu(m, user)) }));

function livrer(dest, message) {
  dest.attente.set(message.id, message);
  if (dest.attente.size > 50) dest.attente.delete(dest.attente.keys().next().value);
  if (!dest.absent) dest.socket.emit('message', message, () => dest.attente.delete(message.id));
}

/** Normalise un thème reçu : sans accents, sans espaces autour, en minuscules ; accepte aussi les libellés. */
const sansAccentsTheme = (t) => String(t == null ? '' : t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
const LIBELLES_THEMES = {
  libre: 'Discussion libre', conseils: 'Conseils & Vie', anime: 'Anime & Manga', debats: 'Débats & Société', culture: 'Culture générale',
  religion: 'Religion & Spiritualité', travail: 'Travail & Carrière', etudes: 'Études & Formation',
  sport: 'Sport', gaming: 'Gaming', musique: 'Musique & Arts', tech: 'Tech & Entrepreneuriat',
  sante: 'Santé & Bien-être', business: 'Business & Commerce', elevage: 'Élevage', agriculture: 'Agriculture', etranger: 'Vie à l’étranger',
  films: 'Films & Séries', livres: 'Livres & Lecture', kdrama: 'K-drama'
};
for (const cle of Object.keys(LIBELLES_THEMES)) {
  if (!banqueQuiz.DOMAINES.includes(cle)) console.warn('[quiz] thème sans domaine de quiz : ' + cle);
}
const ALIAS_THEMES = {};
for (const cle of Object.keys(LIBELLES_THEMES)) {
  ALIAS_THEMES[sansAccentsTheme(cle)] = cle;
  ALIAS_THEMES[sansAccentsTheme(LIBELLES_THEMES[cle])] = cle;
}
function normaliserTheme(valeur) {
  const theme = ALIAS_THEMES[sansAccentsTheme(valeur)] || 'libre';
  return tableau.ferme(theme) ? 'libre' : theme; // salon fermé dans /admin
}

/* ------------------------------------------------------------
 * 3 bis. Soirées à thème : créneaux programmés avec habillage visuel temporaire.
 * Pour programmer une soirée : dupliquez l'exemple ci-dessous, renseignez les
 * dates (ISO, avec fuseau horaire), puis déployez AVANT l'annonce sur X.
 * Le site active et désactive l'habillage automatiquement aux heures indiquées
 * (vérifié toutes les 15 s) : aucun redéploiement n'est nécessaire au moment pile.
 * Aucune donnée persistée : tout vit en mémoire, comme le reste de l'app.
 * ---------------------------------------------------------- */
const SOIREES_THEME = [
  // Soirée ponctuelle : { id, nom, accent, message, debut: '2026-12-26T20:00:00+00:00', fin: '2026-12-26T23:00:00+00:00' }
  // Soirée hebdomadaire : jour (0 = dimanche … 6 = samedi), heure de début (UTC = heure du Sénégal) et durée en heures
  { id: 'confessions', nom: 'Soirée confessions', accent: '#fb7185',
    message: 'Lâche ce que tu n’as jamais dit à personne.',
    hebdo: { jour: 6, heure: 20, minute: 0, dureeHeures: 5 } } // chaque samedi de 20h à 01h (dimanche)
];
/** Fenêtre [debut, fin] d'une soirée à la date donnée, ou null si elle n'est pas en cours. */
function fenetreSoiree(s, maintenant) {
  if (s.hebdo) {
    const h = s.hebdo;
    const duree = Math.max(1, Number(h.dureeHeures) || 1) * 3600 * 1000;
    const d = new Date(maintenant);
    // Début du jour courant (UTC) puis recul jusqu'au dernier jour voulu (au plus 7 jours)
    const jourMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    for (let recul = 0; recul <= 7; recul++) {
      const base = jourMs - recul * 86400000;
      if (new Date(base).getUTCDay() !== h.jour) continue;
      const debut = base + (Number(h.heure) || 0) * 3600000 + (Number(h.minute) || 0) * 60000;
      if (maintenant >= debut && maintenant < debut + duree) return { debut, fin: debut + duree };
    }
    return null;
  }
  const debut = Date.parse(s.debut);
  const fin = Date.parse(s.fin);
  if (Number.isFinite(debut) && Number.isFinite(fin) && maintenant >= debut && maintenant < fin) return { debut, fin };
  return null;
}
function soireeActive() {
  const f = tableau.soireeForcee();
  const prevue = soireeProgrammee();
  if (f && f.mode === 'off') return null;
  if (f && f.mode === 'on' && !prevue) { const s = SOIREES_THEME[0]; return { id: s.id, nom: s.nom, accent: s.accent, message: s.message, fin: f.fin }; }
  return prevue;
}
function soireeProgrammee() {
  const maintenant = Date.now();
  for (const s of SOIREES_THEME) {
    const f = fenetreSoiree(s, maintenant);
    if (f) {
      return { id: s.id, nom: s.nom || '', accent: /^#[0-9a-fA-F]{6}$/.test(s.accent || '') ? s.accent : null, message: s.message || '', fin: f.fin };
    }
  }
  return null;
}
let soireeSignature = null;
function diffuserSoiree() {
  const s = soireeActive();
  const signature = JSON.stringify(s);
  if (signature === soireeSignature) return;
  soireeSignature = signature;
  io.emit('soiree', s);
}
setInterval(diffuserSoiree, 15000);

/** Deux salons sont compatibles si l'un des deux est "all", ou s'ils sont identiques. */
function salonsCompatibles() {
  return true; // plus de zones : la mise en relation se fait uniquement par thème
}

/** Salon effectif d'un match : le plus précis des deux. */
function salonEffectif(a, b) {
  if (a === 'all') return b;
  return a;
}

/** Adresse IP du visiteur (derrière le proxy de Render / Cloudflare). */
function ipDuClient(socket) {
  const h = socket.handshake.headers;
  const brut = h['cf-connecting-ip'] || String(h['x-forwarded-for'] || '').split(',')[0] || socket.handshake.address || '';
  return String(brut).trim().replace(/^::ffff:/, '');
}

function retirerDeLaFile(id) {
  file = file.filter((x) => x !== id);
  queue_ecoute_speaker = queue_ecoute_speaker.filter((x) => x !== id);
  queue_ecoute_listener = queue_ecoute_listener.filter((x) => x !== id);
}

/** Casse la relation entre un utilisateur et son partenaire actuel. */
function quitterPartenaire(user, prevenir) {
  if (user.partner && user.salle) {
    for (const u of [user, users.get(user.partner)]) {
      const etat = u && signaleurs.get(cleDe(u));
      if (etat && !(user.salle.signalePar && user.salle.signalePar.has(u.id))) etat.serie = 0;
    }
  }
  if (user.salle && user.salle.save) clearTimeout(user.salle.save.minuteur);
  if (user.partner && user.salle && user.salle.debut) { tableau.noterDuree(user.salle.debut); user.salle.debut = 0; }
  // On garde 5 minutes le souvenir de cette discussion et ses messages : chacun pourra proposer de la reprendre.
  if (user.partner && user.salle && user.salle.theme !== 'ecoute' && !(user.salle.signalePar && user.salle.signalePar.size)) { // ni après un signalement
    const fin = Date.now() + RECENT_MS;
    const historique = user.salle.historique;
    recents.set(user.id, { avec: user.partner, theme: user.salle.theme, fin, propose: false, historique, noms: user.salle.noms });
    recents.set(user.partner, { avec: user.id, theme: user.salle.theme, fin, propose: false, historique, noms: user.salle.noms });
    const voisin = users.get(user.partner);
    if (!user.absent && user.socket) user.socket.emit('reprise_dispo', { ms: RECENT_MS });
    if (voisin && !voisin.absent) voisin.socket.emit('reprise_dispo', { ms: RECENT_MS });
    // Une demande de reprise restée en attente pendant qu'ils étaient occupés leur est présentée maintenant.
    setImmediate(() => { for (const u of [user, voisin]) if (u) livrerDemandeReprise(u); }); // après la mise à jour des états
  }
  user.messages.clear();
  user.attente.clear();
  user.quiz = null;
  user.score = 0;
  user.salle = null;
  user.suite = '';
  user.role = '';
  if (!user.partner) return;
  const autre = users.get(user.partner);
  user.partner = null;
  if (autre) {
    autre.partner = null;
    autre.messages.clear();
    autre.attente.clear();
    autre.quiz = null;
    autre.score = 0;
    autre.salle = null;
    autre.role = '';
    if (prevenir) autre.socket.emit('partner_left');
  }
}

/* Pseudos des discussions à deux : tirés au hasard, neutres, nouveaux à chaque discussion. Jamais dans Confessions. */
const NOMS_DUO = [['Lion', 'Baobab', 'Pélican', 'Dauphin', 'Flamant', 'Caméléon', 'Palmier', 'Éléphant', 'Buffle', 'Soleil', 'Aigle', 'Lamantin', 'Rônier', 'Colibri', 'Phare', 'Fromager'], ['vert', 'bleu', 'doré', 'rouge', 'orange', 'argenté', 'violet', 'blanc', 'malin', 'calme', 'rieur', 'discret', 'rêveur', 'curieux']];
/** Deux pseudos sans mot commun, et que l'autre n'a pas déjà dans « Mes discussions ». */
function tirerPseudos(a, b) {
  const au = (t) => t[crypto.randomInt(t.length)];
  const un = (pris, sauf) => {
    let n = null;
    for (let i = 0; i < 60; i++) { n = [au(NOMS_DUO[0]), au(NOMS_DUO[1])]; if (!pris.includes(n.join(' ')) && !(sauf && (n[0] === sauf[0] || n[1] === sauf[1]))) break; }
    return n;
  };
  const connus = (u) => (u.appareil ? liens.nomsDe(cleDe(u)) : []);
  const na = un(connus(b));
  return { [a.id]: na.join(' '), [b.id]: un(connus(a), na).join(' ') };
}
const pseudosPour = (u) => (u.salle && u.salle.noms ? { moi: u.salle.noms[u.id], lui: u.salle.noms[u.salle.ids.find((id) => id !== u.id)] } : null);

function associer(a, b, reprise, historique = [], lien, noms) {
  a.dernier = b.id;
  b.dernier = a.id;
  a.partner = b.id;
  b.partner = a.id;
  const salonCommun = salonEffectif(a.salon, b.salon);
  const theme = a.theme === 'libre' ? b.theme : a.theme;
  const indexSujet = Math.floor(Math.random() * THEMES[theme].length);
  const sujet = THEMES[theme][indexSujet];
  // questions du quiz et sujets déjà proposés dans cette discussion (pas de répétition)
  const salle = {
    id: crypto.randomUUID(), glace: reprise ? null : sujet,
    theme, usedQuestionIndices: new Set(), usedSujets: new Set([indexSujet]), dernierSujet: 0,
    ids: [a.id, b.id], historique, noms: noms || tirerPseudos(a, b),
    envois: { [a.id]: historique.filter((m) => m.de === a.id && !m.prive).length, [b.id]: historique.filter((m) => m.de === b.id && !m.prive).length },
    save: { etat: 'off', par: null, minuteur: null } // sauvegarde locale : off | demande | on
  };
  a.salle = salle;
  b.salle = salle;
  salle.debut = Date.now();
  tableau.noter('disc');
  tableau.noterTheme(theme);
  if (reprise) tableau.noter('retr');
  const charge = { salle: salle.id, room: salonCommun, theme, icebreaker: reprise ? null : sujet, reprise: Boolean(reprise), lien };
  for (const u of [a, b]) {
    for (const m of historique) if (!m.prive || m.de === u.id) u.messages.set(m.id, { text: m.texte.slice(0, 120), sender: m.de === u.id ? 'me' : 'them' }); // on peut répondre aux anciens messages
    u.socket.emit('matched', Object.assign({}, charge, { pseudos: pseudosPour(u) }, reprise ? { messages: filDuo(u), reactions: reactionsFil(u) } : null));
  }
}

/** Thème strict : on ne s'associe qu'avec exactement le même choix. */
function peuventMatcher(a, b) {
  const maintenant = Date.now();
  // On évite de remettre tout de suite les deux mêmes personnes ensemble, sauf si elles attendent depuis plus de 5 s.
  const attenteLongue = maintenant - (a.fileDepuis || 0) > 5000 && maintenant - (b.fileDepuis || 0) > 5000;
  return !a.absent && !b.absent && a.theme === b.theme
    && (attenteLongue || (a.dernier !== b.id && b.dernier !== a.id))
    && salonsCompatibles(a.salon, b.salon)
    && !pairBloquee(paire(cleDe(a), cleDe(b)));
}

/** Ne compare que les personnes du même thème (theme === null : tous les thèmes). */
function traiterFile(theme = null) {
  if (file.length < 2 || tableau.reglages.pause) return; // rien à associer, ou site en pause
  file = file.filter((id) => users.has(id));
  const ids = theme === null ? file.slice() : file.filter((id) => users.get(id).theme === theme);
  const pris = new Set();
  for (let i = 0; i < ids.length; i++) {
    if (pris.has(ids[i])) continue;
    const a = users.get(ids[i]);
    for (let j = i + 1; j < ids.length; j++) {
      if (pris.has(ids[j])) continue;
      const b = users.get(ids[j]);
      if (a.theme === b.theme && peuventMatcher(a, b)) {
        pris.add(ids[i]);
        pris.add(ids[j]);
        for (const u of [a, b]) if (u.fileDepuis) tableau.noterAttente(Date.now() - u.fileDepuis);
        associer(a, b);
        break;
      }
    }
  }
  if (pris.size) file = file.filter((id) => !pris.has(id));
}

function supprimer(user) {
  clearTimeout(user.minuteur);
  sortirGroupe(user);
  retirerDeLaFile(user.id);
  quitterPartenaire(user, true);
  users.delete(user.id);
  diffuserCompteur();
}

/* ------------------------------------------------------------
 * 5. Gestion des connexions
 * ---------------------------------------------------------- */
/** Rattache une socket à la session identifiée par son jeton : reprise de la salle ou nouvelle session. */
function rattacher(socket, token, empreinte) {
  let user = users.get(token);
  if (user) {
    const ancien = user.socket;
    clearTimeout(user.minuteur);
    user.minuteur = null;
    user.socket = socket;
    user.absent = false;
    user.absentDepuis = 0;
    if (ancien && ancien.id !== socket.id) {
      if (ancien.connected) ancien.emit('session_ailleurs'); // même session ouverte dans un autre onglet
      ancien.disconnect(true);
    }
  } else {
    user = {
      id: token, socket, empreinte,
      salon: 'all', theme: 'libre', partner: null, dernier: null, absent: false, absentDepuis: 0, minuteur: null,
      messages: new Map(), attente: new Map(), suite: '',
      blocages: 0, horodatages: [], dernierFind: 0, fileDepuis: 0, salle: null, quiz: null, score: 0,
      role: '', suivants: [], dernierWatch: 0
    };
    users.set(token, user);
  }
  return user;
}

/** Messages d'une room visibles par cette personne, après le dernier qu'elle a reçu (tous s'il est inconnu). */
const apresDernier = (liste, depuis) => liste.slice(liste.findIndex((m) => m.id === depuis) + 1);
const garder = (liste, message) => { liste.push(message); if (liste.length > REPRISE_MAX) liste.shift(); };
function filDuo(user, depuis) {
  // `prive` : message masqué, que seul son auteur voit (il ne doit pas le voir disparaître après une actualisation).
  return apresDernier(user.salle.historique.filter((m) => !m.prive || m.de === user.id), depuis).map((m) => ({
    id: m.id, moi: m.de === user.id, text: echapperHtml(texteVu(m, user)), modifie: Boolean(m.modifie),
    replyTo: m.cite ? { id: m.cite.id, text: echapperHtml(m.cite.texte), sender: m.cite.de === user.id ? 'me' : 'them' } : null
  }));
}
const reactionsFil = (user) => user.salle.historique.filter((m) => m.reactions && m.reactions.size && (!m.prive || m.de === user.id)).map((m) => reactionsDuo(m, user));
/** Réactions d'un message à deux, vues par `pour`. */
function reactionsDuo(message, pour) {
  const comptes = {};
  for (const emoji of message.reactions.values()) comptes[emoji] = (comptes[emoji] || 0) + 1;
  return { id: message.id, comptes, moi: message.reactions.get(pour.id) || null };
}
function filGroupe(g, user, depuis) {
  const visible = (cle) => cle === cleDe(user) || !pairBloquee(paire(cleDe(user), cle));
  // Uniquement ce qui a été écrit depuis son arrivée, sans les personnes signalées.
  const liste = g.historique.filter((m) => m.n > user.groupeN && (m.de === user.id || (!m.prive && visible(m.cle))));
  const messages = apresDernier(liste, depuis).map((m) => ({
    id: m.id, moi: m.de === user.id, mid: m.mid, pseudo: m.pseudo, text: echapperHtml(texteVu(m, user)), modifie: Boolean(m.modifie),
    replyTo: m.cite && visible(m.cite.cle) ? { id: m.cite.id, mid: m.cite.mid, pseudo: m.cite.pseudo, text: echapperHtml(m.cite.texte) } : null
  }));
  const reactions = [];
  for (const m of liste) {
    const extrait = g.extraits.get(m.id);
    if (extrait && extrait.reactions.size) reactions.push(etatReactions(m.id, extrait, user));
  }
  return { messages, reactions, modifies: modifies(liste, user) };
}
/** État complet d'une session : room en cours et messages manqués depuis `depuis`. */
function etatSession(user, depuis) {
  const autre = user.partner && user.salle && users.get(user.partner);
  const g = user.groupe && groupes.get(user.groupe);
  const recent = !autre && recents.get(user.id);
  return {
    state: autre ? 'matched' : 'none',
    salle: autre ? user.salle.id : null,
    pseudos: autre ? pseudosPour(user) : null,
    theme: user.theme === 'libre' && autre ? user.salle.theme : user.theme,
    role: autre ? (user.role || '') : '',
    room: autre ? salonEffectif(user.salon, autre.salon) : user.salon,
    away: Boolean(autre && autre.absent),
    save: autre ? user.salle.save.etat : 'off',
    icebreaker: autre ? (user.salle.glace || null) : null,
    messages: autre ? filDuo(user, depuis) : [],
    modifies: autre ? modifies(user.salle.historique.filter((m) => !m.prive || m.de === user.id), user) : [],
    reactions: autre ? reactionsFil(user) : [],
    causerie: g ? Object.assign(etatGroupe(g, user), filGroupe(g, user, depuis)) : null,
    reprise: recent && recent.fin > Date.now() ? recent.fin - Date.now() : 0
  };
}
/** Envoie au client l'état de sa session : room en cours, messages manqués, quiz, compteur. */
function synchroniser(user, depuis) {
  const socket = user.socket;
  const partenaireActuel = user.partner && users.get(user.partner);
  socket.emit('session', etatSession(user, depuis));
  if (!partenaireActuel) livrerDemandeReprise(user);
  livrerDemandesLiens(user);
  if (partenaireActuel && !partenaireActuel.absent) partenaireActuel.socket.emit('partner_back');
  for (const message of user.attente.values()) livrer(user, message);
  envoyerQuiz(user);
  if (partenaireActuel) envoyerEtatSauvegarde(user);
  socket.emit('online_count', enLigne());
  socket.emit('soiree', soireeActive());
}

/** Connexion perdue : la salle reste ouverte GRACE_MS, l'interlocuteur voit « Reconnexion... ». */
function marquerAbsent(user) {
  if (user.absent) return;
  user.absent = true;
  user.absentDepuis = Date.now();
  retirerDeLaFile(user.id);
  const autre = user.partner && users.get(user.partner);
  if (autre && !autre.absent) autre.socket.emit('partner_away');
  clearTimeout(user.minuteur);
  user.minuteur = setTimeout(() => supprimer(user), user.groupe ? GRACE_GROUPE_MS : GRACE_MS);
  diffuserCompteur();
}

/* ------------------------------------------------------------
 * 4 bis. Signalements, bannissements (2 h), sauvegarde par consentement
 * ---------------------------------------------------------- */
const rapports = [];               // signalements, du plus récent au plus ancien
let compteurRapports = 0;
const temoins = new Map();         // Causerie : clé signalée -> Map(clé du signaleur -> { emp, t, rapport })
const MOTIFS = ['harcelement', 'sexuel', 'arnaque', 'mineur', 'autre', 'moquerie', 'drague', 'infos'];
const LIBELLES_MOTIFS = { harcelement: 'Harcèlement / insultes', sexuel: 'Contenu sexuel', arnaque: 'Arnaque / spam', mineur: 'Possible mineur', autre: 'Autre',
  comportement: 'Comportement ou signalements abusifs', // suspension d'un signaleur, décidée dans /admin
  moquerie: 'Moquerie / jugement', drague: 'Drague / déplacé', infos: 'Demande d’infos perso' };
const hashCourt = (empreinte) => String(empreinte).slice(0, 8);

/* --- Sanctions : uniquement des identifiants hachés et des dates, jamais de message --- */
const FICHIER_SANCTIONS = process.env.SANCTIONS_FILE || path.join(__dirname, 'data', 'sanctions.json');
// Render gratuit efface les fichiers à chaque redémarrage : Upstash Redis (gratuit) les conserve.
const UPSTASH_URL = String(process.env.UPSTASH_REDIS_REST_URL || '').trim().replace(/\/+$/, '');
const UPSTASH_TOKEN = String(process.env.UPSTASH_REDIS_REST_TOKEN || '').trim();
const CLE_DISTANTE = 'waxtaan:sanctions';
const sanctions = new Map(); // 'a:'/'s:'/'i:' + hash -> { type: 'signalement', fin }
const signaleurs = new Map(); // clé -> { dates, quarantaineJusqua, serie, protegeJusqua }

const hacher = (genre, valeur) => crypto.createHmac('sha256', SEL).update(genre + ':' + valeur).digest('hex').slice(0, 32);
const cleSession = (u) => 's:' + hacher('session', u.id);
const cleDe = (u) => (u.appareil ? 'a:' + hacher('appareil', u.appareil) : cleSession(u));

function finSanction(cles) {
  let fin = 0;
  for (const cle of cles) {
    const x = sanctions.get(cle);
    if (x && x.fin > fin) fin = x.fin;
  }
  return fin > Date.now() ? fin : 0;
}
function poserSanction(cle, motif, ms, lot) {
  const actuel = sanctions.get(cle);
  if (actuel && actuel.fin > Date.now() + ms) return; // une suspension plus longue est déjà en place
  sanctions.set(cle, { type: 'signalement', fin: Date.now() + ms, motif, lot });
  sauverBientot();
}

function fusionner(donnees) {
  for (const [cle, x] of Object.entries((donnees && donnees.sanctions) || {})) {
    const actuel = sanctions.get(cle);
    // Seuls les bans par signalement sont repris (les anciennes mises à l'écart sont abandonnées).
    if (x && x.type !== 'discret' && x.fin > Date.now() && (!actuel || actuel.fin < x.fin)) sanctions.set(cle, { type: 'signalement', fin: x.fin, motif: x.motif, lot: x.lot });
  }
}
async function upstash(commande) {
  const r = await fetch(UPSTASH_URL, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + UPSTASH_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(commande),
    signal: AbortSignal.timeout(5000)
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return (await r.json()).result;
}
let distantLu = false; // on n'écrit jamais dans Upstash avant de l'avoir lu (sinon on effacerait les bans)
async function lireDistant() {
  if (!UPSTASH_URL || distantLu) return;
  try {
    const valeur = await upstash(['GET', CLE_DISTANTE]);
    if (valeur) fusionner(JSON.parse(valeur));
    distantLu = true;
  } catch (err) { console.warn('[waxtaan] Sanctions : lecture Upstash impossible (' + err.message + ')'); }
}
async function chargerSanctions() {
  try { fusionner(JSON.parse(await fs.promises.readFile(FICHIER_SANCTIONS, 'utf8'))); }
  catch (err) { if (err.code !== 'ENOENT') console.warn('[waxtaan] Sanctions : fichier illisible (' + err.message + ')'); }
  await lireDistant();
  console.log(`[waxtaan] Sanctions rechargées : ${sanctions.size}${UPSTASH_URL ? ' (Upstash)' : ' (fichier local : perdu à chaque redémarrage sur Render gratuit)'}`);
  if (!process.env.SALT_SECRET) console.warn('[waxtaan] SALT_SECRET absent : les bans ne seront PAS reconnus après un redémarrage.');
}
let minuterieSauvegarde = null;
let ecritures = Promise.resolve();
function sauver() {
  clearTimeout(minuterieSauvegarde);
  minuterieSauvegarde = null;
  ecritures = ecritures.then(async () => {
    await lireDistant();
    const json = JSON.stringify({ sanctions: Object.fromEntries(sanctions) });
    try {
      await fs.promises.mkdir(path.dirname(FICHIER_SANCTIONS), { recursive: true });
      await fs.promises.writeFile(FICHIER_SANCTIONS + '.tmp', json);
      await fs.promises.rename(FICHIER_SANCTIONS + '.tmp', FICHIER_SANCTIONS);
    } catch (err) { console.warn('[waxtaan] Sanctions : écriture du fichier impossible (' + err.message + ')'); }
    if (UPSTASH_URL && distantLu) {
      try { await upstash(['SET', CLE_DISTANTE, json]); }
      catch (err) { console.warn('[waxtaan] Sanctions : écriture Upstash impossible (' + err.message + ')'); }
    }
  });
  return ecritures;
}
function sauverBientot() {
  if (!minuterieSauvegarde) minuterieSauvegarde = setTimeout(sauver, 500);
}

const liens = require('./liens')({ upstash, upstashActif: Boolean(UPSTASH_URL) }); // « Mes dernières discussions », 48 h

function finBan(user) {
  const cles = [cleDe(user), cleSession(user)];
  // Un signaleur en série n'est jamais touché par le ban de son adresse IP (souvent partagée).
  const etat = signaleurs.get(cles[0]);
  if (BAN_IP && !(etat && etat.protegeJusqua > Date.now())) cles.push('i:' + user.empreinte);
  return finSanction(cles);
}
function signalerBan(user) {
  const fin = finBan(user);
  if (fin && user.socket) {
    const restantMs = fin - Date.now();
    const x = [cleDe(user), cleSession(user), 'i:' + user.empreinte].map((c) => sanctions.get(c)).find((y) => y && y.fin === fin);
    user.socket.emit('banned', { motif: 'signalement', libelle: (x && LIBELLES_MOTIFS[x.motif]) || '', restantMs, minutes: Math.max(1, Math.ceil(restantMs / 60000)) });
  }
  return fin;
}
/** Suspend les identifiants donnés (2 h par défaut) ; coupe les discussions en cours et affiche la suspension. */
function bannir(cles, motif, ms = BAN_MS) {
  for (const cle of cles) liens.effacerDe(cle); // une personne suspendue ne peut plus être retrouvée
  const lot = crypto.randomBytes(6).toString('hex'); // une décision = une ligne dans « Suspensions »
  for (const cle of cles) poserSanction(cle, motif, ms, lot);
  for (const u of users.values()) {
    if (cles.includes(cleDe(u)) || cles.includes(cleSession(u)) || (BAN_IP && cles.includes('i:' + u.empreinte))) {
      if (!finBan(u)) continue;
      retirerDeLaFile(u.id);
      quitterPartenaire(u, true);
      sortirGroupe(u, 'Un membre a été retiré du groupe.');
      if (!u.absent) signalerBan(u);
    }
  }
}

/**
 * Règles communes aux signalements (1-à-1 et Causerie) : un seul par paire, garde-fou anti-rafale, série.
 * « cible » : { emp, cles }. Renvoie { rapport, quarantaine, serie } ; rapport = null si le signalement est ignoré.
 */
function enregistrerSignalement(user, cible, motif, theme, messages) {
  const maintenant = Date.now();
  const moi = cleDe(user);
  const lui = cible.cles[0];
  const couple = paire(moi, lui);
  const dejaSignale = pairBloquee(couple);
  blockedPairs.set(couple, maintenant + BLOCAGE_MS);
  liens.effacerEntre(moi, lui);
  if (moi === lui || dejaSignale) return { rapport: null, quarantaine: false, serie: false };

  let etat = signaleurs.get(moi);
  if (!etat) { etat = { dates: [], quarantaineJusqua: 0, serie: 0, protegeJusqua: 0 }; signaleurs.set(moi, etat); }
  etat.dates = etat.dates.filter((t) => maintenant - t < RAFALE_MS);
  if (etat.dates.length >= RAFALE_MAX) etat.quarantaineJusqua = maintenant + QUARANTAINE_MS;
  etat.dates.push(maintenant);
  const quarantaine = etat.quarantaineJusqua > maintenant;
  etat.serie += 1;
  let serie = false;
  if (etat.serie >= SERIE_MAX) {
    serie = true;
    etat.serie = 0;
    etat.protegeJusqua = maintenant + BAN_MS;
    // Aucune pénalité : compteur de « Suivant » remis à zéro, passage en tête de file.
    user.suivants = [];
    user.blocages = 0;
    user.dernierFind = 0;
    user.prioritaire = true;
  }
  // Gardé en mémoire vive 48 h au plus, jamais écrit sur disque.
  const rapport = {
    id: ++compteurRapports, date: maintenant, motif, theme,
    rapporteur: hashCourt(user.empreinte), cible: hashCourt(lui.slice(2)), // l'appareil, pas l'adresse : deux voisins n'ont pas le même numéro
    cles: [...cible.cles], clesSignaleur: [moi, cleSession(user)], signaleurSuspendu: '', statut: 'en attente', rafale: quarantaine, messages
  };
  rapports.unshift(rapport);
  tableau.noter('sig');
  tableau.noterDans('mo', motif);
  setImmediate(() => tableau.alerter(motif, LIBELLES_MOTIFS[motif] || motif));
  if (rapports.length > RAPPORTS_MAX) rapports.length = RAPPORTS_MAX;
  return { rapport, quarantaine, serie };
}
/** Identifiants à bannir : appareil, session, et hash de l'IP sauf si un signaleur partage cette adresse. */
function clesDeBan(cible, adressesSignaleurs) {
  const cles = [...cible.cles];
  if (BAN_IP && !adressesSignaleurs.includes(cible.emp)) cles.push('i:' + cible.emp);
  return cles;
}

/* ------------------------------------------------------------
 * 4 ter. Causerie (max 5) : rooms éphémères, uniquement en mémoire vive
 * ---------------------------------------------------------- */
const groupes = new Map(); // id -> { id, membres: Set, fiches: Map(mid -> fiche), historique, extraits: Map(id -> citation), seulDepuis }

// Thèmes de la Causerie et questions brise-glace (une par room, choisie à sa création)
const CZ_THEMES = {
  foot: { nom: 'Foot', glaces: ['Ton meilleur souvenir avec les Lions ?', 'Quel joueur sénégalais te fait lever de ta chaise ?', 'Navétanes ou grands championnats : tu suis quoi ?', 'Quel est ton club, et pourquoi lui ?', 'Quel match t’a fait pleurer ?', 'Tu es sélectionneur : qui laisses-tu sur le banc ?', 'Quelle est la pire équipe à supporter, et pourquoi la tienne ?', 'Quel but n’oublieras-tu jamais ?'] },
  musique: { nom: 'Musique', glaces: ['Le morceau que tu écoutes en boucle en ce moment ?', 'Mbalax, rap galsen ou afrobeat ?', 'Quel artiste sénégalais mérite d’être plus connu ?', 'La chanson qui te rappelle la maison ?', 'Quel morceau est interdit chez toi ?', 'Tu choisis la musique du mariage : premier titre ?', 'Quelle chanson as-tu honte de connaître par cœur ?', 'Quel artiste est trop surcoté ?'] },
  diaspora: { nom: 'Diaspora', glaces: ['Qu’est-ce qui te manque le plus du pays ?', 'Tu cuisines quoi quand le mal du pays arrive ?', 'La plus grande surprise en arrivant ailleurs ?', 'Un conseil pour quelqu’un qui vient de partir ?', 'Quel malentendu drôle t’est arrivé là-bas ?', 'Qu’y a-t-il toujours dans ta valise retour ?', 'Rentrer un jour : oui, non, peut-être ?', 'Qu’est-ce qui t’a rendu fier d’être sénégalais loin du pays ?'] },
  tech: { nom: 'Tech & Études', glaces: ['Tu étudies ou tu bosses sur quoi en ce moment ?', 'Quelle appli tu aimerais voir naître au Sénégal ?', 'Ton astuce pour réviser sans décrocher ?', 'Quelle compétence veux-tu apprendre cette année ?', 'Quelle application supprimerais-tu de la planète ?', 'L’IA va-t-elle nous rendre plus malins ou plus paresseux ?', 'Ta pire excuse pour un devoir ou un projet en retard ?', 'Ton pire message envoyé à la mauvaise personne ?'] },
  conseils: { nom: 'Conseils & Vie', glaces: ['Le meilleur conseil qu’on t’ait donné ?', 'Qu’est-ce qui t’a fait du bien cette semaine ?', 'Une habitude qui a changé tes journées ?', 'Sur quoi aimerais-tu un avis honnête ?', 'Quel est le pire conseil qu’on t’ait donné ?', 'Une amitié peut-elle survivre à une dette ?', 'À quoi reconnais-tu un vrai ami ?', 'Qu’est-ce que tu remets toujours à demain ?'] },
  films: { nom: 'Films & Séries', glaces: ['Quel film peux-tu revoir dix fois ?', 'Quel film t’a fait pleurer sans que tu l’avoues ?', 'Quelle fin de film changerais-tu ?', 'Quel film t’a fait dormir alors que tout le monde l’adore ?', 'Quel acteur jouerait ta vie ?', 'Quelle réplique cites-tu tout le temps ?', 'Quel film sénégalais conseillerais-tu à un étranger ?', 'Regarder un film au téléphone : crime ou pratique ?', 'Quel méchant préfères-tu au héros ?', 'Quel film t’a fait changer d’avis sur quelque chose ?', 'Film d’horreur : seul dans le noir ou jamais ?', 'Quelle histoire de ton quartier mériterait un film ?'] },
  livres: { nom: 'Livres', glaces: ['Quel livre t’a empêché de dormir ?', 'Quel livre as-tu fait semblant d’avoir lu ?', 'Quel personnage de roman aimerais-tu rencontrer ?', 'Quel livre lu à l’école as-tu fini par aimer ?', 'Papier, téléphone ou audio ?', 'Quel livre offrirais-tu à quelqu’un qui ne lit jamais ?', '« Une si longue lettre » : que t’en reste-t-il ?', 'Quelle première phrase t’a marqué ?', 'Quel livre a changé ta façon de voir la famille ?', 'Abandonnes-tu un livre ennuyeux ou vas-tu au bout ?', 'Quel auteur africain faut-il lire en premier ?', 'Si tu écrivais un livre, quel en serait le titre ?'] },
  kdrama: { nom: 'K-drama', glaces: ['Quel K-drama t’a fait passer une nuit blanche ?', 'Second rôle ou rôle principal : pour qui craques-tu ?', 'Quel K-drama conseillerais-tu à un débutant ?', 'Quelle fin t’a mis en colère ?', 'Quel plat coréen as-tu voulu goûter à cause d’une série ?', 'Quelle scène sous la pluie n’oublieras-tu jamais ?', 'Quel personnage a la pire belle-mère ?', 'Combien de mots coréens connais-tu grâce aux séries ?', 'Romance, thriller ou historique ?', 'Quelle musique de série écoutes-tu encore ?', 'Un K-drama tourné à Dakar : raconte l’histoire.', 'Quel couple aurait dû finir ensemble ?'] },
  libre: { nom: 'Libre', glaces: ['Ataya : le premier, le deuxième ou le troisième verre ?', 'Raconte ta journée en trois mots.', 'Le plat que tu ne refuses jamais ?', 'Dakar, ta région ou l’étranger : tu écris d’où ?', 'Quelle phrase ta mère répète-t-elle tout le temps ?', 'Quel talent inutile possèdes-tu ?', 'Un million tombe du ciel : première dépense ?', 'Quel mensonge d’enfance n’as-tu jamais avoué ?'] }
};
const jeux = require('./jeux')({ users, groupes, bloques: (a, b) => pairBloquee(paire(cleDe(a), cleDe(b))),
  signalerQuestion(question, reponse) { // arrive dans /admin → Suggestions, sans dire qui l'a signalée
    const texte = ('Question de quiz à vérifier : « ' + question + ' » Réponse donnée : ' + reponse).slice(0, SUGG_MAX);
    if (suggestions.some((x) => x.texte === texte)) return;
    suggestions.unshift({ id: ++compteurSuggestions, date: Date.now(), categorie: 'probleme', texte, emp: '' });
    if (suggestions.length > SUGG_MEMOIRE_MAX) suggestions.length = SUGG_MEMOIRE_MAX;
  }
}); // quiz, devinettes, « Tu préfères », mot mystère
const themeCauserie = (t) => (typeof t === 'string' && Object.prototype.hasOwnProperty.call(CZ_THEMES, t) ? t : 'libre');
const REACTIONS = ['👍', '❤️', '😂', '🔥'];

const PSEUDOS = ['teranga', 'ndar', 'dakar', 'thies', 'baobab', 'ataya', 'jamm', 'gaynde', 'kaolack', 'casa', 'saly', 'sunugal'];
const pseudoHasard = () => PSEUDOS[crypto.randomInt(PSEUDOS.length)] + crypto.randomInt(10, 999);
function pseudoValide(brut, user) {
  const p = String(brut || '').trim().replace(/^@+/, '');
  if (!/^[A-Za-z0-9_]{3,16}$/.test(p) || /waxtaan|admin|modo(?!u)|moderat/i.test(p)) return pseudoHasard();
  const lisible = p.replace(/_/g, ' ');
  // Un pseudo ne doit contenir ni numéro, ni réseau social, ni expression filtrée.
  if (contenuInterdit(lisible) || contientContact(lisible, { ...user, suite: '' }) || /\d{7,}/.test(p)) return pseudoHasard();
  return p;
}

const groupeMax = () => tableau.reglages.causerieMax;
const fichesPresentes = (g) => [...g.fiches.values()].filter((f) => g.membres.has(f.userId) && f.present);
function etatGroupe(g, user) {
  return { max: Math.max(groupeMax(), g.membres.size), theme: g.theme, themeNom: CZ_THEMES[g.theme].nom, briseGlace: g.briseGlace, moi: { mid: user.mid, pseudo: user.pseudo }, membres: fichesPresentes(g).map((f) => ({ mid: f.mid, pseudo: f.pseudo })), jeu: jeux.vue(g, user) };
}
function diffuserGroupe(g, info, sauf) {
  for (const id of g.membres) {
    const u = users.get(id);
    if (!u || u.absent || id === sauf) continue;
    u.socket.emit('causerie_etat', etatGroupe(g, u));
    if (info) u.socket.emit('causerie_info', typeof info === 'string' ? { texte: info } : info);
  }
}
function compatibleGroupe(user, g) {
  if (![...g.membres].some((id) => users.has(id) && !users.get(id).absent)) return false; // que des places réservées : personne à qui parler
  for (const id of g.membres) {
    const autre = users.get(id);
    if (autre && pairBloquee(paire(cleDe(user), cleDe(autre)))) return false; // quelqu'un que j'ai signalé (ou l'inverse)
  }
  return true;
}
/**
 * La room la plus remplie qui a encore une place, d'abord dans le thème choisi.
 * `large` (ou thème « Libre », qui accepte tout) : à défaut, la plus remplie des autres thèmes, pour ne laisser personne seul.
 */
function meilleurGroupe(user, sauf, large) {
  const theme = themeCauserie(user.themeGroupe);
  const max = groupeMax();
  const vise = Math.min(GROUPE_VISE, max);
  // La plus remplie sous 6 ; à défaut (toutes à 6 ou plus), la moins remplie.
  const mieux = (a, b) => (!b ? true : (a.membres.size < vise) !== (b.membres.size < vise) ? a.membres.size < vise : a.membres.size < vise ? a.membres.size > b.membres.size : a.membres.size < b.membres.size);
  let choix = null;
  let secours = null;
  for (const g of groupes.values()) {
    if (g.id === sauf || !g.membres.size || g.membres.size >= max || !compatibleGroupe(user, g)) continue;
    if (g.theme === theme) { if (mieux(g, choix)) choix = g; } else if (mieux(g, secours)) secours = g;
  }
  return choix || (large || theme === 'libre' ? secours : null);
}
function entrerGroupe(user, sauf, info, large) {
  let g = meilleurGroupe(user, sauf, large);
  if (!g) {
    const theme = themeCauserie(user.themeGroupe);
    const glaces = CZ_THEMES[theme].glaces;
    g = { id: crypto.randomUUID(), theme, briseGlace: glaces[crypto.randomInt(glaces.length)], membres: new Set(), fiches: new Map(), historique: [], n: 0, extraits: new Map(), seulDepuis: 0 };
    groupes.set(g.id, g);
  }
  const pris = new Set(fichesPresentes(g).map((f) => f.pseudo.toLowerCase()));
  let pseudo = user.pseudo || pseudoHasard();
  while (pris.has(pseudo.toLowerCase())) pseudo = pseudo.slice(0, 14) + crypto.randomInt(10, 99);
  user.pseudo = pseudo;
  user.mid = crypto.randomUUID().slice(0, 8);
  user.groupe = g.id;
  user.groupeN = g.n; // il ne verra que les messages écrits après son arrivée
  user.aSignaleDansGroupe = false;
  g.membres.add(user.id);
  tableau.noter('cz');
  tableau.noterDans('czt', g.theme);
  g.fiches.set(user.mid, { mid: user.mid, userId: user.id, pseudo, emp: user.empreinte, cles: [cleDe(user), cleSession(user)], present: true });
  if (g.fiches.size > 30) g.fiches.delete(g.fiches.keys().next().value);
  g.seulDepuis = g.membres.size === 1 ? Date.now() : 0;
  if (!user.absent) {
    user.socket.emit('causerie_etat', etatGroupe(g, user));
    if (info) user.socket.emit('causerie_info', { texte: info });
  }
  diffuserGroupe(g, { texte: '@' + pseudo + ' a rejoint la causerie.', entre: pseudo }, user.id);
  return g;
}
function sortirGroupe(user, annonce) {
  const g = user.groupe && groupes.get(user.groupe);
  user.groupe = null;
  user.recentsGroupe = [];
  if (!g) return null;
  // La série de signalements s'arrête si l'on quitte une room sans avoir signalé personne.
  const etat = signaleurs.get(cleDe(user));
  if (etat && !user.aSignaleDansGroupe) etat.serie = 0;
  if (user.ecritGroupe) signalerEcriture(g, user, false);
  g.membres.delete(user.id);
  const fiche = g.fiches.get(user.mid);
  if (fiche) fiche.present = false; // gardée le temps de la room : on peut signaler quelqu'un qui vient de partir
  if (!g.membres.size) groupes.delete(g.id); // 0/5 : supprimée immédiatement
  else {
    g.seulDepuis = g.membres.size === 1 ? Date.now() : 0;
    diffuserGroupe(g, annonce === undefined ? { texte: '@' + user.pseudo + ' est parti.', part: user.pseudo } : annonce);
  }
  jeux.depart(g);
  return g.id;
}
/** Retire les mentions des membres présents avant de chercher un réseau social ou un numéro. */
function sansMentions(g, texte) {
  const presents = new Set(fichesPresentes(g).map((f) => f.pseudo.toLowerCase()));
  return texte.replace(/@([A-Za-z0-9_]{3,16})(?![A-Za-z0-9_]|\.[A-Za-z0-9_])/g, (tout, p) => (presents.has(p.toLowerCase()) ? ' ' : tout));
}
/** Réactions d'un message telles que cette personne doit les voir (sans celles des personnes signalées). */
function etatReactions(id, message, pour) {
  const comptes = {};
  for (const r of message.reactions.values()) {
    if (pairBloquee(paire(cleDe(pour), r.cle))) continue;
    comptes[r.emoji] = (comptes[r.emoji] || 0) + 1;
  }
  return { id, comptes, moi: message.reactions.get(pour.mid)?.emoji || null };
}
/** « @pseudo écrit… » : relayé aux autres membres, sauf entre deux personnes dont l'une a signalé l'autre. */
function signalerEcriture(g, user, actif) {
  user.ecritGroupe = actif;
  // À partir de 7, la page écrit « Plusieurs personnes écrivent… » : inutile d'en annoncer plus de trois à la fois.
  if (actif && g.membres.size > GROUPE_VISE && [...g.membres].filter((id) => id !== user.id && users.has(id) && users.get(id).ecritGroupe && Date.now() - (users.get(id).ecritDepuis || 0) < 4000).length >= 3) return;
  for (const id of g.membres) {
    const autre = users.get(id);
    if (!autre || autre.absent || id === user.id || pairBloquee(paire(cleDe(autre), cleDe(user)))) continue;
    autre.socket.emit('causerie_ecrit', { mid: user.mid, pseudo: user.pseudo, actif });
  }
}
/** Anti-flood doux propre au groupe : le même message pour la 3e fois en 30 s est refusé, sans sanction. */
function repeteTrop(user, texte) {
  const maintenant = Date.now();
  user.recentsGroupe = (user.recentsGroupe || []).filter((r) => maintenant - r.t < 30000);
  if (user.recentsGroupe.filter((r) => r.texte === texte).length >= 2) return true;
  user.recentsGroupe.push({ texte, t: maintenant });
  return false;
}
/** Toutes les 2 s : une personne seule depuis un moment rejoint une room active qui a de la place. */
function regrouperSeuls() {
  for (const g of [...groupes.values()]) {
    if (!groupes.has(g.id) || g.membres.size !== 1 || Date.now() - g.seulDepuis < GROUPE_SEUL_MS) continue;
    const user = users.get([...g.membres][0]);
    if (!user || user.absent) continue;
    const large = Date.now() - g.seulDepuis >= GROUPE_LARGE_MS;
    const cible = meilleurGroupe(user, g.id, large);
    if (!cible) continue;
    sortirGroupe(user, '');
    entrerGroupe(user, g.id, cible.theme === g.theme ? 'Tu as rejoint un autre groupe.' : 'Personne d’autre dans ce thème pour l’instant : te voici dans la causerie ' + CZ_THEMES[cible.theme].nom + '.', large);
  }
}
setInterval(regrouperSeuls, 2000);

/* --- Salon « Écoute & Bienveillance » : tout en mémoire vive, aucun message conservé --- */
const ecouteRestrictions = new Map(); // 'p:e:'+empreinte / 'p:t:'+jeton (pause) et 'b:e:' / 'b:t:' (rôle d'écoutant bloqué) -> fin

function finRestrictionEcoute(type, user) {
  const fin = Math.max(ecouteRestrictions.get(type + ':e:' + user.empreinte) || 0, ecouteRestrictions.get(type + ':t:' + user.id) || 0);
  return fin > Date.now() ? fin : 0;
}
function poserRestrictionEcoute(type, user, dureeMs) {
  const fin = Date.now() + dureeMs;
  ecouteRestrictions.set(type + ':e:' + user.empreinte, fin);
  ecouteRestrictions.set(type + ':t:' + user.id, fin);
}
const minutesRestantes = (fin) => Math.max(1, Math.ceil((fin - Date.now()) / 60000));

/** Un écoutant qui quitte une discussion : 3 départs en moins de 30 s déclenchent une pause. */
function compterSuivantEcoute(user) {
  const maintenant = Date.now();
  user.suivants = user.suivants.filter((t) => maintenant - t < ECOUTE_SUIVANT_FENETRE_MS);
  user.suivants.push(maintenant);
  if (user.suivants.length >= ECOUTE_SUIVANT_MAX) {
    user.suivants = [];
    poserRestrictionEcoute('p', user, ECOUTE_PAUSE_MS);
  }
}

/** Associe un speaker et un listener : le salon Écoute n'a ni quiz, ni sujets, ni sauvegarde, ni reprise. */
function associerEcoute(speaker, listener) {
  speaker.dernier = listener.id;
  listener.dernier = speaker.id;
  speaker.partner = listener.id;
  listener.partner = speaker.id;
  speaker.role = 'speaker';
  listener.role = 'listener';
  const salle = {
    theme: 'ecoute', usedQuestionIndices: new Set(), usedSujets: new Set(), dernierSujet: 0,
    ids: [speaker.id, listener.id], historique: [],
    save: { etat: 'off', par: null, minuteur: null }
  };
  speaker.salle = salle;
  listener.salle = salle;
  salle.debut = Date.now();
  tableau.noter('disc');
  tableau.noter('conf');
  tableau.noterTheme('ecoute');
  speaker.socket.emit('matched', { room: 'all', theme: 'ecoute', icebreaker: null, reprise: false, role: 'speaker' });
  listener.socket.emit('matched', { room: 'all', theme: 'ecoute', icebreaker: null, reprise: false, role: 'listener' });
}

/** Appariement strict speaker <-> listener, dans l'ordre d'arrivée (FIFO) de chaque file. */
function traiterEcoute() {
  if (tableau.reglages.pause) return;
  queue_ecoute_speaker = queue_ecoute_speaker.filter((id) => users.has(id) && !users.get(id).absent);
  queue_ecoute_listener = queue_ecoute_listener.filter((id) => users.has(id) && !users.get(id).absent);
  if (!queue_ecoute_speaker.length || !queue_ecoute_listener.length) return;
  const pris = new Set();
  for (const idS of queue_ecoute_speaker.slice()) {
    const s = users.get(idS);
    const idL = queue_ecoute_listener.find((id) => {
      if (pris.has(id)) return false;
      const l = users.get(id);
      return !finRestrictionEcoute('b', l) && !finRestrictionEcoute('p', l) && peuventMatcher(s, l);
    });
    if (!idL) continue;
    pris.add(idS);
    pris.add(idL);
    associerEcoute(s, users.get(idL));
  }
  if (pris.size) {
    queue_ecoute_speaker = queue_ecoute_speaker.filter((id) => !pris.has(id));
    queue_ecoute_listener = queue_ecoute_listener.filter((id) => !pris.has(id));
  }
}

/** Compteurs diffusés aux écrans du salon Écoute : uniquement la taille des deux files, au plus toutes les 4 s. */
let derniereCleCompteursEcoute = '';
function compteursEcoute() {
  return { speakers: queue_ecoute_speaker.length, listeners: queue_ecoute_listener.length };
}
setInterval(() => {
  const ecran = io.sockets.adapter.rooms.get('ecoute_ecran');
  if (!ecran || !ecran.size) return;
  const c = compteursEcoute();
  const cle = c.speakers + ':' + c.listeners;
  if (cle === derniereCleCompteursEcoute) return;
  derniereCleCompteursEcoute = cle;
  io.to('ecoute_ecran').emit('ecoute_compteurs', c);
}, ECOUTE_COMPTEURS_MS);

/** Présente à une personne libre la demande de reprise qui l'attendait (si le demandeur est toujours libre). */
function livrerDemandeReprise(u) {
  const d = reprises.get(u.id);
  if (!d || d.exp <= Date.now() || u.absent || u.partner || u.groupe) return;
  const demandeur = users.get(d.de);
  if (demandeur && !demandeur.absent && !demandeur.partner) u.socket.emit('reprise_demande');
}

/** Reprise : met en relation deux personnes qui venaient d'échanger, si tout est encore valide. */
function conclureReprise(a, idB, quitterSiOccupe) {
  const b = users.get(idB);
  const ra = recents.get(a.id);
  const rb = recents.get(idB);
  const maintenant = Date.now();
  // Le souvenir de l'un des deux suffit : celui qui était occupé avec un autre a déjà un souvenir plus récent.
  const r = (ra && ra.avec === idB && ra.fin > maintenant) ? ra : (rb && rb.avec === a.id && rb.fin > maintenant) ? rb : null;
  const valide = b && !b.absent && !a.absent && (quitterSiOccupe || !a.partner) && !b.partner && r
    && !finBan(a) && !finBan(b) && !pairBloquee(paire(cleDe(a), cleDe(b)));
  if (!valide) {
    a.socket.emit('reprise_etat', { etat: 'indispo' });
    if (b && !b.absent) b.socket.emit('reprise_etat', { etat: 'indispo' });
    return;
  }
  sortirGroupe(a); sortirGroupe(b);
  if (a.partner) quitterPartenaire(a, true); // la personne quitte sa discussion en cours pour retrouver l'autre
  retirerDeLaFile(a.id);
  retirerDeLaFile(b.id);
  a.theme = r.theme;
  b.theme = r.theme;
  recents.delete(a.id);
  recents.delete(b.id);
  reprises.delete(a.id);
  reprises.delete(b.id);
  associer(a, b, true, r.historique, undefined, r.noms); // mêmes pseudos qu'avant
}

/** Chacun a envoyé 5 messages : les deux téléphones reçoivent de quoi se redemander pendant 48 h. */
function creerLien(a, b) {
  const salle = a.salle;
  if (!salle || salle.lien || salle.theme === 'ecoute' || !a.appareil || !b.appareil) return;
  const code = liens.creer(cleDe(a), cleDe(b), salle.theme, salle.noms[a.id], salle.noms[b.id]);
  if (!code) return;
  salle.lien = code;
  tableau.noter('lc');
  for (const u of [a, b]) if (!u.absent) u.socket.emit('lien_cree', liens.vue(code, cleDe(u)));
}
const sessionsDe = (cle) => [...users.values()].filter((u) => !u.absent && u.appareil && cleDe(u) === cle);
function livrerDemandesLiens(u) { if (u.appareil) for (const d of liens.demandesPour(cleDe(u))) u.socket.emit('lien_demande', d); }
/** `a` dit oui. Si l'autre est libre, ils se retrouvent ; sinon il recevra la réponse et confirmera (on ne coupe jamais sa discussion). */
function conclureLien(a, code, x) {
  const b = sessionsDe(liens.autre(x, cleDe(a))).find((u) => !u.partner && !u.groupe && !finBan(u));
  if (!b) {
    liens.retourner(code, x, cleDe(a));
    for (const u of sessionsDe(liens.autre(x, cleDe(a)))) u.socket.emit('lien_demande', { ...liens.vue(code, cleDe(u)), oui: true });
    return a.socket.emit('lien_etat', { code, etat: 'attente' });
  }
  sortirGroupe(a);
  if (a.partner) quitterPartenaire(a, true);
  for (const u of [a, b]) { retirerDeLaFile(u.id); reprises.delete(u.id); u.theme = normaliserTheme(x.theme); }
  x.demande = null;
  const r = [recents.get(a.id), recents.get(b.id)].find((s, i) => s && s.avec === (i ? a.id : b.id) && s.fin > Date.now());
  recents.delete(a.id); recents.delete(b.id);
  const p = liens.pseudos(x, cleDe(a));
  associer(a, b, true, r ? r.historique : [], code, p.moi && p.lui ? { [a.id]: p.moi, [b.id]: p.lui } : undefined); // moins de 5 min après : les messages sont encore là
}

/** État de la sauvegarde envoyé à un des deux participants (par : 'moi' ou 'lui'). */
function envoyerEtatSauvegarde(user) {
  if (!user.salle || user.absent) return;
  const s = user.salle.save;
  user.socket.emit('save_etat', { etat: s.etat, par: s.par === null ? null : (s.par === user.id ? 'moi' : 'lui') });
}
function diffuserSauvegarde(salle, extra) {
  for (const id of salle.ids) {
    const u = users.get(id);
    if (u && u.salle === salle && !u.absent) {
      u.socket.emit('save_etat', Object.assign({ etat: salle.save.etat, par: salle.save.par === null ? null : (salle.save.par === u.id ? 'moi' : 'lui') }, extra || {}));
    }
  }
}

/* --- Boîte à suggestions : en mémoire vive, sans identité (seulement une empreinte courte contre le spam) --- */
const suggestions = [];                 // la plus récente en premier
let compteurSuggestions = 0;
const suggestionsParEmp = new Map();    // empreinte -> horodatages des dernières 24 h
const CATEGORIES_SUGGESTION = { idee: 'Idée', probleme: 'Problème', autre: 'Autre' };
function nettoyerTexteSuggestion(brut) {
  return String(brut)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g, '') // caractères de contrôle et de direction
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
function enregistrerSuggestion(user, donnees) {
  if (!donnees || typeof donnees.texte !== 'string') return { ok: false, raison: 'invalide' };
  if (finBan(user)) return { ok: false, raison: 'ban' };
  const texte = nettoyerTexteSuggestion(donnees.texte);
  if (texte.length < SUGG_MIN) return { ok: false, raison: 'court' };
  if (texte.length > SUGG_MAX) return { ok: false, raison: 'long' };
  const maintenant = Date.now();
  if (maintenant - (user.derniereSuggestion || 0) < SUGG_DELAI_MS) return { ok: false, raison: 'trop_vite' };
  const recentes = (suggestionsParEmp.get(user.empreinte) || []).filter((t) => maintenant - t < 24 * 3600 * 1000);
  if (recentes.length >= SUGG_PAR_JOUR) return { ok: false, raison: 'limite' };
  user.derniereSuggestion = maintenant;
  recentes.push(maintenant);
  suggestionsParEmp.set(user.empreinte, recentes);
  if (suggestionsParEmp.size > 5000) suggestionsParEmp.clear();
  const categorie = typeof donnees.categorie === 'string' && CATEGORIES_SUGGESTION[donnees.categorie] ? donnees.categorie : 'autre';
  // Même texte déjà reçu du même appareil : on dit merci sans l'ajouter une deuxième fois
  const emp = hashCourt(user.empreinte);
  if (suggestions.some((x) => x.emp === emp && x.texte === texte)) return { ok: true };
  suggestions.unshift({ id: ++compteurSuggestions, date: maintenant, categorie, texte, emp });
  if (suggestions.length > SUGG_MEMOIRE_MAX) suggestions.length = SUGG_MEMOIRE_MAX;
  tableau.noter('sugg');
  envoyerWebhookSuggestion(categorie, texte);
  envoyerEmailSuggestion(categorie, texte);
  return { ok: true };
}
function envoyerWebhookSuggestion(categorie, texte) {
  if (!SUGGESTION_WEBHOOK_URL || typeof fetch !== 'function') return;
  const message = ('Suggestion Waxtaan (' + CATEGORIES_SUGGESTION[categorie] + ')\n' + texte).slice(0, 1800);
  fetch(SUGGESTION_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: message, text: message }), // « content » : Discord, « text » : Slack
    signal: AbortSignal.timeout(5000)
  }).then((r) => { if (!r.ok) console.warn('[waxtaan] Webhook suggestions : HTTP ' + r.status); })
    .catch(() => console.warn('[waxtaan] Webhook suggestions injoignable'));
}

function envoyerEmailSuggestion(categorie, texte) {
  envoyerEmail('[Waxtaan] Suggestion : ' + (CATEGORIES_SUGGESTION[categorie] || 'Autre'), texte + '\n\n—\nEnvoyée de façon anonyme depuis Waxtaan.');
}
function envoyerEmail(sujet, texte) {
  if (!RESEND_API_KEY || typeof fetch !== 'function') return;
  fetch(EMAIL_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + RESEND_API_KEY },
    body: JSON.stringify({
      from: 'Waxtaan <onboarding@resend.dev>',
      to: [SUGGESTION_EMAIL],
      subject: sujet,
      text: texte
    }),
    signal: AbortSignal.timeout(8000)
  }).then((r) => { if (!r.ok) console.warn('[waxtaan] E-mail : HTTP ' + r.status); })
    .catch(() => console.warn('[waxtaan] E-mail injoignable'));
}

/* --- Accès à l'administration : clé ADMIN_KEY, 8 essais puis 15 minutes d'attente --- */
const hashCle = (v) => crypto.createHash('sha256').update(String(v)).digest();
const adminEchecs = new Map(); // ip -> { n, jusqua }
const ipRequete = (req) => String(req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '');
function adminAutorise(req, cle) {
  if (ADMIN_KEY.length < 12) return false;
  const ip = ipRequete(req);
  const e = adminEchecs.get(ip);
  if (e && e.jusqua > Date.now()) return false;
  const ok = typeof cle === 'string' && crypto.timingSafeEqual(hashCle(cle), hashCle(ADMIN_KEY));
  if (!ok) {
    const n = (!e || (e.jusqua && e.jusqua <= Date.now()) ? 0 : e.n) + 1;
    adminEchecs.set(ip, { n, jusqua: n >= 8 ? Date.now() + 15 * 60 * 1000 : 0 });
    if (adminEchecs.size > 500) adminEchecs.clear();
  } else adminEchecs.delete(ip);
  return ok;
}
/* --- Tableau de bord : voir admin.js --- */
const tableau = creerAdmin({
  io, cleAdmin: ADMIN_KEY, sel: SEL, echapper: echapperHtml, autorise: adminAutorise, normaliser: normaliserModeration,
  rapports, suggestions, sanctions, motifs: LIBELLES_MOTIFS, categories: CATEGORIES_SUGGESTION,
  salons: [['ecoute', 'Confessions'], ...Object.entries(LIBELLES_THEMES)],
  themesCauserie: Object.fromEntries(Object.entries(CZ_THEMES).map(([cle, x]) => [cle, x.nom])),
  upstash, upstashActif: Boolean(UPSTASH_URL), emailActif: Boolean(RESEND_API_KEY), envoyerEmail, banIp: BAN_IP,
  enLigne, sessions: () => users.size, originesRefusees: () => [...originesRefuseesVues],
  soiree: soireeActive, soireeProgrammee, diffuserSoiree, bannir,
  leverBan(cles) {
    for (const cle of cles) sanctions.delete(cle);
    sauverBientot();
    for (const u of users.values()) if (!u.absent && [cleDe(u), cleSession(u), 'i:' + u.empreinte].some((c) => cles.includes(c)) && !finBan(u)) u.socket.emit('ban_leve');
  },
  relancerFiles() { traiterFile(); traiterEcoute(); },
  /** Salon fermé : ceux qui attendaient passent en Discussion libre. */
  salonFerme(cle) {
    const ids = cle === 'ecoute' ? [...queue_ecoute_speaker, ...queue_ecoute_listener] : file.filter((id) => users.has(id) && users.get(id).theme === cle);
    for (const id of ids) {
      const u = users.get(id);
      if (!u) continue;
      retirerDeLaFile(id);
      u.theme = 'libre'; u.role = '';
      file.push(id);
    }
    traiterFile('libre');
  },
  /** Activité à l'instant même : uniquement des totaux par salon, rien sur les personnes. */
  direct() {
    const salons = {};
    const de = (t) => (salons[t] = salons[t] || { discussions: 0, attente: 0 });
    const vues = new Set();
    for (const u of users.values()) if (u.partner && u.salle && !vues.has(u.salle)) { vues.add(u.salle); de(u.salle.theme).discussions += 1; }
    for (const id of file) { const u = users.get(id); if (u && !u.absent) de(u.theme).attente += 1; }
    const presents = (liste) => liste.filter((id) => users.has(id) && !users.get(id).absent).length;
    const causerie = {};
    for (const g of groupes.values()) { const c = (causerie[g.theme] = causerie[g.theme] || { groupes: 0, membres: 0 }); c.groupes += 1; c.membres += g.membres.size; }
    return { causerie, salons, confier: presents(queue_ecoute_speaker), ecouter: presents(queue_ecoute_listener), groupes: groupes.size, causeurs: [...groupes.values()].reduce((n, g) => n + g.membres.size, 0) };
  }
});
tableau.installer(app);

const idMessage = (id) => (typeof id === 'string' && TOKEN_RE.test(id) ? id : '');
io.on('connection', (socket) => {
  const empreinte = crypto.createHash('sha256').update(SEL + ipDuClient(socket)).digest('hex');
  const recu = socket.handshake.auth && socket.handshake.auth.token;
  const token = typeof recu === 'string' && TOKEN_RE.test(recu) ? recu : crypto.randomUUID();
  const idAppareil = socket.handshake.auth && socket.handshake.auth.appareil;
  const appareil = typeof idAppareil === 'string' && TOKEN_RE.test(idAppareil) ? idAppareil : '';
  let user = rattacher(socket, token, empreinte);
  user.appareil = appareil;
  tableau.noterVisiteur(appareil || token);
  socket.emit('etat_site', tableau.etatPublic());
  synchroniser(user, idMessage(socket.handshake.auth && socket.handshake.auth.depuis));
  diffuserCompteur();
  signalerBan(user);

  /* --- Reprise explicite de session : envoyée par le client dès qu'il se reconnecte en discussion --- */
  socket.on('resume_session', (donnees, repondre) => {
    const ack = typeof repondre === 'function' ? repondre : () => {};
    const jeton = donnees && typeof donnees.sessionToken === 'string' ? donnees.sessionToken : '';
    if (!TOKEN_RE.test(jeton)) return ack({ ok: false });
    if (jeton !== user.id) {
      // Le jeton désigne une autre session (la nôtre est une session vide créée à la connexion) : on la reprend.
      const existant = users.get(jeton);
      if (!existant || user.partner) return ack({ ok: false });
      clearTimeout(user.minuteur);
      retirerDeLaFile(user.id);
      users.delete(user.id);
      user = rattacher(socket, jeton, empreinte);
      user.appareil = appareil;
    }
    synchroniser(user, idMessage(donnees.depuis));
    diffuserCompteur();
    ack({ ok: true, salle: Boolean(user.partner && users.get(user.partner)) });
  });

  /* --- Retour sur l'app sans coupure : seulement les messages manqués --- */
  socket.on('synchro', (donnees, repondre) => {
    if (typeof repondre !== 'function') return;
    if (Date.now() - (user.derniereSynchro || 0) < 1000) return repondre(null);
    user.derniereSynchro = Date.now();
    repondre(etatSession(user, idMessage(donnees && donnees.depuis)));
  });

  /* --- Quiz à deux --- */
  socket.on('quiz_start', async () => {
    const autre = user.partner && users.get(user.partner);
    if (!autre || user.quiz || !user.salle) return;
    if (user.salle.theme === 'ecoute') return; // pas de quiz dans le salon Écoute
    const salle = user.salle;
    if (salle.quizChargement) return; // deux clics simultanés : un seul quiz
    salle.quizChargement = true;
    try {
      const banque = await banqueQuiz.charger(salle.theme); // lecture du fichier du domaine, une seule fois
      // la situation a pu changer pendant la lecture
      if (user.salle !== salle || user.quiz || !user.partner || users.get(user.partner) !== autre) return;
      let quiz;
      if (banque) {
        const choisie = banqueQuiz.tirer(banque, salle);
        if (choisie < 0) {
          user.socket.emit('quiz_epuise');
          autre.socket.emit('quiz_epuise');
          return;
        }
        salle.usedQuestionIndices.add(choisie);
        const x = banque.questions[choisie];
        quiz = { question: x.q, bonne: x.correct, choix: melanger([x.correct, ...x.wrong]), explain: x.explain, niveau: x.diff, reponses: new Map() };
      } else {
        // domaine sans fichier : banque historique (3 choix)
        const ancienne = QUIZ_PAR_THEME[salle.theme] || QUIZ_PAR_THEME.libre;
        const disponibles = [];
        for (let i = 0; i < ancienne.length; i++) if (!salle.usedQuestionIndices.has(i)) disponibles.push(i);
        if (!disponibles.length) {
          user.socket.emit('quiz_epuise');
          autre.socket.emit('quiz_epuise');
          return;
        }
        const choisie = disponibles[Math.floor(Math.random() * disponibles.length)];
        salle.usedQuestionIndices.add(choisie);
        const [question, bonne, ...fausses] = ancienne[choisie];
        quiz = { question, bonne, choix: melanger([bonne, ...fausses]), explain: '', niveau: '', reponses: new Map() };
      }
      user.quiz = autre.quiz = quiz;
      envoyerQuiz(user);
      envoyerQuiz(autre);
    } catch (e) {
      console.warn('[quiz] ' + (e && e.message));
    } finally {
      salle.quizChargement = false;
    }
  });
  socket.on('quiz_answer', (choix) => {
    const autre = user.partner && users.get(user.partner);
    const quiz = user.quiz;
    if (!autre || !quiz || !quiz.choix.includes(choix) || quiz.reponses.has(user.id)) return;
    quiz.reponses.set(user.id, choix);
    if (quiz.reponses.size < 2) return;
    for (const u of [user, autre]) {
      const juste = quiz.reponses.get(u.id) === quiz.bonne;
      if (juste) u.score = (u.score || 0) + 1;
      if (user.salle) banqueQuiz.noterReponse(user.salle, u.id, juste);
    }
    for (const [u, v] of [[user, autre], [autre, user]]) {
      u.quiz = null;
      u.socket.emit('quiz_result', {
        bonne: quiz.bonne, toi: quiz.reponses.get(u.id), lui: quiz.reponses.get(v.id),
        score: u.score || 0, scoreLui: v.score || 0, explain: quiz.explain || ''
      });
    }
  });

  /* --- Recherche d'un partenaire --- */
  /* --- Autre sujet : un nouveau sujet d'ouverture pour les deux, sans répétition --- */
  socket.on('new_topic', () => {
    const autre = user.partner && users.get(user.partner);
    const salle = user.salle;
    if (!autre || !salle || salle.theme === 'ecoute') return;
    const maintenant = Date.now();
    if (maintenant - (salle.dernierSujet || 0) < 3000) return; // anti-spam du bouton
    const liste = THEMES[salle.theme] || THEMES.libre;
    if (!salle.usedSujets) salle.usedSujets = new Set();
    let disponibles = [];
    for (let i = 0; i < liste.length; i++) if (!salle.usedSujets.has(i)) disponibles.push(i);
    if (!disponibles.length) { // tous les sujets sont passés : on recommence la liste
      salle.usedSujets.clear();
      for (let i = 0; i < liste.length; i++) disponibles.push(i);
    }
    const choisi = disponibles[Math.floor(Math.random() * disponibles.length)];
    salle.usedSujets.add(choisi);
    salle.dernierSujet = maintenant;
    salle.glace = liste[choisi];
    user.socket.emit('topic', { icebreaker: liste[choisi] });
    autre.socket.emit('topic', { icebreaker: liste[choisi] });
  });

  /* --- Salon « Écoute & Bienveillance » --- */
  socket.on('ecoute_watch', () => {
    const maintenant = Date.now();
    if (maintenant - user.dernierWatch < 1000) return;
    user.dernierWatch = maintenant;
    socket.join('ecoute_ecran');
    socket.emit('ecoute_compteurs', compteursEcoute()); // état actuel, une seule fois à l'arrivée ; ensuite, diffusion limitée
  });
  socket.on('ecoute_unwatch', () => { socket.leave('ecoute_ecran'); });

  socket.on('find_ecoute', (donnees) => {
    const maintenant = Date.now();
    if (maintenant - user.dernierFind < FIND_MATCH_MIN_MS) return;
    user.dernierFind = maintenant;
    if (signalerBan(user)) return;
    const role = donnees && (donnees.role === 'speaker' || donnees.role === 'listener') ? donnees.role : null;
    if (!role) return;
    // Un écoutant qui passe au suivant en pleine discussion : compté pour le cooldown anti-chasse.
    if (user.partner && user.salle && user.salle.theme === 'ecoute' && user.role === 'listener') compterSuivantEcoute(user);
    quitterPartenaire(user, true);
    retirerDeLaFile(user.id);
    if (role === 'listener') {
      if (!donnees || donnees.charte !== true) return socket.emit('ecoute_charte_requise');
      const bloque = finRestrictionEcoute('b', user);
      if (bloque) return socket.emit('ecoute_bloque', { minutes: minutesRestantes(bloque) });
      const pause = finRestrictionEcoute('p', user);
      if (pause) return socket.emit('ecoute_pause', { minutes: minutesRestantes(pause) });
    }
    user.salon = 'all';
    if (tableau.ferme('ecoute')) { // salon fermé entre-temps : Discussion libre
      user.theme = 'libre'; user.role = ''; user.fileDepuis = maintenant;
      file.push(user.id);
      socket.emit('searching');
      return traiterFile('libre');
    }
    user.theme = 'ecoute';
    user.role = role;
    user.fileDepuis = maintenant;
    (role === 'speaker' ? queue_ecoute_speaker : queue_ecoute_listener).push(user.id);
    socket.emit('searching', { ecoute: true, role });
    traiterEcoute();
  });

  socket.on('find_match', (donnees) => {
    const maintenant = Date.now();
    if (maintenant - user.dernierFind < FIND_MATCH_MIN_MS) return;
    user.dernierFind = maintenant;
    if (signalerBan(user)) return; // banni : pas de nouvelle discussion

    const salon = 'all'; // zone supprimée : tout le monde est dans le même salon

    // Si on était en discussion, on la coupe proprement
    quitterPartenaire(user, true);
    retirerDeLaFile(user.id);
    sortirGroupe(user);

    user.salon = salon;
    user.theme = normaliserTheme(donnees && donnees.theme);
    user.role = '';
    user.fileDepuis = maintenant;
    if (user.prioritaire) { file.unshift(user.id); user.prioritaire = false; } else file.push(user.id);
    socket.emit('searching');
    traiterFile(user.theme);
  });

  /* --- Annulation / retour à l'accueil --- */
  socket.on('leave_chat', () => {
    sortirGroupe(user);
    retirerDeLaFile(user.id);
    const etaitEcoutant = user.partner && user.salle && user.salle.theme === 'ecoute' && user.role === 'listener';
    if (etaitEcoutant) compterSuivantEcoute(user);
    quitterPartenaire(user, true);
    if (etaitEcoutant) {
      const pause = finRestrictionEcoute('p', user);
      if (pause) socket.emit('ecoute_pause', { minutes: minutesRestantes(pause) });
    }
  });
  socket.on('cancel_search', () => {
    retirerDeLaFile(user.id);
  });

  /* --- Envoi d'un message --- */
  socket.on('send_message', (donnees, repondre) => {
    const ack = typeof repondre === 'function' ? repondre : () => {};
    const partenaire = user.partner && users.get(user.partner);
    if (!partenaire) return ack({ ok: false });

    const maintenant = Date.now();
    user.horodatages = user.horodatages.filter((t) => maintenant - t < FLOOD_FENETRE_MS);
    if (user.horodatages.length >= FLOOD_MAX) {
      socket.emit('flood_warning', { message: 'Doucement, tu écris trop vite.' });
      return ack({ ok: false });
    }
    if (!donnees || typeof donnees.text !== 'string') return ack({ ok: false });
    const propre = nettoyerTexte(donnees.text).slice(0, MAX_MESSAGE);
    if (!propre) return ack({ ok: false });
    user.horodatages.push(maintenant);

    const id = crypto.randomUUID();
    const gardable = user.salle && user.salle.theme !== 'ecoute';
    // Expression ciblée : « ok » pour l'auteur, rien pour le destinataire. Jamais citée, ni jointe à un signalement.
    if (tableau.reglages.filtreMots && contenuInterdit(propre)) {
      tableau.noter('filtre');
      if (gardable) garder(user.salle.historique, { id, de: user.id, texte: propre, t: maintenant, prive: true });
      return ack({ ok: true, id });
    }
    const envois = user.salle.envois;
    const libre = envois && envois[user.id] >= CONTACTS_APRES && envois[partenaire.id] >= CONTACTS_APRES;
    if (tableau.reglages.filtreContacts && !libre && contientContact(propre, user)) {
      return ack({ ok: false, bloque: true, motif: 'contact', apres: envois ? CONTACTS_APRES : 0, moi: envois ? envois[user.id] : 0, autre: envois ? envois[partenaire.id] : 0 });
    }

    // La citation est reconstruite ici : le client ne peut pas inventer un texte cité.
    const idCite = donnees.replyTo && typeof donnees.replyTo.id === 'string' ? donnees.replyTo.id : '';
    const cite = user.messages.get(idCite);
    const extrait = propre.slice(0, 120);
    if (gardable) {
      garder(user.salle.historique, {
        id, de: user.id, texte: propre, t: maintenant,
        cite: cite ? { id: idCite, texte: cite.text, de: cite.sender === 'me' ? user.id : partenaire.id } : null
      });
    }
    user.messages.set(id, { text: extrait, sender: 'me' });
    partenaire.messages.set(id, { text: extrait, sender: 'them' });
    for (const liste of [user.messages, partenaire.messages]) {
      if (liste.size > 100) liste.delete(liste.keys().next().value);
    }
    const vuParAutre = cite
      ? { id: idCite, text: echapperHtml(cite.text), sender: cite.sender === 'me' ? 'them' : 'me' }
      : null;
    livrer(partenaire, { id, text: echapperHtml(propre), replyTo: vuParAutre });
    tableau.noter('msg');
    ack({ ok: true, id });
    if (envois) {
      envois[user.id] += 1;
      if (envois[user.id] >= CONTACTS_APRES && envois[partenaire.id] >= CONTACTS_APRES) creerLien(user, partenaire);
      if (tableau.reglages.filtreContacts && !libre && envois[user.id] >= CONTACTS_APRES && envois[partenaire.id] >= CONTACTS_APRES) {
        for (const u of [user, partenaire]) if (!u.absent) u.socket.emit('contacts_ouverts');
      }
    }
  });

  /* --- Modifier un de ses messages (1-à-1, puis Causerie) --- */
  socket.on('modifier_message', (donnees, repondre) => {
    const ack = typeof repondre === 'function' ? repondre : () => {};
    const partenaire = user.partner && users.get(user.partner);
    if (!partenaire || !user.salle || !user.salle.historique) return ack({ ok: false, raison: 'delai' });
    const envois = user.salle.envois;
    const libre = envois && envois[user.id] >= CONTACTS_APRES && envois[partenaire.id] >= CONTACTS_APRES;
    const { message: m, ...suite } = modifierMessage(user, user.salle.historique, donnees, libre);
    if (m) {
      for (const liste of [user.messages, partenaire.messages]) { const x = liste.get(m.id); if (x) x.text = m.texte.slice(0, 120); }
      const enAttente = partenaire.attente.get(m.id);
      if (enAttente) enAttente.text = echapperHtml(m.texte);
      if (!partenaire.absent) partenaire.socket.emit('message_modifie', { id: m.id, text: echapperHtml(m.texte) });
    }
    ack(suite);
  });
  socket.on('causerie_modifier', (donnees, repondre) => {
    const ack = typeof repondre === 'function' ? repondre : () => {};
    const g = user.groupe && groupes.get(user.groupe);
    if (!g) return ack({ ok: false, raison: 'delai' });
    if (jeux.trahit(g, user, String(donnees && donnees.text || ''))) return ack({ ok: false, bloque: true, motif: 'mot' });
    const { message: m, ...suite } = modifierMessage(user, g.historique, donnees, false, (t) => sansMentions(g, t));
    if (m) {
      const extrait = g.extraits.get(m.id);
      if (extrait) extrait.texte = m.texte.slice(0, 120);
      for (const autreId of g.membres) {
        const autre = users.get(autreId);
        if (!autre || autre.absent || autreId === user.id || pairBloquee(paire(cleDe(autre), cleDe(user)))) continue;
        autre.socket.emit('causerie_modifie', { id: m.id, text: echapperHtml(m.texte) });
      }
    }
    ack(suite);
  });

  /* --- Réaction à un message (1-à-1) : une par personne, la même la retire. En RAM avec le fil, jamais écrite. --- */
  socket.on('reagir', (donnees) => {
    const partenaire = user.partner && users.get(user.partner);
    if (!partenaire || !user.salle || !donnees || !REACTIONS.includes(donnees.emoji)) return;
    const message = user.salle.historique.find((m) => m.id === donnees.id);
    if (!message || (message.prive && message.de !== user.id)) return;
    if (Date.now() - (user.derniereReaction || 0) < 250) return;
    user.derniereReaction = Date.now();
    if (!message.reactions) message.reactions = new Map();
    if (message.reactions.get(user.id) === donnees.emoji) message.reactions.delete(user.id);
    else message.reactions.set(user.id, donnees.emoji);
    socket.emit('reactions', reactionsDuo(message, user));
    // Message masqué : l'autre ne l'a pas reçu, on ne lui signale rien.
    if (!message.prive && !partenaire.absent) partenaire.socket.emit('reactions', reactionsDuo(message, partenaire));
  });

  /* --- Indicateur de frappe --- */
  socket.on('typing', (estEnTrainDEcrire) => {
    if (!user.partner) return;
    const partenaire = users.get(user.partner);
    if (partenaire) partenaire.socket.emit('typing', Boolean(estEnTrainDEcrire));
  });

  /* --- Signalement : joint les derniers messages (reconstruits côté serveur), coupe la discussion, bloque la paire 24 h --- */
  socket.on('report', (donnees) => {
    const partenaire = user.partner && users.get(user.partner);
    const salle = user.salle;
    if (!partenaire || !salle) return;
    // Un seul signalement par discussion…
    salle.signalePar = salle.signalePar || new Set();
    if (salle.signalePar.has(user.id)) return;
    salle.signalePar.add(user.id);

    const motif = donnees && typeof donnees.motif === 'string' && MOTIFS.includes(donnees.motif) ? donnees.motif : 'autre';
    const theme = salle.theme;
    const cible = { emp: partenaire.empreinte, cles: [cleDe(partenaire), cleSession(partenaire)] };
    const messages = theme !== 'ecoute' ? salle.historique.filter((m) => !m.prive).slice(-HIST_MAX).map((m) => pieceJointe(m, m.de === user.id ? 'signaleur' : 'signalé')) : [];
    const { rapport, serie } = enregistrerSignalement(user, cible, motif, theme, messages);

    quitterPartenaire(user, true);
    recents.delete(user.id); recents.delete(partenaire.id);
    reprises.delete(user.id); reprises.delete(partenaire.id);
    socket.emit('report_ack');
    if (serie) socket.emit('serie_signalements');

    // Aucun ban automatique : la discussion est coupée, la paire séparée 24 h, et l'administrateur décide dans /admin.
    if (rapport) rapport.cles = clesDeBan(cible, [user.empreinte]);
  });

  /* --- Causerie (5, 8 ou 10 personnes, selon /admin) --- */
  socket.on('causerie_rejoindre', (donnees) => {
    if (signalerBan(user)) return;
    const g = user.groupe && groupes.get(user.groupe);
    if (g && g.membres.has(user.id)) return socket.emit('causerie_etat', etatGroupe(g, user)); // reconnexion
    if (tableau.reglages.pause || tableau.ferme('causerie')) return socket.emit('etat_site', tableau.etatPublic());
    quitterPartenaire(user, true);
    retirerDeLaFile(user.id);
    user.pseudo = pseudoValide(donnees && donnees.pseudo, user);
    user.themeGroupe = themeCauserie(donnees && donnees.theme);
    entrerGroupe(user);
  });
  socket.on('causerie_changer', () => {
    if (signalerBan(user) || !user.groupe) return;
    if (Date.now() - user.dernierFind < 1500) return;
    user.dernierFind = Date.now();
    const ancien = sortirGroupe(user);
    const g = entrerGroupe(user, ancien);
    if (g.membres.size === 1) socket.emit('causerie_info', { texte: 'Pas d’autre groupe libre pour l’instant : tu es le premier de celui-ci.' });
  });
  socket.on('causerie_quitter', () => sortirGroupe(user));

  socket.on('causerie_message', (donnees, repondre) => {
    const ack = typeof repondre === 'function' ? repondre : () => {};
    const g = user.groupe && groupes.get(user.groupe);
    if (!g) return ack({ ok: false });
    const maintenant = Date.now();
    const nombreux = g.membres.size > GROUPE_VISE; // à 7 et plus : 4 messages en 6 s, sinon 5 en 5 s
    user.horodatages = user.horodatages.filter((t) => maintenant - t < (nombreux ? 6000 : GROUPE_FLOOD_MS));
    if (user.horodatages.length >= (nombreux ? 4 : FLOOD_MAX)) {
      socket.emit('flood_warning', { message: 'Doucement, tu écris trop vite.' });
      return ack({ ok: false });
    }
    if (!donnees || typeof donnees.text !== 'string') return ack({ ok: false });
    const propre = nettoyerTexte(donnees.text).slice(0, MAX_MESSAGE);
    if (!propre) return ack({ ok: false });
    if (repeteTrop(user, propre.toLowerCase())) {
      socket.emit('flood_warning', { message: 'Évite de répéter le même message.' });
      return ack({ ok: false });
    }
    user.horodatages.push(maintenant);
    user.ecritGroupe = false;
    const id = crypto.randomUUID();
    const trace = { id, n: g.n + 1, de: user.id, cle: cleDe(user), mid: user.mid, pseudo: user.pseudo, texte: propre, t: maintenant };
    if (tableau.reglages.filtreMots && contenuInterdit(propre)) { // masquée pour les autres, sans sanction
      tableau.noter('filtre');
      g.n += 1;
      garder(g.historique, Object.assign(trace, { prive: true }));
      return ack({ ok: true, id });
    }
    if (tableau.reglages.filtreContacts && contientContact(sansMentions(g, propre), user)) return ack({ ok: false, bloque: true, motif: 'contact' });
    if (jeux.trahit(g, user, propre)) return ack({ ok: false, bloque: true, motif: 'mot' });
    // La citation est reconstruite ici : le client ne peut pas inventer un texte cité.
    const idCite = typeof donnees.replyTo === 'string' ? donnees.replyTo : '';
    const cite = g.extraits.get(idCite);
    g.extraits.set(id, { mid: user.mid, userId: user.id, cle: cleDe(user), pseudo: user.pseudo, texte: propre.slice(0, 120), reactions: new Map() });
    if (g.extraits.size > 120) g.extraits.delete(g.extraits.keys().next().value);
    g.n += 1;
    garder(g.historique, Object.assign(trace, { cite: cite ? { id: idCite, mid: cite.mid, cle: cite.cle, pseudo: cite.pseudo, texte: cite.texte } : null }));
    for (const autreId of g.membres) {
      const autre = users.get(autreId);
      if (!autre || autre.absent || autreId === user.id) continue;
      if (pairBloquee(paire(cleDe(autre), cleDe(user)))) continue; // signalé : on ne voit plus ses messages
      // Jamais de citation de quelqu'un que le destinataire a signalé.
      const citable = cite && !pairBloquee(paire(cleDe(autre), cite.cle));
      autre.socket.emit('causerie_message', {
        id, mid: user.mid, pseudo: user.pseudo, text: echapperHtml(propre),
        replyTo: citable ? { id: idCite, mid: cite.mid, pseudo: cite.pseudo, text: echapperHtml(cite.texte) } : null
      });
    }
    tableau.noter('msg');
    ack({ ok: true, id });
    jeux.essai(g, user, propre);
  });

  /* --- Jeux de la Causerie : un seul à la fois par groupe --- */
  socket.on('causerie_jeu_lancer', (type, repondre) => {
    const ack = typeof repondre === 'function' ? repondre : () => {};
    const g = user.groupe && groupes.get(user.groupe);
    if (!g || signalerBan(user)) return ack({ ok: false });
    const r = jeux.lancer(g, user, String(type));
    if (r && r.ok) tableau.noterDans('jt', String(type));
    ack(r);
  });
  socket.on('causerie_jeu_repondre', (d) => {
    const g = user.groupe && groupes.get(user.groupe);
    if (g && d) jeux.repondre(g, user, d.tour, d.i);
  });
  socket.on('causerie_jeu_signaler', (tour, repondre) => {
    const g = user.groupe && groupes.get(user.groupe);
    if (Date.now() - (user.dernierSignalQuestion || 0) < 3000) return;
    user.dernierSignalQuestion = Date.now();
    const ok = Boolean(g && jeux.signaler(g, tour));
    if (typeof repondre === 'function') repondre({ ok });
  });
  socket.on('causerie_jeu_arreter', () => {
    const g = user.groupe && groupes.get(user.groupe);
    if (g) jeux.arreter(g, user);
  });

  // Une réaction par personne et par message ; en toucher une autre la remplace, la même la retire.
  socket.on('causerie_reagir', (donnees) => {
    const g = user.groupe && groupes.get(user.groupe);
    const message = g && donnees && g.extraits.get(String(donnees.id));
    if (!message || !REACTIONS.includes(donnees.emoji)) return;
    if (Date.now() - (user.derniereReaction || 0) < 250) return;
    user.derniereReaction = Date.now();
    const moi = cleDe(user);
    if (message.reactions.get(user.mid)?.emoji === donnees.emoji) message.reactions.delete(user.mid);
    else message.reactions.set(user.mid, { emoji: donnees.emoji, cle: moi });
    for (const id of g.membres) {
      const autre = users.get(id);
      if (!autre || autre.absent) continue;
      autre.socket.emit('causerie_reactions', etatReactions(String(donnees.id), message, autre));
    }
  });

  socket.on('causerie_ecrit', (actif) => {
    const g = user.groupe && groupes.get(user.groupe);
    if (!g) return;
    const maintenant = Date.now();
    if (actif && user.ecritGroupe && maintenant - (user.ecritDepuis || 0) < 1500) return; // pas de rafale d'événements
    if (!actif && !user.ecritGroupe) return;
    user.ecritDepuis = maintenant;
    signalerEcriture(g, user, Boolean(actif));
  });

  socket.on('causerie_signaler', (donnees) => {
    const g = user.groupe && groupes.get(user.groupe);
    const fiche = g && donnees && g.fiches.get(String(donnees.membre));
    if (!fiche || fiche.userId === user.id) return;
    if (Date.now() - (user.dernierReport || 0) < 1500) return;
    user.dernierReport = Date.now();
    const motif = typeof donnees.motif === 'string' && MOTIFS.includes(donnees.motif) ? donnees.motif : 'autre';
    const messages = g.historique.filter((m) => !m.prive).slice(-HIST_MAX).map((m) => pieceJointe(m, m.de === user.id ? 'signaleur' : m.de === fiche.userId ? 'signalé' : '@' + m.pseudo));
    const { rapport, quarantaine, serie } = enregistrerSignalement(user, fiche, motif, 'causerie', messages);
    user.aSignaleDansGroupe = true;
    socket.emit('causerie_signale', { membre: fiche.mid });
    if (serie) socket.emit('serie_signalements');
    if (rapport) rapport.cles = clesDeBan(fiche, [user.empreinte]);
    if (!rapport || quarantaine) return;

    // Causerie : pour sortir quelqu'un du groupe, il faut 2 signalements indépendants (3 à partir de 7 personnes), appareils et adresses différents, en 24 h.
    const maintenant = Date.now();
    const lui = fiche.cles[0];
    let avis = temoins.get(lui);
    if (!avis) { avis = new Map(); temoins.set(lui, avis); }
    for (const [cle, a] of avis) if (maintenant - a.t > BLOCAGE_MS) avis.delete(cle);
    avis.set(cleDe(user), { emp: user.empreinte, t: maintenant, rapport });
    const adresses = [...new Set([...avis.values()].map((a) => a.emp))];
    if (adresses.length < (g.membres.size > GROUPE_VISE ? TEMOINS_GRAND : TEMOINS_REQUIS)) return;
    const cles = clesDeBan(fiche, adresses);
    for (const a of avis.values()) a.rapport.cles = cles;
    temoins.delete(lui);
    // Il quitte ce groupe tout de suite ; le ban, lui, reste une décision de l'administrateur.
    const vise = users.get(fiche.userId);
    if (vise && vise.groupe === g.id) {
      sortirGroupe(vise, 'Un membre a été retiré du groupe.');
      if (!vise.absent) vise.socket.emit('causerie_exclu');
    }
  });

  /* --- Boîte à suggestions : texte libre, limité en cadence, jamais lié à une discussion --- */
  socket.on('suggestion', (donnees, ack) => {
    let resultat;
    try { resultat = enregistrerSuggestion(user, donnees); } catch (err) { console.error('[waxtaan] Suggestion :', err); resultat = { ok: false, raison: 'erreur' }; }
    if (typeof ack === 'function') ack(resultat);
  });

  /* --- Reprise de la dernière discussion : il faut l'accord des deux --- */
  socket.on('reprise_propose', () => {
    const r = recents.get(user.id);
    if (!r || r.fin <= Date.now() || r.propose || user.partner) return socket.emit('reprise_etat', { etat: 'indispo' });
    const cible = users.get(r.avec);
    // Le souvenir du demandeur suffit : l'autre a pu parler à quelqu'un depuis. Un refus efface les deux souvenirs.
    if (finBan(user)
        || (cible && (finBan(cible) || pairBloquee(paire(cleDe(user), cleDe(cible)))))) {
      return socket.emit('reprise_etat', { etat: 'indispo' });
    }
    r.propose = true;
    const reciproque = reprises.get(user.id);
    if (reciproque && reciproque.de === r.avec && reciproque.exp > Date.now()) return conclureReprise(user, r.avec); // les deux l'ont demandé
    reprises.set(r.avec, { de: user.id, exp: r.fin });
    const occupe = Boolean(cible && cible.partner);
    socket.emit('reprise_etat', { etat: 'envoyee', occupe });
    if (cible && !cible.absent) cible.socket.emit('reprise_demande', { occupe });
  });
  socket.on('reprise_reponse', (donnees) => {
    const p = reprises.get(user.id);
    if (!p || p.exp <= Date.now()) return;
    reprises.delete(user.id);
    if (donnees && donnees.accepte === true) return conclureReprise(user, p.de, true);
    if ((recents.get(user.id) || {}).avec === p.de) recents.delete(user.id);
    if ((recents.get(p.de) || {}).avec === user.id) recents.delete(p.de);
    const demandeur = users.get(p.de);
    if (demandeur && !demandeur.absent) demandeur.socket.emit('reprise_etat', { etat: 'refusee' });
  });

  /* --- Mes dernières discussions : redemander quelqu'un pendant 48 h --- */
  socket.on('lien_demander', (donnees) => {
    const code = donnees && donnees.code;
    if (typeof code !== 'string' || Date.now() - (user.dernierLien || 0) < 1000) return;
    user.dernierLien = Date.now();
    if (signalerBan(user)) return;
    if (tableau.reglages.pause) return socket.emit('etat_site', tableau.etatPublic());
    const r = user.appareil ? liens.demander(code, cleDe(user)) : { etat: 'indispo' };
    if (r.etat === 'reciproque') return conclureLien(user, code, r.x); // il me l'avait déjà demandé
    if (r.etat === 'envoyee') tableau.noter('ld');
    socket.emit('lien_etat', { code, etat: r.etat });
    if (r.etat === 'envoyee') for (const u of sessionsDe(liens.autre(r.x, cleDe(user)))) u.socket.emit('lien_demande', { ...liens.vue(code, cleDe(u)), oui: false });
  });
  socket.on('lien_repondre', (donnees) => {
    if (!donnees || !user.appareil || signalerBan(user)) return;
    const moi = cleDe(user);
    const x = liens.lire(donnees.code, moi);
    if (!x || !liens.demandesPour(moi).some((d) => d.code === donnees.code)) return socket.emit('lien_etat', { code: String(donnees.code), etat: 'expire' });
    if (donnees.accepte === true) return tableau.reglages.pause ? socket.emit('etat_site', tableau.etatPublic()) : conclureLien(user, donnees.code, x);
    const lui = liens.autre(x, moi);
    liens.effacer(donnees.code);
    for (const u of sessionsDe(lui)) u.socket.emit('lien_etat', { code: donnees.code, etat: 'indispo' });
  });
  socket.on('lien_effacer', (donnees) => {
    if (donnees && user.appareil && liens.lire(donnees.code, cleDe(user))) liens.effacer(donnees.code);
  });

  /* --- Sauvegarde locale : mode éphémère par défaut, il faut l'accord des deux --- */
  socket.on('save_propose', () => {
    const salle = user.salle;
    if (!salle || !user.partner || !users.get(user.partner)) return;
    if (salle.theme === 'ecoute') return; // aucune sauvegarde de discussion dans le salon Écoute
    if (salle.save.etat !== 'off') return;
    salle.save.etat = 'demande';
    salle.save.par = user.id;
    clearTimeout(salle.save.minuteur);
    salle.save.minuteur = setTimeout(() => {
      if (salle.save.etat === 'demande') { salle.save.etat = 'off'; salle.save.par = null; diffuserSauvegarde(salle, { expire: true }); }
    }, SAVE_DEMANDE_MS);
    diffuserSauvegarde(salle);
  });
  socket.on('save_reponse', (donnees) => {
    const salle = user.salle;
    if (!salle || salle.save.etat !== 'demande' || salle.save.par === user.id) return;
    clearTimeout(salle.save.minuteur);
    if (donnees && donnees.accepte === true) {
      salle.save.etat = 'on';
      salle.save.par = null;
      diffuserSauvegarde(salle);
    } else {
      salle.save.etat = 'off';
      salle.save.par = null;
      diffuserSauvegarde(salle, { refuse: true });
    }
  });
  socket.on('save_stop', () => {
    const salle = user.salle;
    if (!salle || salle.save.etat === 'off') return;
    if (salle.save.etat === 'demande' && salle.save.par !== user.id) return; // seul le demandeur annule sa demande
    clearTimeout(salle.save.minuteur);
    salle.save.etat = 'off';
    salle.save.par = null;
    diffuserSauvegarde(salle, { arrete: true });
  });

  /* --- Déconnexion : 5 minutes pour revenir --- */
  socket.on('disconnect', () => {
    if (user.socket !== socket || users.get(user.id) !== user) return;
    marquerAbsent(user);
  });
});

/* ------------------------------------------------------------
 * 6. Tâche périodique : retente le matchmaking par sécurité.
 * ---------------------------------------------------------- */
setInterval(traiterFile, 2000);
setInterval(traiterEcoute, 2000);

/* ------------------------------------------------------------
 * 6 bis. Nettoyage mémoire toutes les 60 secondes (anti-fuite à 1 000+ connectés)
 * Purge : cadence d'envoi (horodatages), dernier partenaire, références orphelines,
 * blocages de paires expirés, sessions expirées.
 * ---------------------------------------------------------- */
let passesNettoyage = 0;
function nettoyerMemoire() {
  try {
    const maintenant = Date.now();

    // 1. Sessions expirées ou fantômes (socket coupée sans événement de déconnexion)
    for (const u of Array.from(users.values())) {
      if (!u.absent && u.socket && !u.socket.connected) marquerAbsent(u);
      else if (u.absent && maintenant - u.absentDepuis > GRACE_MS + 15000) supprimer(u);
    }

    // 2. Données par utilisateur : cadence d'envoi, dernier partenaire, références orphelines
    for (const u of users.values()) {
      u.horodatages = u.horodatages.filter((t) => maintenant - t < 6000);
      if (u.dernier && !users.has(u.dernier)) u.dernier = null;
      if (u.partner && !users.has(u.partner)) {
        u.partner = null;
        u.quiz = null;
        u.salle = null;
        u.score = 0;
        u.messages.clear();
        u.attente.clear();
      }
      if (!u.partner) {
        u.blocages = 0;
        if (u.messages.size) u.messages.clear();
      }
    }

    // 3. Blocages de paires expirés
    for (const [cle, fin] of blockedPairs) if (fin <= maintenant) blockedPairs.delete(cle);

    for (const [cle, r] of recents) if (r.fin <= maintenant) recents.delete(cle);
    for (const [cle, r] of reprises) if (r.exp <= maintenant) reprises.delete(cle);

    // 3 bis. Bans expirés, signalements de plus de 48 h, compteurs de signalements anciens
    let purge = false;
    for (const [cle, x] of sanctions) if (x.fin <= maintenant) { sanctions.delete(cle); purge = true; }
    for (const [cle, e] of signaleurs) {
      if (e.protegeJusqua <= maintenant && e.quarantaineJusqua <= maintenant && e.dates.every((t) => maintenant - t > BLOCAGE_MS)) signaleurs.delete(cle);
    }
    if (purge) sauverBientot();
    while (suggestions.length && maintenant - suggestions[suggestions.length - 1].date > SUGG_TTL_MS) suggestions.pop();
    for (const [cle, l] of suggestionsParEmp) {
      const gardes = l.filter((t) => maintenant - t < 24 * 3600 * 1000);
      if (gardes.length) suggestionsParEmp.set(cle, gardes); else suggestionsParEmp.delete(cle);
    }
    while (rapports.length && maintenant - rapports[rapports.length - 1].date > RAPPORT_TTL_MS) rapports.pop();
    for (const [cle, avis] of temoins) {
      for (const [k, a] of avis) if (maintenant - a.t > BLOCAGE_MS) avis.delete(k);
      if (!avis.size) temoins.delete(cle);
    }
    for (const g of groupes.values()) {
      for (const id of g.membres) if (!users.has(id)) g.membres.delete(id);
      if (!g.membres.size) { jeux.depart(g); groupes.delete(g.id); }
    }

    // 4. File d'attente et journal des origines refusées
    file = file.filter((id) => users.has(id));
    queue_ecoute_speaker = queue_ecoute_speaker.filter((id) => users.has(id));
    queue_ecoute_listener = queue_ecoute_listener.filter((id) => users.has(id));
    for (const [cle, fin] of ecouteRestrictions) if (fin <= maintenant) ecouteRestrictions.delete(cle);
    for (const u of users.values()) if (u.suivants.length) u.suivants = u.suivants.filter((t) => maintenant - t < ECOUTE_SUIVANT_FENETRE_MS);
    if (originesRefuseesVues.size > 200) originesRefuseesVues.clear();

    // 5. Suivi mémoire dans les journaux Render (toutes les 5 minutes, ou dès que le tas dépasse 350 Mo)
    passesNettoyage += 1;
    const heapMo = Math.round(process.memoryUsage().heapUsed / 1048576);
    if (heapMo > 350 || passesNettoyage % 5 === 0) {
      console.log(`[waxtaan] mémoire : tas ${heapMo} Mo, sessions ${users.size}, file ${file.length}, paires bloquées ${blockedPairs.size}`);
    }
  } catch (err) {
    console.error('[waxtaan] Nettoyage mémoire :', err);
  }
}
setInterval(nettoyerMemoire, 60 * 1000);

/* ------------------------------------------------------------
 * 7. Démarrage
 * ---------------------------------------------------------- */
// Render envoie SIGTERM avant de redéployer : on enregistre les sanctions avant de s'arrêter.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.once(signal, () => { Promise.all([sauver(), tableau.enregistrer(), liens.enregistrer()]).finally(() => process.exit(0)); setTimeout(() => process.exit(0), 8000).unref(); });
}
Promise.all([chargerSanctions(), tableau.demarrer(), liens.charger()]).finally(() => server.listen(PORT, () => {
  console.log(`Waxtaan est lancé sur http://localhost:${PORT}`);
  console.log(`Origines autorisées : ${ORIGINES_AUTORISEES.length ? ORIGINES_AUTORISEES.join(', ') : '(aucune, localhost uniquement)'}`);
}));
