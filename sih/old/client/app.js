const socket = io();
let myRole = '', currentUser = null, localStream = null;
let peerConnections = {}, chart = null, currentRoomId = '', currentSpec = '';

// --- CONFIGURATION WebRTC COMPLÈTE AVEC TURN (OBLIGATOIRE SELON CAHIER DES CHARGES) ---
const rtcConfig = {
    iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        // Serveurs TURN d'infrastructure (Relais obligatoire pour réseaux différents)
        {
            urls: 'turn:openrelay.metered.ca:80',
            username: 'openrelayproject',
            credential: 'openrelayproject'
        },
        {
            urls: 'turn:openrelay.metered.ca:443',
            username: 'openrelayproject',
            credential: 'openrelayproject'
        },
        {
            urls: 'turn:openrelay.metered.ca:443?transport=tcp',
            username: 'openrelayproject',
            credential: 'openrelayproject'
        }
    ],
    iceCandidatePoolSize: 10,
};

// --- AUTHENTIFICATION, INSCRIPTION & DÉCONNEXION ---
async function login() {
    const res = await fetch('/api/login', { 
        method: 'POST', headers: {'Content-Type': 'application/json'}, 
        body: JSON.stringify({
            email: document.getElementById('email').value, 
            password: document.getElementById('password').value
        })
    });
    const result = await res.json();
    if(result.success) {
        currentUser = result.user; myRole = result.user.role;
        document.getElementById('auth-screen').classList.add('hidden');
        document.getElementById('main-app').classList.remove('hidden');
        document.getElementById('logout-btn').classList.remove('hidden'); 
        document.getElementById('user-info').innerText = `${currentUser.name} (${myRole})`;
        if(myRole === 'patient') showPatientHome(); else initMedecinHome();
    }
}

function logout() {
    if (localStream) localStream.getTracks().forEach(track => track.stop());
    location.reload(); 
}

function showRegister(show) {
    document.getElementById('login-box').classList.toggle('hidden', show);
    document.getElementById('register-box').classList.toggle('hidden', !show);
}

function toggleSpecSelect() {
    const role = document.getElementById('reg-role').value;
    document.getElementById('spec-select-container').classList.toggle('hidden', role !== 'medecin');
}

async function register() {
    const userData = {
        name: document.getElementById('reg-name').value,
        email: document.getElementById('reg-email').value,
        password: document.getElementById('reg-password').value,
        role: document.getElementById('reg-role').value,
        specialty: document.getElementById('reg-role').value === 'medecin' ? document.getElementById('reg-spec').value : null
    };
    const res = await fetch('/api/register', { 
        method: 'POST', headers: {'Content-Type': 'application/json'}, 
        body: JSON.stringify(userData) 
    });
    const result = await res.json();
    if(result.success) { 
        alert("Compte créé avec succès !"); 
        showRegister(false); 
    }
}

function showView(id) {
    document.querySelectorAll('section').forEach(s => s.classList.add('hidden'));
    document.getElementById(id).classList.remove('hidden');
}

function toggleFhirModal() { 
    document.getElementById('fhir-modal').classList.toggle('hidden'); 
}

// --- LOGIQUE PATIENT (Unités de soins & Motif) ---
function showPatientHome() {
    showView('patient-view');
    document.getElementById('patient-view').innerHTML = `
        <h2 style="text-align:center; margin-top:30px;">Unités de Soins</h2>
        <div class="grid-specs">
            <div class="spec-card" onclick="showMedecinsBySpec('cardiologie')"><h3>❤️ Cardiologie</h3></div>
            <div class="spec-card" onclick="showMedecinsBySpec('nutrition')"><h3>🍎 Nutrition</h3></div>
            <div class="spec-card" onclick="showMedecinsBySpec('psychologie')"><h3>🧠 Psychologie</h3></div>
        </div>`;
}

async function showMedecinsBySpec(spec) {
    const res = await fetch('/api/medecins');
    const medecins = await res.json();
    const filtre = medecins.filter(m => m.specialty === spec);
    let html = `<div style="padding: 20px;"><button onclick="showPatientHome()" class="btn-back">← Retour</button></div>
                <h2 style="text-align:center;">Médecins en ${spec}</h2><div class="grid-specs">`;
    filtre.forEach(m => {
        html += `<div class="spec-card"><h4>Dr. ${m.name}</h4><button class="btn-main" onclick="selectDoc('${m.name}','${spec}')">Consulter</button></div>`;
    });
    document.getElementById('patient-view').innerHTML = html + "</div>";
}

function selectDoc(name, spec) {
    currentSpec = spec; 
    showView('form-view');
    document.getElementById('selected-doc-label').innerText = "Consultation avec Dr. " + name;
}

function sendToWaitingRoom() { 
    const symptoms = document.getElementById('p-symptoms').value;
    socket.emit("patient-waiting", { 
        name: currentUser.name, 
        category: currentSpec, 
        reason: symptoms 
    }); 
    showView('waiting-view'); 
}

// --- LOGIQUE MEDECIN (Liste d'attente) ---
function initMedecinHome() {
    showView('medecin-view');
    document.getElementById('medecin-view').innerHTML = `
        <div style="background:white; padding:30px; border-radius:20px; max-width:600px; margin:auto; border:1px solid #e2e8f0;">
            <h3>Unité : ${currentUser.specialty.toUpperCase()}</h3>
            <p>Patients en attente :</p><div id="waiting-list"></div>
        </div>`;
    socket.emit("set-doctor-specialty", currentUser.specialty);
}

