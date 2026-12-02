const express = require('express');
const { withTransaction, reclaimExpiredHolds } = require('../db');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

// GET /api/my-bookings - Return the signed-in user's own holds and bookings (G2, G4)
router.get('/my-bookings', requireAuth, async (req, res) => {
  try {
    const data = await withTransaction(async (client) => {
      // Ensure expired holds are marked EXPIRED and their seats returned before listing
      await reclaimExpiredHolds(client);

      const holdsRes = await client.query(
        `SELECT
           h.id,
           h.event_id,
           e.name AS event_name,
           h.seats,
           h.status,
           h.expires_at,
           h.created_at
         FROM holds h
         JOIN events e ON e.id = h.event_id
         WHERE h.user_id = $1
         ORDER BY h.created_at DESC`,
        [req.user.id]
      );

      const bookingsRes = await client.query(
        `SELECT
           b.id,
           b.hold_id,
           b.event_id,
           e.name AS event_name,
           b.seats,
           b.status,
           b.idempotency_key,
           b.created_at
         FROM bookings b
         JOIN events e ON e.id = b.event_id
         WHERE b.user_id = $1
         ORDER BY b.created_at DESC`,
        [req.user.id]
      );

      return {
        holds: holdsRes.rows,
        bookings: bookingsRes.rows
      };
    });

    return res.json(data);
  } catch (err) {
    console.error('My bookings error:', err);
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

// POST /api/bookings/:bookingId/cancel - Cancel a confirmed booking and return seats (G4, G5)
router.post('/bookings/:bookingId/cancel', requireAuth, async (req, res) => {
  try {
    const { bookingId } = req.params;

    const result = await withTransaction(async (client) => {
      const bookingRes = await client.query(
        `SELECT id, hold_id, event_id, user_id, seats, status, idempotency_key, created_at
         FROM bookings
         WHERE id = $1
         FOR UPDATE`,
        [bookingId]
      );

      if (bookingRes.rows.length === 0) {
        return { errorStatus: 404, errorMessage: 'Booking not found.' };
      }

      const booking = bookingRes.rows[0];

      // G4: Strict server-side ownership check
      if (booking.user_id !== req.user.id) {
        return { errorStatus: 403, errorMessage: 'Forbidden: you do not own this booking.' };
      }

      if (booking.status === 'CANCELLED') {
        return { booking, alreadyCancelled: true };
      }

      const updatedBooking = await client.query(
        `UPDATE bookings
         SET status = 'CANCELLED'
         WHERE id = $1
         RETURNING id, hold_id, event_id, user_id, seats, status, idempotency_key, created_at`,
        [booking.id]
      );

      // G5: Return cancelled booking seats to event inventory atomically
      await client.query(
        `UPDATE events
         SET available_seats = available_seats + $1
         WHERE id = $2`,
        [booking.seats, booking.event_id]
      );

      return { booking: updatedBooking.rows[0], alreadyCancelled: false };
    });

    if (result.errorStatus) {
      return res.status(result.errorStatus).json({ error: result.errorMessage });
    }

    return res.json({
      booking: result.booking,
      already_cancelled: result.alreadyCancelled
    });
  } catch (err) {
    if (err.code === '22P02') {
      return res.status(400).json({ error: 'Invalid booking ID format.' });
    }
    console.error('Cancel booking error:', err);
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

module.exports = router;
