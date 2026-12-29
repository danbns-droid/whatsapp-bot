import { makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';
import express from 'express';
import cors from 'cors';
import http from 'http';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { initializeApp } from 'firebase/app';
import { getFirestore, doc, setDoc, deleteDoc, collection, getDocs } from 'firebase/firestore';
import { getDatabase, ref, get, set } from 'firebase/database';

const app = express();

const ALLOWED_ORIGINS = [
    'https://yulas-studio-app.netlify.app',
    'http://localhost:3000',
    'http://localhost:5173'
];

const corsOptions = {
    origin(origin, callback) {
        if (!origin || ALLOWED_ORIGINS.includes(origin)) {
            return callback(null, true);
        }
        return callback(null, true);
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Origin', 'X-Requested-With', 'Accept'],
    optionsSuccessStatus: 204,
    maxAge: 86400
};

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

app.get('/health', (_req, res) => {
    res.status(200).json({
        ok: true,
        whatsappConnected: isSocketReady(),
        isConnecting,
        timestamp: new Date().toISOString()
    });
});

app.use(express.json({ limit: '256kb' }));

const server = http.createServer(app);
const STUDIO_PHONE = process.env.STUDIO_WHATSAPP_JID || '972504886580@s.whatsapp.net'; // מספר הוואטסאפ של הסטודיו
const AUTH_DIR = './auth_info_baileys';
const SESSION_COLLECTION = 'whatsapp_sessions';
const MAX_CHUNK_BASE64_BYTES = 700 * 1024; // סף בטוח מתחת למגבלת 1MB של Firestore
const BACKUP_DEBOUNCE_MS = 12000;

// הגדרת Firebase
const firebaseConfig = {
    apiKey: "AIzaSyDjPBynU-kEAZhXb2yIXiExlGB81p6QN6U",
    authDomain: "yulas-studio.firebaseapp.com",
    databaseURL: "https://yulas-studio-default-rtdb.firebaseio.com",
    projectId: "yulas-studio",
    storageBucket: "yulas-studio.firebasestorage.app",
    messagingSenderId: "97526172718",
    appId: "1:97526172718:web:ddfe735cb30f501c3663bf"
};

// אתחול Firebase
const firebaseApp = initializeApp(firebaseConfig);
const db = getFirestore(firebaseApp);
const rtdb = getDatabase(firebaseApp);

let sock = null;
let latestQR = null;
let isConnecting = false;
let isBackingUp = false;
let backupTimeout = null;
let reconnectTimer = null;
let reconnectAttempts = 0;

// ==========================================
// מנגנון מטמון למניעת "בהמתנה להודעה זו" (Retry & Store)
// ==========================================
const retryCacheMap = new Map();
const msgRetryCounterCache = {
    get: (key) => retryCacheMap.get(key),
    set: (key, value) => retryCacheMap.set(key, value),
    del: (key) => retryCacheMap.delete(key),
    flushAll: () => retryCacheMap.clear()
};

const sentMessageStore = new Map();
const MAX_STORED_MESSAGES = 200;

function saveMessageToStore(msgObj, textContent) {
    if (msgObj?.key?.id) {
        sentMessageStore.set(msgObj.key.id, { conversation: textContent });
        if (sentMessageStore.size > MAX_STORED_MESSAGES) {
            const firstKey = sentMessageStore.keys().next().value;
            sentMessageStore.delete(firstKey);
        }
    }
}

// ==========================================
// מנגנון לוגים עבור הדשבורד החיצוני
// ==========================================
const sentMessagesLog = [];
const MAX_LOGS = 50;

function logOutgoingMessage(to, text) {
    sentMessagesLog.unshift({
        timestamp: new Date().toISOString(),
        to: typeof to === 'string' ? to.replace('@s.whatsapp.net', '') : to,
        text: typeof text === 'string' ? text : JSON.stringify(text)
    });
    if (sentMessagesLog.length > MAX_LOGS) {
        sentMessagesLog.pop();
    }
}
// ==========================================

function isSocketReady() {
    return Boolean(sock && sock.user && !sock.ws?.isClosed);
}

async function waitForReadySocket(timeoutMs = 10000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (isSocketReady()) return true;
        await new Promise((r) => setTimeout(r, 400));
    }
    return isSocketReady();
}

async function sendWithRetry(jid, content, retries = 1) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
        const ready = await waitForReadySocket(10000);
        if (!ready) {
            lastError = new Error('הבוט מתנתק או מתחבר מחדש כעת');
        } else {
            try {
                return await sock.sendMessage(jid, content);
            } catch (err) {
                lastError = err;
            }
        }
        if (attempt < retries) {
            await new Promise((r) => setTimeout(r, 2000));
        }
    }
    throw lastError;
}