socket.on("update-waiting-list", (list) => {
    const cont = document.getElementById('waiting-list');
    if(cont) cont.innerHTML = list.map(p => `
        <div style="display:flex; flex-direction:column; padding:15px; background:#f8fafc; border-radius:12px; margin-bottom:10px; border:1px solid #e2e8f0;">
            <div style="display:flex; justify-content:space-between; align-items:center;">
                <span><b>Patient :</b> ${p.name}</span>
                <button class="btn-main" style="width:auto;" onclick="accept('${p.roomId}','${p.id}')">Répondre</button>
            </div>
            <div style="margin-top:10px; font-size:12px; color:#64748b;"><b>Motif :</b> ${p.reason || 'Non précisé'}</div>
        </div>`).join('');
});

function accept(roomId, pId) {
    currentRoomId = roomId;
    socket.emit("medecin-accepts", { roomId, patientSocketId: pId });
    initVisio(roomId);
}

socket.on("doctor-is-coming", (data) => { 
    currentRoomId = data.roomId; 
    initVisio(data.roomId); 
});

// --- VISIO & CAPTEUR INTEROPÉRABLE HL7 FHIR (LOINC & SNOMED CT) ---
async function initVisio(rid) {
    showView('visio-view');
    try {
        localStream = await navigator.mediaDevices.getUserMedia({video: true, audio: true});
        document.getElementById('localVideo').srcObject = localStream;
        
        if(myRole === 'medecin') { 
            document.getElementById('medecin-tools').classList.remove('hidden'); 
            initBpmChart(); 
        }
        
        socket.emit('join-room', {roomId: rid});

        if(myRole === 'patient') {
            setInterval(() => {
                socket.emit('data-sensor', { 
                    roomId: rid, 
                    bpm: 70 + Math.floor(Math.random() * 20), 
                    temp: (36.5 + Math.random()).toFixed(1), 
                    username: currentUser.name 
                });
            }, 3000);
        }
    } catch (err) {
        console.error("Erreur d'accès aux médias :", err);
    }
}

socket.on('data-sensor', (data) => {
    if(myRole === 'medecin' && chart) {
        chart.data.datasets[0].data.push(data.bpm); 
        chart.data.datasets[0].data.shift(); 
        chart.update();
        
        // Modélisation stricte d'une ressource FHIR Observation demandée pour l'évaluation
        const fhir = {
            resourceType: "Observation", 
            status: "final",
            code: { 
                coding: [{ system: "http://loinc.org", code: "8867-4", display: "Heart rate" }] 
            },
            subject: { display: data.username },
            effectiveDateTime: new Date().toISOString(),
            valueQuantity: { 
                value: data.bpm, 
                unit: "bpm", 
                system: "http://unitsofmeasure.org", 
                code: "/min" 
            },
            interpretation: [{ 
                coding: [{ system: "http://snomed.info/sct", code: "263678003", display: "At rest" }] 
            }]
        };
        document.getElementById('fhir-json').textContent = JSON.stringify(fhir, null, 2);
    }
});

// --- ENGINE SIGNALING WebRTC DETAILED ---
function createPC(sid) {
    const pc = new RTCPeerConnection(rtcConfig);
    peerConnections[sid] = pc;
    
    if (localStream) {
        localStream.getTracks().forEach(t => pc.addTrack(t, localStream));
    }

    pc.onicecandidate = e => {
        if (e.candidate) socket.emit("ice-candidate", {to: sid, candidate: e.candidate});
    };

    pc.ontrack = e => {
        const remoteVid = document.getElementById('remoteVideo');
        if (remoteVid.srcObject !== e.streams[0]) {
            remoteVid.srcObject = e.streams[0];
            remoteVid.play().catch(err => console.log("Attente interaction"));
        }
    };
    return pc;
}

socket.on("peer-joined", async (d) => {
    const pc = createPC(d.socketId);
    const offer = await pc.createOffer(); 
    await pc.setLocalDescription(offer);
    socket.emit("offer", {to: d.socketId, offer});
});

socket.on("offer", async (d) => {
    const pc = createPC(d.from);
    await pc.setRemoteDescription(new RTCSessionDescription(d.offer));
    const ans = await pc.createAnswer(); 
    await pc.setLocalDescription(ans);
    socket.emit("answer", {to: d.from, answer: ans});
});

socket.on("answer", (d) => {
    if (peerConnections[d.from]) {
        peerConnections[d.from].setRemoteDescription(new RTCSessionDescription(d.answer));
    }
});

socket.on("ice-candidate", (d) => {
    if (peerConnections[d.from]) {
        peerConnections[d.from].addIceCandidate(new RTCIceCandidate(d.candidate)).catch(e => {});
    }
});

// --- GRAPHIQUE & MESSAGERIE TEXTUELLE ---
function initBpmChart() {
    chart = new Chart(document.getElementById('bpmChart'), {
        type: 'line',
        data: { labels: Array(10).fill(''), datasets: [{ label: 'BPM', data: Array(10).fill(75), borderColor: 'red', tension: 0.4 }] },
        options: { animation: false, scales: { y: { min: 40, max: 120 } } }
    });
}

function sendMessage() {
    const input = document.getElementById('chat-input');
    if (input.value && currentRoomId) {
        socket.emit("send-chat-message", { roomId: currentRoomId, user: currentUser.name, message: input.value });
        input.value = "";
    }
}

socket.on("receive-chat-message", (data) => {
    const chatContainer = document.getElementById('chat-messages');
    const isMe = data.user === currentUser.name;
    
    const msgDiv = document.createElement('div');
    msgDiv.className = `message ${isMe ? 'msg-me' : 'msg-other'}`;
    
    msgDiv.innerHTML = `
        <span class="msg-info">${isMe ? 'Moi' : data.user}</span>
        ${data.message}
    `;
    
    chatContainer.appendChild(msgDiv);
    chatContainer.scrollTop = chatContainer.scrollHeight;
});