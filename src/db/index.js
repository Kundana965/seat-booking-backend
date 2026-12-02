const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && !process.env.DATABASE_URL.includes('localhost')
    ? { rejectUnauthorized: false }
    : false,
  max: 20
});

// Helper to run multiple queries inside a single ACID transaction
async function withTransaction(callback) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// Reclaims expired ACTIVE holds for a specific event (or all events if eventId is null)
async function reclaimExpiredHolds(client, eventId = null) {
  if (eventId) {
    await client.query(
      `WITH expired AS (
         UPDATE holds
         SET status = 'EXPIRED'
         WHERE event_id = $1
           AND status = 'ACTIVE'
           AND expires_at <= NOW()
         RETURNING seats
       )
       UPDATE events
       SET available_seats = available_seats + COALESCE((SELECT SUM(seats) FROM expired), 0)
       WHERE id = $1`,
      [eventId]
    );
  } else {
    await client.query(
      `WITH expired AS (
         UPDATE holds
         SET status = 'EXPIRED'
         WHERE status = 'ACTIVE'
           AND expires_at <= NOW()
         RETURNING event_id, seats
       ),
       grouped AS (
         SELECT event_id, SUM(seats) AS total_seats
         FROM expired
         GROUP BY event_id
       )
       UPDATE events e
       SET available_seats = e.available_seats + g.total_seats
       FROM grouped g
       WHERE e.id = g.event_id`
    );
  }
}

module.exports = {
  pool,
  withTransaction,
  reclaimExpiredHolds
};
