const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = 3000;
const USERS_FILE = path.join(__dirname, 'data', 'users.json');
const HISTORY_FILE = path.join(__dirname, 'data', 'history.json');

// ─────────────────────────────────────────
// Middleware
// ─────────────────────────────────────────
app.set('trust proxy', true); // derrière le reverse proxy HTTPS, req.ip = vraie IP
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─────────────────────────────────────────
// Utilitaires base de données
// ─────────────────────────────────────────
function loadUsers() {
  if (!fs.existsSync(USERS_FILE)) return [];
  return JSON.parse(fs.readFileSync(USERS_FILE, 'utf-8'));
}

function saveUsers(users) {
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}

function loadHistory() {
  if (!fs.existsSync(HISTORY_FILE)) return [];
  return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf-8'));
}

function saveHistory(history) {
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(history, null, 2));
}

// ─────────────────────────────────────────
// Authentification par jeton, rôles et journal d'accès
// Rôles : patient, doctor (médecin), secretariat, radiologue, admin
// ─────────────────────────────────────────
const LOG_FILE = path.join(__dirname, 'data', 'access.log');
const SESSION_TTL = 8 * 60 * 60 * 1000; // 8 h
const sessions = new Map();             // jeton -> { user, expires }

// Écrit une ligne JSON dans le journal (qui, quoi, quand, décision)
function audit(req, event, user, extra = {}) {
  const entry = {
    time: new Date().toISOString(),
    event,
    ip: req.ip,
    method: req.method,
    path: req.originalUrl.split('?')[0],
    user: user ? user.email : null,
    role: user ? user.role : null,
    ...extra
  };
  try { fs.appendFileSync(LOG_FILE, JSON.stringify(entry) + '\n'); }
  catch (e) { console.error('[AUDIT] écriture impossible :', e.message); }
  console.log('[AUDIT]', event, entry.user || 'anonyme', entry.method, entry.path);
}

// Middleware : 401 si pas connecté, 403 si le rôle n'a pas le droit
function requireRole(...roles) {
  return (req, res, next) => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    const session = token && sessions.get(token);
    if (!session || session.expires < Date.now()) {
      if (session) sessions.delete(token);
      audit(req, 'ACCES_REFUSE', null, { raison: 'non authentifié' });
      return res.status(401).json({ error: 'Authentification requise.' });
    }
    if (!roles.includes(session.user.role)) {
      audit(req, 'ACCES_REFUSE', session.user, { raison: 'rôle non autorisé', rolesAutorises: roles });
      return res.status(403).json({ error: "Accès refusé : le rôle '" + session.user.role + "' n'a pas le droit d'effectuer cette action." });
    }
    req.user = session.user;
    audit(req, 'ACCES_OK', session.user);
    next();
  };
}

// ─────────────────────────────────────────
// Routes API — Authentification
// ─────────────────────────────────────────
app.post('/api/register', async (req, res) => {
  const { name, email, password, role, specialty } = req.body;
  if (!name || !email || !password || !role) {
    return res.status(400).json({ error: 'Champs obligatoires manquants.' });
  }
  if (!['patient', 'doctor'].includes(role)) {
    return res.status(400).json({ error: 'Rôle invalide.' });
  }
  const users = loadUsers();
  if (users.find(u => u.email === email)) {
    return res.status(409).json({ error: 'Email déjà utilisé.' });
  }
  const hashedPassword = await bcrypt.hash(password, 10);
  const newUser = {
    id: uuidv4(),
    name,
    email,
    password: hashedPassword,
    role,
    specialty: role === 'doctor' ? (specialty || 'Médecine générale') : null,
    createdAt: new Date().toISOString()
  };
  users.push(newUser);
  saveUsers(users);
  const { password: _, ...userSafe } = newUser;
  res.status(201).json({ message: 'Compte créé.', user: userSafe });
});

