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
- [x] Résultat dans le dossier patient (/dossier.html : DocumentReference, DiagnosticReport, image Orthanc)
- [x] 4 rôles : secrétariat, médecin, radiologue, administrateur (jeton + 401/403 + journal `data/access.log`)
- [ ] Reverse proxy HTTPS + refus d'accès + journaux

- [x] Secrétariat : création de patient (pat-XXX) et de consultation (enc-XXX) dans FHIR (/secretariat.html)

## Comptes du personnel
    node seed-staff.js        (mot de passe par défaut : Sih2026! ; ou STAFF_PASSWORD=...)

| Rôle | Email | Droits |
|---|---|---|
| Secrétariat | secretariat@sih.local | espace professionnel |
| Médecin | medecin@sih.local | prescrire un examen (ServiceRequest) |
| Radiologue | radiologue@sih.local | lire les prescriptions |
| Administrateur | admin@sih.local | lire le journal d'accès |

Un rôle non autorisé reçoit 403, une requête sans connexion reçoit 401 ; les deux sont écrits dans `data/access.log`.
