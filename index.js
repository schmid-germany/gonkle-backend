require('dotenv').config();
const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const cookieParser = require('cookie-parser');
const session = require('express-session');
const { v4: uuidv4 } = require('uuid');

const app = express();

const PORT = process.env.PORT || 5000;
const {
  DB_HOST,
  DB_USER,
  DB_PASS,
  DB_NAME,
  SESSION_SECRET,
  FRONTEND_URL,
} = process.env;

if (!DB_HOST || !DB_USER || !DB_PASS || !DB_NAME || !SESSION_SECRET || !FRONTEND_URL) {
  console.error('Bitte .env Datei mit DB_HOST, DB_USER, DB_PASS, DB_NAME, SESSION_SECRET und FRONTEND_URL ausfüllen!');
  process.exit(1);
}

app.use(cors({
  origin: FRONTEND_URL,
  credentials: true,
}));

app.use(express.json());
app.use(cookieParser());

app.use(session({
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    maxAge: 24 * 3600 * 1000, // 24h
    httpOnly: true,
    secure: false, // auf true setzen wenn HTTPS
    sameSite: 'lax',
  },
}));

app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, 'uploads/'),
  filename: (req, file, cb) =>
    cb(null, file.fieldname + '-' + Date.now() + path.extname(file.originalname)),
});
const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    const allowed = /jpeg|jpg|png|gif/;
    const valid = allowed.test(path.extname(file.originalname).toLowerCase()) && allowed.test(file.mimetype);
    cb(valid ? null : new Error('Nur Bilder erlaubt'), valid);
  },
  limits: { fileSize: 5 * 1024 * 1024 },
});

let pool;

async function initDb() {
  pool = await mysql.createPool({
    host: DB_HOST,
    user: DB_USER,
    password: DB_PASS,
    database: DB_NAME,
    waitForConnections: true,
    connectionLimit: 15,
    queueLimit: 0,
  });

  await pool.query(`
  CREATE TABLE IF NOT EXISTS users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    token VARCHAR(64) UNIQUE NOT NULL,
    nickname VARCHAR(255) UNIQUE NOT NULL,
    photo VARCHAR(255) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`);

  await pool.query(`
  CREATE TABLE IF NOT EXISTS events (
    id INT AUTO_INCREMENT PRIMARY KEY,
    creator_id INT NOT NULL,
    name VARCHAR(255) NOT NULL,
    description TEXT DEFAULT '',
    weekday INT NOT NULL,
    time TIME NOT NULL,
    sport VARCHAR(100) NOT NULL,
    lat DOUBLE NOT NULL,
    lng DOUBLE NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (creator_id) REFERENCES users(id) ON DELETE CASCADE
  )`);

  await pool.query(`
  CREATE TABLE IF NOT EXISTS participants (
    id INT AUTO_INCREMENT PRIMARY KEY,
    event_id INT NOT NULL,
    user_id INT NOT NULL,
    lat DOUBLE DEFAULT 0,
    lng DOUBLE DEFAULT 0,
    joined_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`);

  await pool.query(`
  CREATE TABLE IF NOT EXISTS requests (
    id INT AUTO_INCREMENT PRIMARY KEY,
    event_id INT NOT NULL,
    user_id INT NOT NULL,
    status ENUM('pending','accepted','rejected') DEFAULT 'pending',
    requested_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )`);
}

function requireLogin(req, res, next) {
  if (req.session.userId) next();
  else res.status(401).json({ error: 'Nicht eingeloggt' });
}

// Beim ersten Login Token generieren und speichern für Wiedererkennung
app.post('/api/login', upload.single('photo'), async (req, res) => {
  try {
    const { nickname } = req.body;
    if (!nickname || !req.file) return res.status(400).json({ error: 'Nickname und Foto erforderlich' });

    // Prüfen ob Nutzer mit Nickname besteht
    const [existingUser] = await pool.query('SELECT id, token FROM users WHERE nickname = ?', [nickname]);
    if (existingUser.length > 0) {
      req.session.userId = existingUser[0].id;
      req.session.token = existingUser[0].token;
      const [userData] = await pool.query('SELECT id, nickname, photo FROM users WHERE id = ?', [existingUser[0].id]);
      return res.json({ user: userData[0] });
    }

    // Neuen Nutzer anlegen
    const photoPath = '/uploads/' + req.file.filename;
    const token = uuidv4();
    const [newUser] = await pool.query('INSERT INTO users (token, nickname, photo) VALUES (?, ?, ?)', [token, nickname, photoPath]);
    req.session.userId = newUser.insertId;
    req.session.token = token;
    res.json({ user: { id: newUser.insertId, nickname, photo: photoPath } });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Serverfehler bei Login' });
  }
});

// Session Check mit Token und Nutzerinfos
app.get('/api/session', async (req, res) => {
  if (!req.session.userId || !req.session.token) return res.status(401).json({ error: 'Keine Session' });
  try {
    const [user] = await pool.query('SELECT id, nickname, photo FROM users WHERE id = ? AND token = ?', [
      req.session.userId,
      req.session.token,
    ]);
    if (user.length === 0) return res.status(401).json({ error: 'User nicht gefunden' });
    const sport = req.session.sport || null;
    res.json({ user: user[0], sport });
  } catch (e) {
    res.status(500).json({ error: 'Serverfehler' });
  }
});

// Sportart speichern in Session
app.post('/api/sport', requireLogin, (req, res) => {
  const { sport } = req.body;
  if (!sport) return res.status(400).json({ error: 'Sport muss gesetzt sein' });
  req.session.sport = sport;
  res.json({ message: 'Sport gespeichert' });
});

