require('dotenv').config();
const path = require('path');
const express = require('express');
const cors = require('cors');

const { withTransaction, reclaimExpiredHolds } = require('./db');
const { runMigrations } = require('./db/migrate');
const authRoutes = require('./routes/auth');
const eventRoutes = require('./routes/events');
const holdRoutes = require('./routes/holds');
const bookingRoutes = require('./routes/bookings');

const app = express();
const PORT = process.env.PORT || 3000;

if (!process.env.DATABASE_URL) {
  console.error('FATAL: DATABASE_URL environment variable is missing.');
  process.exit(1);
}
if (!process.env.JWT_SECRET) {
  console.error('FATAL: JWT_SECRET environment variable is missing.');
  process.exit(1);
}

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

// Health check endpoint for hosting providers and uptime checks
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Mount API routes
app.use('/api/auth', authRoutes);
app.use('/api/events', eventRoutes);
app.use('/api', holdRoutes);
app.use('/api', bookingRoutes);

// Fallback to frontend index.html for non-API routes
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'API route not found.' });
  }
  return res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

// Background worker: sweeps expired holds every 5 seconds in addition to lazy expiry-on-read/write (G2)
function startExpiryWorker() {
  const intervalMs = 5000;
  const timer = setInterval(async () => {
    try {
      await withTransaction(async (client) => {
        await reclaimExpiredHolds(client);
      });
    } catch (err) {
      console.error('Background hold expiry sweep error:', err.message);
    }
  }, intervalMs);
  timer.unref();
}

async function start() {
  try {
    await runMigrations();
    startExpiryWorker();
    app.listen(PORT, () => {
      console.log(`Seat booking server listening on port ${PORT}`);
    });
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

start();