app.post('/api/login', async (req, res) => {
  const { email, password } = req.body;
  const users = loadUsers();
  const user = users.find(u => u.email === email);
  if (!user) {
    audit(req, 'LOGIN_ECHEC', null, { tentative: email });
    return res.status(401).json({ error: 'Email ou mot de passe incorrect.' });
  }
  const valid = await bcrypt.compare(password, user.password);
  if (!valid) {
    audit(req, 'LOGIN_ECHEC', { email: user.email, role: user.role });
    return res.status(401).json({ error: 'Email ou mot de passe incorrect.' });
  }
  const { password: _, ...userSafe } = user;
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { user: userSafe, expires: Date.now() + SESSION_TTL });
  audit(req, 'LOGIN_OK', userSafe);
  res.json({ message: 'Connexion réussie.', user: userSafe, token });
});

// ─────────────────────────────────────────
// Route API — Annuaire des médecins
// ─────────────────────────────────────────
app.get('/api/doctors', (req, res) => {
  const users = loadUsers();
  const doctors = users
    .filter(u => u.role === 'doctor')
    .map(({ id, name, specialty }) => ({ id, name, specialty }));
  res.json(doctors);
});

// ─────────────────────────────────────────
// Route API — Historique
// ─────────────────────────────────────────
app.get('/api/history', (req, res) => {
  const history = loadHistory();
  res.json(history);
});

// ─────────────────────────────────────────
// Route API — Prescription (FHIR ServiceRequest)
// ─────────────────────────────────────────
const FHIR_URL = process.env.FHIR_URL || 'http://localhost:8080/fhir';

// Construit la ServiceRequest. L'id reprend le suffixe de la consultation :
// enc-001 -> sr-001 (même suffixe que pat-001 / enc-001).
function buildServiceRequest({ examen, patientId, encounterId, practitionerId, priority }) {
  const suffix = encounterId.replace(/^enc-/, '');
  const id = `sr-${suffix}`;
  return {
    resourceType: 'ServiceRequest',
    id,
    identifier: [{ system: 'urn:sih-its:servicerequest', value: id }],
    status: 'active',
    intent: 'order',
    priority: priority || 'routine',
    code: { text: examen },
    subject: { reference: `Patient/${patientId}` },
    encounter: { reference: `Encounter/${encounterId}` },
    requester: { reference: `Practitioner/${practitionerId}` },
    authoredOn: new Date().toISOString()
  };
}

