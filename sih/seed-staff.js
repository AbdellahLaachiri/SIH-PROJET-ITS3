// Crée les comptes du personnel (secrétariat, médecin, radiologue, administrateur).
// Usage : node seed-staff.js   (mot de passe : variable STAFF_PASSWORD, sinon "Sih2026!")
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');

const FILE = path.join(__dirname, 'data', 'users.json');
const password = process.env.STAFF_PASSWORD || 'Sih2026!';
const users = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE, 'utf-8')) : [];

const staff = [
  { name: 'Sophie Secrétariat',  email: 'secretariat@sih.local', role: 'secretariat' },
  { name: 'Dr Claire Martin',    email: 'medecin@sih.local',     role: 'doctor', specialty: 'Médecine générale', practitionerId: 'prac-001' },
  { name: 'Dr Paul Bernard',     email: 'radiologue@sih.local',  role: 'radiologue', specialty: 'Radiologie', practitionerId: 'prac-002' },
  { name: 'Administrateur SIH',  email: 'admin@sih.local',       role: 'admin' }
];

let added = 0;
for (const s of staff) {
  if (users.find(u => u.email === s.email)) { console.log('Existe déjà :', s.email); continue; }
  users.push({
    id: uuidv4(), name: s.name, email: s.email,
    password: bcrypt.hashSync(password, 10),
    role: s.role, specialty: s.specialty || null,
    practitionerId: s.practitionerId || null,
    createdAt: new Date().toISOString()
  });
  added++;
  console.log('Créé :', s.email, '→', s.role);
}
fs.writeFileSync(FILE, JSON.stringify(users, null, 2));
console.log(added + ' compte(s) ajouté(s). Mot de passe : ' + password);