// Events nach Sportart und Radius um Standort (10 km) abfragen
app.get('/api/events', requireLogin, async (req, res) => {
  try {
    const sport = req.session.sport || '';
    let lat = parseFloat(req.query.lat);
    let lng = parseFloat(req.query.lng);

    // Radius in km
    const RADIUS_KM = 10;

    // Wenn Standort nicht übergeben, alle Events liefern
    if (isNaN(lat) || isNaN(lng)) {
      const [events] = await pool.query('SELECT * FROM events WHERE sport = ?', [sport]);
      return res.json({ events });
    }

    // Haversine Formel nutzt lat/lng um Entfernung zu berechnen
    const [events] = await pool.query(
      `SELECT *, (
        6371 * acos(
          cos(radians(?)) * cos(radians(lat)) * cos(radians(lng) - radians(?)) +
          sin(radians(?)) * sin(radians(lat))
        )
      ) AS distance FROM events WHERE sport = ? HAVING distance <= ? ORDER BY distance ASC`,
      [lat, lng, lat, sport, RADIUS_KM]
    );

    res.json({ events });
  } catch (e) {
    res.status(500).json({ error: 'Fehler beim Laden der Events' });
  }
});

// Event erstellen (max 24h Voraus)
// Validierung und Speicherung mit geographischen Koordinaten
app.post('/api/events', requireLogin, async (req, res) => {
  try {
    const { name, weekday, time, sport, description, lat, lng } = req.body;
    if (!name || weekday == null || !time || !sport || lat == null || lng == null)
      return res.status(400).json({ error: 'Fehlende Pflichtfelder' });

    // 24h Vorlauf Validierung
    const now = new Date();
    const eventDate = new Date();
    const [hr, min] = time.split(':').map(Number);
    eventDate.setHours(hr, min, 0, 0);
    eventDate.setDate(now.getDate() + ((7 + weekday - now.getDay()) % 7)); // nächster Wochentag
    const diffMs = eventDate.getTime() - now.getTime();
    if (diffMs < 0) return res.status(400).json({ error: 'Event darf nicht in der Vergangenheit liegen' });
    if (diffMs > 24 * 3600 * 1000) return res.status(400).json({ error: 'Event max. 24h Voraus' });

    await pool.query(
      `INSERT INTO events (creator_id, name, description, weekday, time, sport, lat, lng) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [req.session.userId, name, description || '', weekday, time, sport, lat, lng]
    );

    res.json({ message: 'Event erstellt' });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Event Erstellung fehlgeschlagen' });
  }
});

// Teilnahme Anfrage senden
app.post('/api/events/:eventId/requests', requireLogin, async (req, res) => {
  try {
    const { eventId } = req.params;
    const [existing] = await pool.query('SELECT * FROM requests WHERE event_id = ? AND user_id = ?', [
      eventId,
      req.session.userId,
    ]);
    if (existing.length > 0) return res.status(400).json({ error: 'Anfrage bereits gestellt' });

    await pool.query('INSERT INTO requests (event_id, user_id) VALUES (?, ?)', [eventId, req.session.userId]);
    res.json({ message: 'Anfrage gesendet' });
  } catch (e) {
    res.status(500).json({ error: 'Anfrage fehlgeschlagen' });
  }
});

// Anfrage beantworten (akzeptieren/ablehnen)
app.post('/api/events/requests/:requestId/respond', requireLogin, async (req, res) => {
  try {
    const { requestId } = req.params;
    const { accept } = req.body;

    const [rows] = await pool.query(
      'SELECT r.*, e.creator_id FROM requests r JOIN events e ON r.event_id = e.id WHERE r.id = ?',
      [requestId]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Anfrage nicht gefunden' });

    const request = rows[0];
    if (request.creator_id !== req.session.userId) return res.status(403).json({ error: 'Keine Rechte' });

    const status = accept ? 'accepted' : 'rejected';
    await pool.query('UPDATE requests SET status = ? WHERE id = ?', [status, requestId]);

    if (accept) {
      // Geodaten des Nutzers senden derzeit fix Beispielkoordinaten, können dynamisch angepasst werden
      await pool.query('INSERT INTO participants (event_id, user_id, lat, lng) VALUES (?, ?, ?, ?)', [
        request.event_id,
        request.user_id,
        51.505,
        -0.09,
      ]);
    }

    res.json({ message: 'Antwort gespeichert' });
  } catch (e) {
    res.status(500).json({ error: 'Antwort fehlgeschlagen' });
  }
});

// Automatische Event-Löschung 2 Stunden nach Event-Ende via MySQL Event Scheduler
async function setupEventScheduler() {
  try {
    const [res] = await pool.query("SHOW VARIABLES LIKE 'event_scheduler'");
    if (res.length === 0 || res[0].Value !== 'ON') {
      console.log('Event Scheduler nicht aktiviert: SET GLOBAL event_scheduler = ON;');
      return;
    }
    await pool.query('DROP EVENT IF EXISTS delete_old_events');
    await pool.query(`
    CREATE EVENT delete_old_events
    ON SCHEDULE EVERY 10 MINUTE
    DO
      DELETE FROM events WHERE 
      TIMESTAMP(DATE_ADD(STR_TO_DATE(CONCAT(weekday, ' ', time), '%w %H:%i'), INTERVAL -WEEKDAY(CURDATE()) DAY))
      + INTERVAL 2 HOUR < NOW()
    `);
    console.log('MySQL Event Scheduler aktiviert');
  } catch (e) {
    console.error('Fehler beim Event Scheduler:', e);
  }
}

initDb()
  .then(() => {
    setupEventScheduler();
    app.listen(PORT, () => {
      console.log('Backend läuft auf Port ' + PORT);
    });
  })
  .catch((err) => {
    console.error('DB Fehler beim Start:', err);
  });