function clearReconnectTimer() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }
}

function scheduleReconnect(delayMs, fn) {
    clearReconnectTimer();
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        fn();
    }, delayMs);
}

async function cleanupSocket() {
    if (!sock) return;

    const currentSock = sock;
    sock = null;

    try {
        currentSock.ev.removeAllListeners('connection.update');
        currentSock.ev.removeAllListeners('creds.update');
    } catch (e) {}

    try {
        if (typeof currentSock.end === 'function') {
            await currentSock.end(undefined);
        } else {
            currentSock.ws?.close();
        }
    } catch (e) {}
}

function clearLocalAuthDir() {
    if (fs.existsSync(AUTH_DIR)) {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
}

async function clearFirestoreSession() {
    const colRef = collection(db, SESSION_COLLECTION);
    const snap = await getDocs(colRef);
    const deletions = snap.docs.map((d) => deleteDoc(d.ref));
    await Promise.all(deletions);
}

// שומרים את כל קובצי הסשן כולל pre-key-* כדי למנוע שגיאות פענוח של Signal
function shouldBackupFile(_fileName) {
    return true;
}

// שחזור סשן דחוס ומפוצל מ-Firestore
async function restoreSessionFromFirestore() {
    try {
        const colRef = collection(db, SESSION_COLLECTION);
        const snap = await getDocs(colRef);

        if (snap.empty) {
            console.log("ℹ️ No session found in Firestore.");
            return;
        }

        const mergedFiles = {};

        for (const docSnap of snap.docs) {
            const data = docSnap.data();
            let sessionFiles = {};

            if (data.compressedData) {
                const buffer = Buffer.from(data.compressedData, 'base64');
                const decompressed = zlib.gunzipSync(buffer).toString('utf8');
                sessionFiles = JSON.parse(decompressed);
            } else if (data.files) {
                sessionFiles = data.files;
            }

            Object.assign(mergedFiles, sessionFiles);
        }

        const fileNames = Object.keys(mergedFiles);
        if (fileNames.length === 0) return;

        clearLocalAuthDir();
        fs.mkdirSync(AUTH_DIR, { recursive: true });

        for (const fileName of fileNames) {
            fs.writeFileSync(path.join(AUTH_DIR, fileName), mergedFiles[fileName]);
        }

        console.log(`✅ Successfully restored ${fileNames.length} session files from Firestore (Chunked Gzip)!`);
    } catch (error) {
        console.error("❌ Failed to restore session from Firestore:", error.message);
    }
}

// איחוד כתיבות לסשן
function triggerDebouncedBackup() {
    if (backupTimeout) clearTimeout(backupTimeout);
    backupTimeout = setTimeout(() => {
        backupTimeout = null;
        backupSessionToFirestore();
    }, BACKUP_DEBOUNCE_MS);
}

function buildChunks(filesMap) {
    const entries = Object.entries(filesMap);
    entries.sort(([a], [b]) => {
        if (a === 'creds.json') return -1;
        if (b === 'creds.json') return 1;
        return a.localeCompare(b);
    });

    const chunks = [];
    let current = {};

    for (const [name, content] of entries) {
        const candidate = { ...current, [name]: content };
        const compressedBase64 = zlib.gzipSync(JSON.stringify(candidate)).toString('base64');
        const byteLength = Buffer.byteLength(compressedBase64, 'utf8');

        if (byteLength > MAX_CHUNK_BASE64_BYTES && Object.keys(current).length > 0) {
            const currentBase64 = zlib.gzipSync(JSON.stringify(current)).toString('base64');
            chunks.push({ compressedData: currentBase64, fileCount: Object.keys(current).length });
            current = { [name]: content };
        } else {
            current = candidate;
        }
    }

    if (Object.keys(current).length > 0) {
        const currentBase64 = zlib.gzipSync(JSON.stringify(current)).toString('base64');
        chunks.push({ compressedData: currentBase64, fileCount: Object.keys(current).length });
    }

    return chunks;
}

// גיבוי דחוס ומפוצל ל-Firestore כדי לעקוף את מגבלת 1MB למסמך
async function backupSessionToFirestore() {
    if (isBackingUp) return;
    isBackingUp = true;

    try {
        if (!fs.existsSync(AUTH_DIR)) return;
        const files = fs.readdirSync(AUTH_DIR);
        if (files.length === 0) return;

        const sessionFiles = {};
        for (const file of files) {
            if (!shouldBackupFile(file)) continue;
            const filePath = path.join(AUTH_DIR, file);
            if (fs.statSync(filePath).isFile()) {
                sessionFiles[file] = fs.readFileSync(filePath, 'utf8');
            }
        }

        if (Object.keys(sessionFiles).length === 0) return;

        const chunks = buildChunks(sessionFiles);
        const nowIso = new Date().toISOString();

        for (let i = 0; i < chunks.length; i++) {
            const chunkId = `chunk_${i}`;
            await setDoc(doc(db, SESSION_COLLECTION, chunkId), {
                compressedData: chunks[i].compressedData,
                fileCount: chunks[i].fileCount,
                chunkIndex: i,
                totalChunks: chunks.length,
                updatedAt: nowIso
            });
        }

        const existingSnap = await getDocs(collection(db, SESSION_COLLECTION));
        const expectedIds = new Set(chunks.map((_, i) => `chunk_${i}`));
        const staleDeletes = existingSnap.docs
            .filter((d) => !expectedIds.has(d.id))
            .map((d) => deleteDoc(d.ref));
        await Promise.all(staleDeletes);
    } catch (error) {
        console.error("❌ Failed to backup session to Firestore:", error.message);
    } finally {
        isBackingUp = false;
    }
}

// ==========================================
// מנגנון תזכורות אוטומטיות (08:00 - 09:00 בבוקר)
// ==========================================
function formatDateToShort(dateString) {
    const parts = dateString.split('-');
    return parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : dateString;
}

async function checkAndSendReminders() {
    if (!isSocketReady()) return;

    try {
        const now = new Date();
        const israelTimeStr = now.toLocaleString("en-US", { timeZone: "Asia/Jerusalem" });
        const israelDate = new Date(israelTimeStr);
        const hours = israelDate.getHours();

        if (hours !== 8) return;

        const tomorrow = new Date(israelDate);
        tomorrow.setDate(tomorrow.getDate() + 1);
        const tomorrowStr = tomorrow.toISOString().split('T')[0];

        const appointmentsRef = ref(rtdb, 'yulas_data/appointments');
        const snapshot = await get(appointmentsRef);

        if (!snapshot.exists()) return;
        const appointments = snapshot.val();

        if (!Array.isArray(appointments)) return;

        let updated = false;

        for (let i = 0; i < appointments.length; i++) {
            const appt = appointments[i];

            if (appt && appt.date === tomorrowStr && !appt.reminderSent && appt.time) {
                const appDateTime = new Date(`${appt.date}T${appt.time}:00`);
                const diffHours = (appDateTime - now) / (1000 * 60 * 60);

                if (diffHours >= 24) {
                    let phone = appt.phone.replace(/\D/g, '');
                    if (phone.startsWith('0')) {
                        phone = '972' + phone.substring(1);
                    }
                    const clientJid = phone + '@s.whatsapp.net';

                    const reminderText = `שלום ${appt.clientName || 'לקוחה יקרה'}, מזכירים לך באהבה על התור שלך מחר (${formatDateToShort(app.date)}) בשעה ${app.time} לשירות ${appt.serviceName || 'בסטודיו'}.\n📍 כתובת: רחוב החצב 40, זכרון יעקב (מימין בגינה העליונה).\nמחכים לך! Yulas Studio ✨`;

                    const sentMsg = await sendWithRetry(clientJid, { text: reminderText }, 1);
                    saveMessageToStore(sentMsg, reminderText);
                    logOutgoingMessage(clientJid, reminderText);
                    console.log(`✅ Reminder successfully sent to client: ${appt.clientName} (${phone}) for tomorrow (${tomorrowStr}).`);

                    appointments[i].reminderSent = true;
                    updated = true;
                } else {
                    console.log(`⏳ Skipped reminder for ${appt.clientName}: Appointment is in less than 24 hours (${diffHours.toFixed(1)} hours left).`);
                }
            }
        }

        if (updated) {
            await set(ref(rtdb, 'yulas_data/appointments'), appointments);
        }
    } catch (error) {
        console.error("❌ Error in checkAndSendReminders:", error.message);
    }
}

setInterval(checkAndSendReminders, 10 * 60 * 1000);
// ==========================================

async function connectToWhatsApp() {
    if (isConnecting) {
        console.log('⏳ Already connecting to WhatsApp, skipping duplicate call');
        return;
    }

    isConnecting = true;
    clearReconnectTimer();

    try {
        await cleanupSocket();

        await restoreSessionFromFirestore();

        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
        const { version, isLatest } = await fetchLatestBaileysVersion();
        console.log(`🔄 Using WA Web version v${version.join('.')} (isLatest: ${isLatest})`);

        const newSock = makeWASocket({
            version,
            auth: state,
            printQRInTerminal: false,
            browser: Browsers.ubuntu('Chrome'),
            markOnlineOnConnect: false,
            syncFullHistory: false,
            shouldSyncHistoryMessage: () => false,
            keepAliveIntervalMs: 30000,
            retryRequestDelayMs: 250,
            connectTimeoutMs: 60000,
            msgRetryCounterCache,
            getMessage: async (key) => {
                return sentMessageStore.get(key.id) || undefined;
            }
        });

        sock = newSock;

        newSock.ev.on('creds.update', async () => {
            await saveCreds();
            triggerDebouncedBackup();
        });

        newSock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                latestQR = qr;
                reconnectAttempts = 0;
                console.log('📱 New QR code generated. View it at your server URL /qr');
            }

            if (connection === 'open') {
                isConnecting = false;
                reconnectAttempts = 0;
                clearReconnectTimer();
                console.log('WhatsApp connected successfully! 🚀');
                latestQR = null;
                triggerDebouncedBackup();
            } else if (connection === 'close') {
                isConnecting = false;
                const statusCode = (lastDisconnect?.error)?.output?.statusCode;
                const shouldReconnect = statusCode !== DisconnectReason.loggedOut && statusCode !== 401;
                console.log(`Connection closed (status: ${statusCode}). Reconnecting:`, shouldReconnect);

                if (!shouldReconnect) {
                    console.log('🧹 Logged out or unauthorized. Cleaning up local and Firestore session...');
                    clearLocalAuthDir();
                    try {
                        await clearFirestoreSession();
                    } catch (e) {}
                    scheduleReconnect(3000, connectToWhatsApp);
                } else {
                    reconnectAttempts++;
                    const delay = Math.min(5000 * Math.pow(1.5, reconnectAttempts - 1), 60000);
                    console.log(`⏳ Waiting ${Math.round(delay / 1000)}s before reconnect attempt #${reconnectAttempts}...`);
                    scheduleReconnect(delay, connectToWhatsApp);
                }
            }
        });
    } catch (error) {
        isConnecting = false;
        console.error('❌ Error in connectToWhatsApp:', error);
        scheduleReconnect(15000, connectToWhatsApp);
    } finally {
        if (!sock) {
            isConnecting = false;
        }
    }
}

