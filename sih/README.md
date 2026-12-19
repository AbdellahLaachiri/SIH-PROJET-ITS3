# sih/ - Application de consultation (base : projet télémédecine ITS2)

Application Node.js / Express / Socket.IO (stockage JSON dans `data/`, pas de base SQL).

## Lancer
    npm install
    node server.js
puis ouvrir http://localhost:3000

## Contenu
- `server.js` : serveur (comptes, annuaire, signalisation WebRTC, pseudo-capteur, Observation FHIR)
- `public/` : pages web (index, patient, doctor, consultation)
- `data/` : users.json, history.json
- `old/` : ancienne version, conservée pour mémoire

## À faire pour le SIH
- [x] Patient/Encounter dans FHIR (pat-001, enc-001)
- [x] Formulaire de prescription (/prescription.html) -> ServiceRequest (sr-001)
- [ ] Résultat dans le dossier patient (DocumentReference + Orthanc)
- [ ] 4 rôles : secrétariat, médecin, radiologue, administrateur
- [ ] Reverse proxy HTTPS + refus d'accès + journaux
