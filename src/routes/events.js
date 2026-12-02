const express = require('express');
const { withTransaction, reclaimExpiredHolds } = require('../db');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

// POST /api/events - Create a new limited-capacity event
router.post('/', requireAuth, async (req, res) => {
  try {
    const { name, capacity } = req.body;

    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Event name is required.' });
    }

    const parsedCapacity = Number(capacity);
    if (!Number.isInteger(parsedCapacity) || parsedCapacity <= 0 || parsedCapacity > 100000) {
      return res.status(400).json({ error: 'Capacity must be a positive integer.' });
    }

    const event = await withTransaction(async (client) => {
      const result = await client.query(
        `INSERT INTO events (organizer_id, name, capacity, available_seats)
         VALUES ($1, $2, $3, $3)
         RETURNING id, organizer_id, name, capacity, available_seats, created_at`,
        [req.user.id, name.trim(), parsedCapacity]
      );
      return result.rows[0];
    });

    return res.status(201).json({
      event: {
        ...event,
        active_holds: 0,
        confirmed_bookings: 0
      }
    });
  } catch (err) {
    console.error('Create event error:', err);
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

// GET /api/events - List all events with live seat reconciliation
router.get('/', requireAuth, async (req, res) => {
  try {
    const events = await withTransaction(async (client) => {
      // Lazy-reclaim expired holds across all events before reading availability (G2)
      await reclaimExpiredHolds(client);

      const result = await client.query(
        `SELECT
           e.id,
           e.organizer_id,
           u.name AS organizer_name,
           e.name,
           e.capacity,
           e.available_seats,
           COALESCE((
             SELECT SUM(h.seats)::INT
             FROM holds h
             WHERE h.event_id = e.id AND h.status = 'ACTIVE' AND h.expires_at > NOW()
           ), 0) AS active_holds,
           COALESCE((
             SELECT SUM(b.seats)::INT
             FROM bookings b
             WHERE b.event_id = e.id AND b.status = 'CONFIRMED'
           ), 0) AS confirmed_bookings,
           e.created_at
         FROM events e
         JOIN users u ON u.id = e.organizer_id
         ORDER BY e.created_at DESC`
      );
      return result.rows;
    });

    return res.json({ events });
  } catch (err) {
    console.error('List events error:', err);
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

// GET /api/events/:id - Get single event details with live availability & reconciliation
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const eventId = req.params.id;

    const event = await withTransaction(async (client) => {
      await reclaimExpiredHolds(client, eventId);

      const result = await client.query(
        `SELECT
           e.id,
           e.organizer_id,
           u.name AS organizer_name,
           e.name,
           e.capacity,
           e.available_seats,
           COALESCE((
             SELECT SUM(h.seats)::INT
             FROM holds h
             WHERE h.event_id = e.id AND h.status = 'ACTIVE' AND h.expires_at > NOW()
           ), 0) AS active_holds,
           COALESCE((
             SELECT SUM(b.seats)::INT
             FROM bookings b
             WHERE b.event_id = e.id AND b.status = 'CONFIRMED'
           ), 0) AS confirmed_bookings,
           e.created_at
         FROM events e
         JOIN users u ON u.id = e.organizer_id
         WHERE e.id = $1`,
        [eventId]
      );
      return result.rows[0];
    });

    if (!event) {
      return res.status(404).json({ error: 'Event not found.' });
    }

    return res.json({ event });
  } catch (err) {
    if (err.code === '22P02') {
      return res.status(400).json({ error: 'Invalid event ID format.' });
    }
    console.error('Get event error:', err);
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

module.exports = router;