app.post('/api/prescription', requireRole('doctor'), async (req, res) => {
  const { examen, patientId, encounterId, practitionerId, priority } = req.body;
  if (!examen || !patientId || !encounterId || !practitionerId) {
    return res.status(400).json({ error: 'Champs obligatoires : examen, patientId, encounterId, practitionerId.' });
  }
  if (!/^pat-\d+$/.test(patientId) || !/^enc-\d+$/.test(encounterId) || !/^prac-\d+$/.test(practitionerId)) {
    return res.status(400).json({ error: 'Identifiants attendus : pat-XXX, enc-XXX, prac-XXX.' });
  }
  const sr = buildServiceRequest({ examen, patientId, encounterId, practitionerId, priority });
  try {
    const r = await fetch(`${FHIR_URL}/ServiceRequest/${sr.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/fhir+json' },
      body: JSON.stringify(sr)
    });
    const body = await r.json();
    if (!r.ok) return res.status(502).json({ error: 'Le serveur FHIR a refusé la prescription.', detail: body });
    console.log(`[FHIR] ServiceRequest ${sr.id} enregistrée`);
    res.status(201).json({ message: 'Prescription enregistrée.', serviceRequest: body });
  } catch (e) {
    res.status(503).json({ error: 'Serveur FHIR injoignable : ' + e.message });
  }
});

// Lecture des prescriptions d'un patient (pour l'affichage dans le dossier)
app.get('/api/prescriptions', requireRole('doctor', 'radiologue', 'secretariat', 'admin'), async (req, res) => {
  const patient = req.query.patient;
  if (!patient) return res.status(400).json({ error: 'Paramètre patient requis.' });
  try {
    const r = await fetch(`${FHIR_URL}/ServiceRequest?patient=${encodeURIComponent(patient)}`);
    res.status(r.status).json(await r.json());
  } catch (e) {
    res.status(503).json({ error: 'Serveur FHIR injoignable : ' + e.message });
  }
});

// ─────────────────────────────────────────
// Dossier patient : lecture du dossier FHIR + image Orthanc
// (le navigateur ne parle jamais directement à FHIR ni à Orthanc)
// ─────────────────────────────────────────
const ORTHANC_URL = (process.env.ORTHANC_URL || 'http://localhost:8043').replace(/\/$/, '');
const ORTHANC_USER = process.env.ORTHANC_USER || 'orthanc';
const ORTHANC_PASSWORD = process.env.ORTHANC_PASSWORD || '';
const orthancAuth = 'Basic ' + Buffer.from(ORTHANC_USER + ':' + ORTHANC_PASSWORD).toString('base64');
const DOSSIER_ROLES = ['doctor', 'radiologue', 'secretariat', 'admin'];

async function fhirGet(p) {
  const r = await fetch(FHIR_URL + p, { headers: { Accept: 'application/fhir+json' } });
  return r.ok ? r.json() : null;
}
const bundleResources = b => ((b && b.entry) || []).map(e => e.resource);

// Dossier complet d'un patient : GET /fhir/<Ressource>?patient=pat-XXX pour chaque type
app.get('/api/patient-record/:id', requireRole(...DOSSIER_ROLES), async (req, res) => {
  const id = req.params.id;
  if (!/^pat-\d+$/.test(id)) return res.status(400).json({ error: 'Identifiant attendu : pat-XXX.' });
  try {
    const q = type => fhirGet(`/${type}?patient=${id}&_count=50`);
    const [patient, encounters, requests, documents, reports, studies] = await Promise.all([
      fhirGet(`/Patient/${id}`), q('Encounter'), q('ServiceRequest'),
      q('DocumentReference'), q('DiagnosticReport'), q('ImagingStudy')
    ]);
    if (!patient) return res.status(404).json({ error: 'Patient introuvable : ' + id });
    res.json({
      patient,
      encounters: bundleResources(encounters),
      serviceRequests: bundleResources(requests),
      documentReferences: bundleResources(documents),
      diagnosticReports: bundleResources(reports),
      imagingStudies: bundleResources(studies)
    });
  } catch (e) {
    res.status(503).json({ error: 'Serveur FHIR injoignable : ' + e.message });
  }
});

// Compte rendu CDA (Binary FHIR) cité par DocumentReference.content.attachment.url
app.get('/api/binary/:id', requireRole(...DOSSIER_ROLES), async (req, res) => {
  if (!/^[A-Za-z0-9.-]+$/.test(req.params.id)) return res.status(400).json({ error: 'Identifiant invalide.' });
  try {
    const r = await fetch(`${FHIR_URL}/Binary/${req.params.id}`);
    if (!r.ok) return res.status(r.status).json({ error: 'Document introuvable.' });
    res.set('Content-Type', r.headers.get('content-type') || 'application/octet-stream');
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    res.status(503).json({ error: 'Serveur FHIR injoignable : ' + e.message });
  }
});

// Aperçu de l'image d'une étude Orthanc (première instance)
app.get('/api/orthanc/study/:studyId/preview', requireRole(...DOSSIER_ROLES), async (req, res) => {
  if (!/^[0-9a-f-]+$/i.test(req.params.studyId)) return res.status(400).json({ error: 'Identifiant d\'étude invalide.' });
  try {
    const list = await fetch(`${ORTHANC_URL}/studies/${req.params.studyId}/instances`, { headers: { Authorization: orthancAuth } });
    if (!list.ok) return res.status(list.status === 404 ? 404 : 502).json({ error: 'Étude introuvable dans Orthanc.' });
    const instances = await list.json();
    if (!instances.length) return res.status(404).json({ error: 'Aucune image dans cette étude.' });
    const img = await fetch(`${ORTHANC_URL}/instances/${instances[0].ID}/preview`, { headers: { Authorization: orthancAuth } });
    if (!img.ok) return res.status(502).json({ error: 'Aperçu indisponible.' });
    res.set('Content-Type', img.headers.get('content-type') || 'image/png');
    res.send(Buffer.from(await img.arrayBuffer()));
  } catch (e) {
    res.status(503).json({ error: 'Orthanc injoignable : ' + e.message });
  }
});

// ─────────────────────────────────────────
// Secrétariat : création d'un patient et d'une consultation (FHIR)
// Identifiants à suffixe commun : pat-002 -> enc-002 -> sr-002
// ─────────────────────────────────────────
async function fhirPut(type, resource) {
  const r = await fetch(`${FHIR_URL}/${type}/${resource.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/fhir+json' },
    body: JSON.stringify(resource)
  });
  return { ok: r.ok, body: await r.json() };
}

const NAME_RE = /^[A-Za-zÀ-ÖØ-öø-ÿ' -]{1,60}$/;
const GENDERS = ['male', 'female', 'other', 'unknown'];

// Médecins proposés pour une consultation (comptes ayant un identifiant Practitioner)
app.get('/api/sih/practitioners', requireRole('secretariat'), (req, res) => {
  const list = loadUsers()
    .filter(u => u.role === 'doctor' && u.practitionerId)
    .map(u => ({ practitionerId: u.practitionerId, name: u.name, specialty: u.specialty }));
  res.json(list);
});

app.post('/api/sih/patient', requireRole('secretariat'), async (req, res) => {
  const nom = String(req.body.nom || '').trim();
  const prenom = String(req.body.prenom || '').trim();
  const naissance = String(req.body.naissance || '').trim();
  const sexe = String(req.body.sexe || '').trim();
  if (!NAME_RE.test(nom) || !NAME_RE.test(prenom)) {
    return res.status(400).json({ error: 'Nom et prénom obligatoires (lettres, espaces, tirets, 60 caractères maximum).' });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(naissance) || isNaN(Date.parse(naissance)) || new Date(naissance) > new Date()) {
    return res.status(400).json({ error: 'Date de naissance invalide (format AAAA-MM-JJ, pas dans le futur).' });
  }
  if (!GENDERS.includes(sexe)) return res.status(400).json({ error: 'Sexe invalide.' });

  try {
    // Pas de doublon : même nom, prénom et date de naissance
    const same = bundleResources(await fhirGet(`/Patient?family=${encodeURIComponent(nom)}&birthdate=${naissance}&_count=50`))
      .filter(p => (p.name || []).some(n => (n.family || '').toLowerCase() === nom.toLowerCase()
        && (n.given || []).some(g => g.toLowerCase() === prenom.toLowerCase())));
    if (same.length) {
      return res.status(409).json({ error: `Ce patient existe déjà dans le SIH (${same[0].id}).`, patientId: same[0].id });
    }
    // Prochain identifiant : pat-00N
    const ids = bundleResources(await fhirGet('/Patient?_count=200&_elements=id'))
      .map(p => parseInt(String(p.id).replace('pat-', ''), 10)).filter(Number.isFinite);
    const id = 'pat-' + String(Math.max(0, ...ids) + 1).padStart(3, '0');

    const patient = {
      resourceType: 'Patient',
      id,
      identifier: [{ system: 'urn:sih-its:patient', value: id }],
      name: [{ family: nom, given: [prenom] }],
      gender: sexe,
      birthDate: naissance
    };
    const r = await fhirPut('Patient', patient);
    if (!r.ok) return res.status(502).json({ error: 'Le serveur FHIR a refusé le patient.', detail: r.body });
    console.log(`[FHIR] Patient ${id} créé`);
    res.status(201).json({ message: 'Patient créé.', patient: r.body });
  } catch (e) {
    res.status(503).json({ error: 'Serveur FHIR injoignable : ' + e.message });
  }
});

app.post('/api/sih/encounter', requireRole('secretariat'), async (req, res) => {
  const { patientId, practitionerId } = req.body;
  const motif = String(req.body.motif || '').trim();
  if (!/^pat-\d+$/.test(patientId || '') || !/^prac-\d+$/.test(practitionerId || '')) {
    return res.status(400).json({ error: 'Patient (pat-XXX) et médecin (prac-XXX) obligatoires.' });
  }
  if (!motif || motif.length > 200) return res.status(400).json({ error: 'Motif obligatoire (200 caractères maximum).' });

  try {
    if (!(await fhirGet(`/Patient/${patientId}`))) return res.status(404).json({ error: 'Patient introuvable : ' + patientId });
    const id = 'enc-' + patientId.replace('pat-', '');   // même suffixe que le patient
    if (await fhirGet(`/Encounter/${id}`)) {
      return res.status(409).json({ error: `Une consultation existe déjà pour ce patient (${id}).`, encounterId: id });
    }
    const encounter = {
      resourceType: 'Encounter',
      id,
      status: 'in-progress',
      class: { system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'AMB', display: 'ambulatory' },
      subject: { reference: `Patient/${patientId}` },
      participant: [{ individual: { reference: `Practitioner/${practitionerId}` } }],
      reasonCode: [{ text: motif }]
    };
    const r = await fhirPut('Encounter', encounter);
    if (!r.ok) return res.status(502).json({ error: 'Le serveur FHIR a refusé la consultation.', detail: r.body });
    console.log(`[FHIR] Encounter ${id} créée`);
    res.status(201).json({ message: 'Consultation créée.', encounter: r.body });
  } catch (e) {
    res.status(503).json({ error: 'Serveur FHIR injoignable : ' + e.message });
  }
});

// ─────────────────────────────────────────
// Route API — Journal d'accès (administrateur uniquement)
// ─────────────────────────────────────────
app.get('/api/admin/logs', requireRole('admin'), (req, res) => {
  if (!fs.existsSync(LOG_FILE)) return res.json([]);
  const lines = fs.readFileSync(LOG_FILE, 'utf-8').split('\n').filter(Boolean);
  const entries = lines.slice(-200).map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean).reverse();
  res.json(entries);
});

// ─────────────────────────────────────────
// Route API — FHIR Observation
// ─────────────────────────────────────────
app.post('/api/fhir/observation', (req, res) => {
  const { patientId, heartRate, temperature, spo2, timestamp } = req.body;
  const observations = [];

  if (heartRate !== undefined) {
    observations.push(buildObservation({
      id: uuidv4(), patientId, timestamp,
      loincCode: '8867-4', loincDisplay: 'Heart rate',
      value: heartRate, unit: 'beats/minute', ucumUnit: '/min',
      snomedCode: '364075005', snomedDisplay: 'Heart rate (observable entity)'
    }));
  }
  if (temperature !== undefined) {
    observations.push(buildObservation({
      id: uuidv4(), patientId, timestamp,
      loincCode: '8310-5', loincDisplay: 'Body temperature',
      value: temperature, unit: 'Cel', ucumUnit: 'Cel',
      snomedCode: '386725007', snomedDisplay: 'Body temperature (observable entity)'
    }));
  }
  if (spo2 !== undefined) {
    observations.push(buildObservation({
      id: uuidv4(), patientId, timestamp,
      loincCode: '2708-6', loincDisplay: 'Oxygen saturation in Arterial blood',
      value: spo2, unit: '%', ucumUnit: '%',
      snomedCode: '103228002', snomedDisplay: 'Hemoglobin saturation with oxygen (observable entity)'
    }));
  }
  res.json({ observations });
});

function buildObservation({ id, patientId, timestamp, loincCode, loincDisplay, value, unit, ucumUnit, snomedCode, snomedDisplay }) {
  return {
    resourceType: 'Observation',
    id,
    status: 'final',
    category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'vital-signs', display: 'Vital Signs' }] }],
    code: {
      coding: [
        { system: 'http://loinc.org', code: loincCode, display: loincDisplay },
        { system: 'http://snomed.info/sct', code: snomedCode, display: snomedDisplay }
      ],
      text: loincDisplay
    },
    subject: { reference: `Patient/${patientId}` },
    effectiveDateTime: timestamp || new Date().toISOString(),
    valueQuantity: { value, unit, system: 'http://unitsofmeasure.org', code: ucumUnit }
  };
}

