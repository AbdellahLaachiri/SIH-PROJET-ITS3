const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());

// --- CORRECTION DU CHEMIN VERS LE DOSSIER CLIENT ---
// On remonte d'un niveau (../) car le script est dans le dossier /server
app.use(express.static(path.join(__dirname, '../client')));

// --- BASE DE DONNÉES SIMULÉE ---
const users = []; 
const waitingList = []; 

// --- ROUTES API ---

// Inscription
app.post('/api/register', (req, res) => {
    const { name, email, password, role, specialty } = req.body;
    if (users.find(u => u.email === email)) {
        return res.json({ success: false, message: "Email déjà utilisé" });
    }
    users.push({ name, email, password, role, specialty });
    res.json({ success: true });
});

// Connexion
app.post('/api/login', (req, res) => {
    const { email, password } = req.body;
    const user = users.find(u => u.email === email && u.password === password);
    if (user) {
        res.json({ success: true, user });
    } else {
        res.json({ success: false, message: "Identifiants incorrects" });
    }
});

// Liste des médecins
app.get('/api/medecins', (req, res) => {
    const medecins = users.filter(u => u.role === 'medecin');
    res.json(medecins);
});

// --- LOGIQUE SOCKET.IO ---

io.on('connection', (socket) => {
    console.log('Nouvelle connexion :', socket.id);

    socket.on('set-doctor-specialty', (spec) => {
        socket.join(`room-${spec}`);
        const filteredList = waitingList.filter(p => p.category === spec);
        socket.emit('update-waiting-list', filteredList);
    });

    socket.on('patient-waiting', (data) => {
        const patientRequest = {
            id: socket.id,
            name: data.name,
            category: data.category,
            reason: data.reason,
            roomId: `room-${socket.id}`
        };
        waitingList.push(patientRequest);
        io.to(`room-${data.category}`).emit('update-waiting-list', 
            waitingList.filter(p => p.category === data.category)
        );
    });

    socket.on('medecin-accepts', (data) => {
        const index = waitingList.findIndex(p => p.id === data.patientSocketId);
        if (index !== -1) {
            const patient = waitingList.splice(index, 1)[0];
            io.to(data.patientSocketId).emit('doctor-is-coming', { roomId: data.roomId });
            io.to(`room-${patient.category}`).emit('update-waiting-list', 
                waitingList.filter(p => p.category === patient.category)
            );
        }
    });

    // --- SIGNALING WebRTC ---
    socket.on('join-room', (data) => {
        socket.join(data.roomId);
        socket.to(data.roomId).emit('peer-joined', { socketId: socket.id });
    });

    socket.on('offer', (data) => {
        io.to(data.to).emit('offer', { from: socket.id, offer: data.offer });
    });

    socket.on('answer', (data) => {
        io.to(data.to).emit('answer', { from: socket.id, answer: data.answer });
    });

    socket.on('ice-candidate', (data) => {
        io.to(data.to).emit('ice-candidate', { from: socket.id, candidate: data.candidate });
    });

    // --- CHAT ET CAPTEURS ---
    socket.on('data-sensor', (data) => {
        io.to(data.roomId).emit('data-sensor', data);
    });

    socket.on('send-chat-message', (data) => {
        io.to(data.roomId).emit('receive-chat-message', data);
    });

    socket.on('disconnect', () => {
        const index = waitingList.findIndex(p => p.id === socket.id);
        if (index !== -1) {
            const cat = waitingList[index].category;
            waitingList.splice(index, 1);
            io.to(`room-${cat}`).emit('update-waiting-list', waitingList.filter(p => p.category === cat));
        }
        console.log('Déconnexion :', socket.id);
    });
});

const PORT = 3000;
server.listen(PORT, () => {
    console.log(` Serveur tourne sur : http://localhost:${PORT}`);
    
});