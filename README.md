# SeatLock — Limited-Capacity Event Booking Engine

A concurrency-safe event reservation backend and web interface built with Node.js, Express, and PostgreSQL. Designed to guarantee zero overselling under heavy concurrent load, automatic hold expiration, idempotent booking confirmations, strict server-side ownership enforcement, and exact seat reconciliation.

## Live Deployment & Repository
- **Live App URL:** `<PASTE_YOUR_RENDER_OR_RAILWAY_PUBLIC_URL_HERE>`
- **GitHub Repository:** `https://github.com/Kundana965/seat-booking-backend`

## Architecture & Core Guarantees (G1–G5)

1. **G1 — No Oversell (Database Row-Level Locking):**
   - Placing a hold executes an atomic conditional update inside an ACID transaction:
     `UPDATE events SET available_seats = available_seats - $1 WHERE id = $2 AND available_seats >= $1`
   - PostgreSQL acquires an exclusive row lock on the target event row, serializing simultaneous bursts so `available_seats` never drops below `0` (enforced further by a `CHECK (available_seats >= 0 AND available_seats <= capacity)` constraint).
2. **G2 — Self-Releasing Holds (Hybrid Lazy + Background Sweeper):**
   - Every read (`GET /api/events`, `GET /api/my-bookings`) and write (`POST /holds`, `POST /confirm`, `POST /cancel`) atomically reclaims expired `ACTIVE` holds (`expires_at <= NOW()`) before evaluating seat counts.
   - A background worker runs every 5 seconds to reclaim idle expired holds even without user traffic.
3. **G3 — Idempotent Confirmations:**
   - `POST /api/holds/:holdId/confirm` requires an `Idempotency-Key`.
   - Enforced at both the transaction layer (`SELECT ... FOR UPDATE` on the hold row) and schema layer (`UNIQUE (user_id, idempotency_key)` on `bookings`), ensuring concurrent or repeated retries with the same key return the exact same booking (`200 OK`) without double-booking.
4. **G4 — Strict Owner-Only Access:**
   - User identity is extracted strictly from the verified JWT (`Authorization: Bearer <token>`). Every confirm and cancel operation checks `hold.user_id === req.user.id` or `booking.user_id === req.user.id` server-side and returns `403 Forbidden` on mismatch.
5. **G5 — Exact Book Reconciliation:**
   - Every state transition (`ACTIVE -> CONFIRMED`, `ACTIVE -> CANCELLED`, `ACTIVE -> EXPIRED`, `CONFIRMED -> CANCELLED`) updates `holds`/`bookings` and `events.available_seats` inside a single transaction, maintaining `available_seats = capacity - active_holds - confirmed_bookings` at all times.

## Running Locally

1. **Clone and install dependencies:**
   ```bash
   git clone [https://github.com/Kundana965/seat-booking-backend.git](https://github.com/Kundana965/seat-booking-backend.git)
   cd seat-booking-backend
   npm install