// ==========================================
// נתיבי API
// ==========================================
app.get('/api/status', (req, res) => {
    res.json({
        status: isSocketReady() ? 'online' : 'offline',
        uptime: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
        logs: sentMessagesLog
    });
});

app.get('/qr', (req, res) => {
    if (!latestQR) {
        return res.send(`
            <html dir="rtl">
                <body style="font-family: Arial; text-align: center; margin-top: 50px;">
                    <h2>הבוט כבר מחובר או שטרם נוצר קוד QR חדש.</h2>
                    <p>נסה לרענן את העמוד בעוד מספר שניות.</p>
                </body>
            </html>
        `);
    }

    const qrImageUrl = `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(latestQR)}`;

    res.send(`
        <html dir="rtl">
            <body style="font-family: Arial; text-align: center; margin-top: 40px; background-color: #f4f4f9;">
                <h2>סרוק את קוד ה-QR כדי לחבר את הבוט לוואטסאפ של הסטודיו</h2>
                <br>
                <div style="background: white; display: inline-block; padding: 20px; border-radius: 10px; box-shadow: 0 4px 10px rgba(0,0,0,0.1);">
                    <img src="${qrImageUrl}" alt="WhatsApp QR Code" style="width: 300px; height: 300px;" />
                </div>
                <p style="margin-top: 20px; color: #666;">העמוד מתרענן אוטומטית כל 10 שניות.</p>
                <script>
                    setTimeout(() => { window.location.reload(); }, 10000);
                </script>
            </body>
        </html>
    `);
});

