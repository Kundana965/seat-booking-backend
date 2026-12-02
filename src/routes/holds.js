const express = require('express');
const { pool, withTransaction, reclaimExpiredHolds } = require('../db');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

const HOLD_TTL_SECONDS = parseInt(process.env.HOLD_TTL_SECONDS || '120', 10);

// POST /api/events/:eventId/holds - Place a short-lived hold on 1..N seats (G1, G2, G5)
router.post('/events/:eventId/holds', requireAuth, async (req, res) => {
  try {
    const { eventId } = req.params;
    const requestedSeats = Number(req.body.seats);
    const customTtl = req.body.ttl_seconds ? Number(req.body.ttl_seconds) : null;

    if (!Number.isInteger(requestedSeats) || requestedSeats <= 0) {
      return res.status(400).json({ error: 'Seats must be a positive integer.' });
    }

    // Allow optional short TTL override (1..3600s) for automated expiry tests, defaulting to HOLD_TTL_SECONDS
    const ttlSeconds =
      customTtl && Number.isInteger(customTtl) && customTtl >= 1 && customTtl <= 3600
        ? customTtl
        : HOLD_TTL_SECONDS;

    const result = await withTransaction(async (client) => {
      // 1. Reclaim expired holds on this event before checking availability (G2)
      await reclaimExpiredHolds(client, eventId);

      // 2. Verify event exists
      const eventCheck = await client.query(
        'SELECT id, capacity, available_seats FROM events WHERE id = $1',
        [eventId]
      );
      if (eventCheck.rows.length === 0) {
        return { errorStatus: 404, errorMessage: 'Event not found.' };
      }

      // 3. Atomic conditional decrement - DB row lock prevents overselling under load (G1)
      const updateResult = await client.query(
        `UPDATE events
         SET available_seats = available_seats - $1
         WHERE id = $2
           AND available_seats >= $1
         RETURNING id, name, capacity, available_seats`,
        [requestedSeats, eventId]
      );

      if (updateResult.rows.length === 0) {
        return {
          errorStatus: 409,
          errorMessage: 'Not enough seats available to fulfill this hold.'
        };
      }

      // 4. Insert the ACTIVE hold record with explicit expires_at timestamp
      const holdResult = await client.query(
        `INSERT INTO holds (event_id, user_id, seats, status, expires_at)
         VALUES ($1, $2, $3, 'ACTIVE', NOW() + ($4 || ' seconds')::INTERVAL)
         RETURNING id, event_id, user_id, seats, status, expires_at, created_at`,
        [eventId, req.user.id, requestedSeats, String(ttlSeconds)]
      );

      return {
        hold: holdResult.rows[0],
        event: updateResult.rows[0]
      };
    });

    if (result.errorStatus) {
      return res.status(result.errorStatus).json({ error: result.errorMessage });
    }

    return res.status(201).json({
      hold: result.hold,
      event: result.event,
      ttl_seconds: ttlSeconds
    });
  } catch (err) {
    if (err.code === '22P02') {
      return res.status(400).json({ error: 'Invalid event ID format.' });
    }
    console.error('Create hold error:', err);
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

// POST /api/holds/:holdId/confirm - Idempotently confirm an active hold into a booking (G2, G3, G4, G5)
router.post('/holds/:holdId/confirm', requireAuth, async (req, res) => {
  try {
    const { holdId } = req.params;
    const rawKey = req.headers['idempotency-key'] || req.body?.idempotency_key;

    if (!rawKey || typeof rawKey !== 'string' || !rawKey.trim()) {
      return res.status(400).json({
        error: 'Idempotency-Key header (or idempotency_key in body) is required.'
      });
    }
    const idempotencyKey = rawKey.trim();

    // Fast path: check if this user already completed a booking with this idempotency key (G3)
    const existingByKey = await pool.query(
      `SELECT id, hold_id, event_id, user_id, seats, status, idempotency_key, created_at
       FROM bookings
       WHERE user_id = $1 AND idempotency_key = $2`,
      [req.user.id, idempotencyKey]
    );
    if (existingByKey.rows.length > 0) {
      return res.status(200).json({
        booking: existingByKey.rows[0],
        idempotent_replay: true
      });
    }

    const result = await withTransaction(async (client) => {
      // Lock the hold row to serialize concurrent confirm/cancel/expire operations on this hold
      const holdRes = await client.query(
        `SELECT id, event_id, user_id, seats, status, expires_at, created_at
         FROM holds
         WHERE id = $1
         FOR UPDATE`,
        [holdId]
      );

      if (holdRes.rows.length === 0) {
        return { errorStatus: 404, errorMessage: 'Hold not found.' };
      }

      const hold = holdRes.rows[0];

      // G4: Strict server-side ownership enforcement
      if (hold.user_id !== req.user.id) {
        return { errorStatus: 403, errorMessage: 'Forbidden: you do not own this hold.' };
      }

      // Check again inside the transaction in case a concurrent retry just committed with the same key
      const txExistingKey = await client.query(
        `SELECT id, hold_id, event_id, user_id, seats, status, idempotency_key, created_at
         FROM bookings
         WHERE user_id = $1 AND idempotency_key = $2`,
        [req.user.id, idempotencyKey]
      );
      if (txExistingKey.rows.length > 0) {
        return { booking: txExistingKey.rows[0], idempotentReplay: true };
      }

      // If hold was already confirmed earlier, check whether it was with this idempotency key
      if (hold.status === 'CONFIRMED') {
        const bookingByHold = await client.query(
          `SELECT id, hold_id, event_id, user_id, seats, status, idempotency_key, created_at
           FROM bookings
           WHERE hold_id = $1`,
          [hold.id]
        );
        if (
          bookingByHold.rows.length > 0 &&
          bookingByHold.rows[0].idempotency_key === idempotencyKey
        ) {
          return { booking: bookingByHold.rows[0], idempotentReplay: true };
        }
        return {
          errorStatus: 409,
          errorMessage: 'Hold has already been confirmed with a different idempotency key.'
        };
      }

      if (hold.status === 'CANCELLED') {
        return { errorStatus: 409, errorMessage: 'Cannot confirm a cancelled hold.' };
      }

      // G2: If hold TTL has passed, mark it EXPIRED and return seats to inventory inside this transaction
      const isExpired =
        hold.status === 'EXPIRED' || new Date(hold.expires_at).getTime() <= Date.now();

      if (isExpired) {
        if (hold.status === 'ACTIVE') {
          await client.query(`UPDATE holds SET status = 'EXPIRED' WHERE id = $1`, [hold.id]);
          await client.query(
            `UPDATE events SET available_seats = available_seats + $1 WHERE id = $2`,
            [hold.seats, hold.event_id]
          );
        }
        return { errorStatus: 410, errorMessage: 'Hold has expired and seats were released.' };
      }

      // Transition hold to CONFIRMED and create booking (available_seats stays deducted)
      await client.query(`UPDATE holds SET status = 'CONFIRMED' WHERE id = $1`, [hold.id]);

      const bookingRes = await client.query(
        `INSERT INTO bookings (hold_id, event_id, user_id, seats, status, idempotency_key)
         VALUES ($1, $2, $3, $4, 'CONFIRMED', $5)
         RETURNING id, hold_id, event_id, user_id, seats, status, idempotency_key, created_at`,
        [hold.id, hold.event_id, req.user.id, hold.seats, idempotencyKey]
      );

      return { booking: bookingRes.rows[0], idempotentReplay: false };
    });

    if (result.errorStatus) {
      return res.status(result.errorStatus).json({ error: result.errorMessage });
    }

    return res.status(result.idempotentReplay ? 200 : 201).json({
      booking: result.booking,
      idempotent_replay: result.idempotentReplay
    });
  } catch (err) {
    if (err.code === '22P02') {
      return res.status(400).json({ error: 'Invalid hold ID format.' });
    }
    console.error('Confirm hold error:', err);
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

// POST /api/holds/:holdId/cancel - Cancel an active hold and return seats to inventory (G4, G5)
router.post('/holds/:holdId/cancel', requireAuth, async (req, res) => {
  try {
    const { holdId } = req.params;

    const result = await withTransaction(async (client) => {
      const holdRes = await client.query(
        `SELECT id, event_id, user_id, seats, status, expires_at
         FROM holds
         WHERE id = $1
         FOR UPDATE`,
        [holdId]
      );

      if (holdRes.rows.length === 0) {
        return { errorStatus: 404, errorMessage: 'Hold not found.' };
      }

      const hold = holdRes.rows[0];

      // G4: Strict server-side ownership enforcement
      if (hold.user_id !== req.user.id) {
        return { errorStatus: 403, errorMessage: 'Forbidden: you do not own this hold.' };
      }

      if (hold.status === 'CANCELLED') {
        return { hold, alreadyCancelled: true };
      }

      if (hold.status === 'CONFIRMED') {
        return {
          errorStatus: 409,
          errorMessage: 'Hold is already confirmed into a booking. Cancel the booking instead.'
        };
      }

      if (hold.status === 'EXPIRED' || new Date(hold.expires_at).getTime() <= Date.now()) {
        if (hold.status === 'ACTIVE') {
          await client.query(`UPDATE holds SET status = 'EXPIRED' WHERE id = $1`, [hold.id]);
          await client.query(
            `UPDATE events SET available_seats = available_seats + $1 WHERE id = $2`,
            [hold.seats, hold.event_id]
          );
        }
        return { errorStatus: 409, errorMessage: 'Hold has already expired.' };
      }

      const updatedHold = await client.query(
        `UPDATE holds
         SET status = 'CANCELLED'
         WHERE id = $1
         RETURNING id, event_id, user_id, seats, status, expires_at, created_at`,
        [hold.id]
      );

      // G5: Atomically return seats to event inventory
      await client.query(
        `UPDATE events
         SET available_seats = available_seats + $1
         WHERE id = $2`,
        [hold.seats, hold.event_id]
      );

      return { hold: updatedHold.rows[0], alreadyCancelled: false };
    });

    if (result.errorStatus) {
      return res.status(result.errorStatus).json({ error: result.errorMessage });
    }

    return res.json({
      hold: result.hold,
      already_cancelled: result.alreadyCancelled
    });
  } catch (err) {
    if (err.code === '22P02') {
      return res.status(400).json({ error: 'Invalid hold ID format.' });
    }
    console.error('Cancel hold error:', err);
    return res.status(500).json({ error: 'Internal server error.' });
  }
});

module.exports = router;
