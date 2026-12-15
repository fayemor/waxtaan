# Waxtaan : déploiement en deux parties

```
waxtaan/
├── frontend/   → Vercel  (page statique)
│   ├── public/index.html
│   ├── public/config.js   ← URL du serveur Render à renseigner
│   └── vercel.json
└── server/     → Render  (Express + Socket.io)
    ├── server.js
    └── package.json
```

## 1. Serveur sur Render
1. New → **Web Service**, connecte le dépôt GitHub.
2. **Root Directory** : `server`
3. **Build Command** : `npm install` · **Start Command** : `npm start`
4. Variables d'environnement :
   - `CLIENT_ORIGIN` = `https://TON-APP.vercel.app` (plusieurs valeurs séparées par des virgules ; `https://*.vercel.app` pour les prévisualisations)
   - `ENABLE_GEO_FILTER` = `false`
5. Déploie, puis copie l'URL (ex. `https://waxtaan-server.onrender.com`) et vérifie `/health`.

## 2. Page sur Vercel
1. Dans `frontend/public/config.js`, remplace l'URL de production par celle de Render (sans slash final).
2. New Project → importe le dépôt → **Root Directory** : `frontend`.
3. Framework : *Other*, aucune commande de build. Déploie.
4. Retourne sur Render et mets l'URL Vercel exacte dans `CLIENT_ORIGIN`.

## En local
```bash
cd server && npm install && npm start        # http://localhost:3000
cd frontend/public && npx serve -l 5173 .    # http://localhost:5173
```
`config.js` bascule tout seul sur `http://localhost:3000` en local.

## Offre gratuite Render
Le service s'endort après ~15 min sans visite ; le premier chargement peut prendre ~50 s.
Pour l'éviter, un ping toutes les 10 min sur `/health` (ex. UptimeRobot) suffit.

## Dépannage
- **« WebSocket handshake … 400 »** : l'origine de la page est refusée. Sur Render, `CLIENT_ORIGIN` doit contenir l'URL Vercel exacte (ex. `https://waxtaan.vercel.app`). Les journaux Render affichent alors `Origine REFUSÉE : …` avec la valeur à ajouter.
- **Le bouton reste sur « Connexion au serveur... »** : vérifie l'URL dans `frontend/public/config.js` et ouvre `/health` sur l'URL Render.