app.post('/send-appointment', async (req, res) => {
    console.log('📩 /send-appointment hit:', req.body?.phone);

    const ready = await waitForReadySocket(10000);
    if (!ready) {
        return res.status(503).json({ success: false, error: 'הבוט מתחבר מחדש כעת, נסה שוב בעוד כמה שניות' });
    }

    const { phone, name, date, time, serviceName, appointmentId, note } = req.body;

    if (!phone) {
        return res.status(400).json({ success: false, error: 'מספר טלפון חסר' });
    }

    let formattedPhone = phone.replace(/\D/g, '');
    if (formattedPhone.startsWith('0')) {
        formattedPhone = '972' + formattedPhone.substring(1);
    }
    const clientJid = formattedPhone + '@s.whatsapp.net';

    let clientMessage = `שלום ${name || 'לקוחה יקרה'}, התור שלך נקבע בהצלחה! ✨\n` +
                        `📅 תאריך: ${date || 'לא צוין'}\n` +
                        `⏰ שעה: ${time || 'לא צוין'}\n` +
                        `💅 שירות: ${serviceName || 'לא צוין'}\n` +
                        `📍 כתובת הסטודיו: רחוב החצב 40, זכרון יעקב (מימין בגינה העליונה)\n` +
                        `🔑 קוד ביטול: ${appointmentId || 'לא צוין'}\n`;

    if (note) {
        clientMessage += `💬 הערה: ${note}\n`;
    }
    clientMessage += `מחכים לך בסטודיו! Yulas Studio`;

    try {
        const sentClientMsg = await sendWithRetry(clientJid, { text: clientMessage }, 1);
        saveMessageToStore(sentClientMsg, clientMessage);
        logOutgoingMessage(clientJid, clientMessage);

        // מושבת זמנית לבדיקת השתקת התראות באייפון (שליחה עצמית ל-STUDIO_PHONE)
        // const studioMessage = `🚨 *תור חדש נקבע בסטודיו!* 🚨\n\n` +
        //                     `👤 שם: ${name}\n` +
        //                     `📞 טלפון: ${phone}\n` +
        //                     `💅 שירות: ${serviceName}\n` +
        //                     `📅 תאריך ושעה: ${date} בשעה ${time}\n` +
        //                     `🔑 קוד תור: ${appointmentId}` +
        //                     (note ? `\n💬 הערה: ${note}` : '');
        // const sentStudioMsg = await sendWithRetry(STUDIO_PHONE, { text: studioMessage }, 1);
        // saveMessageToStore(sentStudioMsg, studioMessage);
        // logOutgoingMessage(STUDIO_PHONE, studioMessage);

        console.log(`✅ Appointment notification successfully sent to client (${formattedPhone}). Studio self-alert skipped.`);

        res.status(200).json({ success: true, message: 'הודעה נשלחה ללקוחה בהצלחה' });
    } catch (error) {
        console.error('❌ Failed to send appointment WhatsApp message:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/send-inquiry', async (req, res) => {
    console.log('📩 /send-inquiry hit:', req.body?.phone);

    const ready = await waitForReadySocket(10000);
    if (!ready) {
        return res.status(503).json({ success: false, error: 'הבוט מתחבר מחדש כעת, נסה שוב בעוד כמה שניות' });
    }

    const { phone, name, description } = req.body;

    const studioMessage = `✉️ *פנייה חדשה התקבלה מהאתר!* ✉️\n\n` +
                          `👤 שם: ${name || 'לא צוין'}\n` +
                          `📞 טלפון: ${phone || 'לא צוין'}\n` +
                          `💬 תוכן הפנייה:\n${description || ''}`;

    try {
        const sentStudioMsg = await sendWithRetry(STUDIO_PHONE, { text: studioMessage }, 1);
        saveMessageToStore(sentStudioMsg, studioMessage);
        logOutgoingMessage(STUDIO_PHONE, studioMessage);

        console.log(`✅ New website inquiry successfully sent to studio from: ${name} (${phone})`);

        res.status(200).json({ success: true, message: 'פנייה נשלחה לוואטסאפ של הסטודיו' });
    } catch (error) {
        console.error('❌ Failed to send inquiry WhatsApp message:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

process.on('SIGTERM', async () => {
    clearReconnectTimer();
    if (backupTimeout) {
        clearTimeout(backupTimeout);
        backupTimeout = null;
    }
    await cleanupSocket();
    process.exit(0);
});

process.on('unhandledRejection', (reason) => {
    console.error('⚠️ unhandledRejection:', reason);
});

process.on('uncaughtException', (err) => {
    console.error('⚠️ uncaughtException:', err);
});

const PORT = process.env.PORT || 10000;
server.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);
    connectToWhatsApp();
});