// ─────────────────────────────────────────
// Gestion des salles
// ─────────────────────────────────────────
const rooms = {};

// ─────────────────────────────────────────
// Socket.IO
// ─────────────────────────────────────────
io.on('connection', (socket) => {
  console.log(`[Socket] Connecté : ${socket.id}`);

  socket.on('join-room', ({ roomId, userId, role }) => {
    socket.join(roomId);
    socket.data.roomId = roomId;
    socket.data.userId = userId;
    socket.data.role = role;
    if (!rooms[roomId]) rooms[roomId] = {};
    rooms[roomId][role] = socket.id;
    console.log(`[Room] ${role} (${userId}) a rejoint la salle ${roomId}`);
    socket.to(roomId).emit('user-joined', { role, userId });
  });

  // ── Appel médecin ──
  socket.on('call-doctor', ({ doctorId, roomId, patientName }) => {
    console.log(`[Appel] Patient appelle le médecin ${doctorId}`);
    socket.to('waiting_' + doctorId).emit('incoming-call', { roomId, patientName });
  });

  // ── Signalisation WebRTC ──
  socket.on('offer', ({ roomId, sdp }) => {
    console.log(`[WebRTC] Offre SDP reçue pour la salle ${roomId}`);
    socket.to(roomId).emit('offer', { sdp });
  });

  socket.on('answer', ({ roomId, sdp }) => {
    console.log(`[WebRTC] Réponse SDP reçue pour la salle ${roomId}`);
    socket.to(roomId).emit('answer', { sdp });
  });

  socket.on('ice-candidate', ({ roomId, candidate }) => {
    socket.to(roomId).emit('ice-candidate', { candidate });
  });

  // ── Pseudo-capteur ──
  socket.on('start-sensor', ({ roomId }) => {
    console.log(`[Capteur] Démarrage pour la salle ${roomId}`);
    const interval = setInterval(() => {
      if (!rooms[roomId]) { clearInterval(interval); return; }
      io.to(roomId).emit('sensor-data', generateSensorData());
    }, 2000);
    socket.data.sensorInterval = interval;
  });

  socket.on('stop-sensor', () => {
    if (socket.data.sensorInterval) clearInterval(socket.data.sensorInterval);
  });

  // ── Chat ──
  socket.on('chat-message', ({ roomId, name, text, role }) => {
    io.to(roomId).emit('chat-message', { name, text, role });
  });

  // ── Déconnexion ──
  socket.on('disconnect', () => {
    console.log(`[Socket] Déconnecté : ${socket.id}`);
    if (socket.data.sensorInterval) clearInterval(socket.data.sensorInterval);

    const { roomId, role, userId } = socket.data;
    if (roomId && rooms[roomId]) {

      // Sauvegarder dans l'historique si consultation réelle
      if (rooms[roomId].patient && rooms[roomId].doctor) {
        const users = loadUsers();
        const history = loadHistory();
        history.push({
          id: uuidv4(),
          roomId,
          date: new Date().toISOString(),
          patientId: rooms[roomId].patient ? userId : null,
          doctorId: rooms[roomId].doctor ? userId : null,
          duration: '~consultation'
        });
        saveHistory(history);
      }

      delete rooms[roomId][role];
      if (Object.keys(rooms[roomId]).length === 0) delete rooms[roomId];
      socket.to(roomId).emit('user-left', { role });
    }
  });
});

// ─────────────────────────────────────────
// Génération pseudo-capteur
// ─────────────────────────────────────────
function generateSensorData() {
  return {
    timestamp: new Date().toISOString(),
    heartRate: Math.round(70 + (Math.random() - 0.5) * 20),
    temperature: parseFloat((36.6 + (Math.random() - 0.5) * 1.0).toFixed(1)),
    spo2: Math.round(97 + (Math.random() - 0.5) * 4)
  };
}

// ─────────────────────────────────────────
// Démarrage
// ─────────────────────────────────────────
server.listen(PORT, '0.0.0.0', () => {
  console.log(`Serveur démarré sur http://localhost:${PORT}`);
});