# Development & AI Debugging Log (`PROMPTS.md`)

Notes on where the initial AI-generated code broke down while building and deploying **SeatLock** (`https://seat-booking-backend-p0bk.onrender.com`), and the fixes I made to get all five guarantees working reliably.

---

## 1. Overselling Under Concurrent Requests (G1)
- **Where the AI went wrong:** The first version of the hold route read `available_seats` with a `SELECT`, checked if enough seats were free in JavaScript, and then ran an `UPDATE`. When I fired 30 concurrent hold requests at a 10-seat event in `tests/concurrency.test.js`, several requests read the same seat count before any transaction committed and oversold the event.
- **How I fixed it:**
  - Replaced the separate read and write with a single atomic conditional update inside a transaction (`src/routes/holds.js`):
    ```sql
    UPDATE events
    SET available_seats = available_seats - $1
    WHERE id = $2 AND available_seats >= $1
    RETURNING *;
    ```
  - This forces PostgreSQL to take a row-level lock on the event row so concurrent requests queue cleanly instead of racing.
  - Added a `CHECK (available_seats >= 0 AND available_seats <= capacity)` constraint in `src/db/schema.sql` as a final safeguard at the database level.

---

## 2. Expired Holds Still Blocking Seats Between Sweeper Runs (G2)
- **Where the AI went wrong:** At first, hold expiration depended only on a `setInterval` background worker. If a hold expired right between timer ticks, the next user trying to book those seats got a `409 Conflict` even though the 120-second window had already passed.
- **How I fixed it:**
  - Added lazy cleanup (`reclaimExpiredHolds()`) directly inside every read and write transaction (`GET /api/events`, `GET /api/my-bookings`, `POST /holds`, `POST /confirm`, and `POST /cancel`). Any `ACTIVE` hold past `expires_at` is flipped to `EXPIRED` and its seats are returned before inventory is checked.
  - Kept the 5-second background worker in `src/server.js` so idle holds still clear out when nobody is actively hitting the API.

---

## 3. Double Bookings When Confirm Requests Retried Simultaneously (G3)
- **Where the AI went wrong:** The initial confirm endpoint ran a `SELECT` on `bookings` to check the `Idempotency-Key` before inserting. When two identical retry requests hit the server at the exact same millisecond, both saw no existing booking and tried to confirm the same hold twice.
- **How I fixed it:**
  - Locked the hold row immediately at the start of the confirmation transaction with `SELECT * FROM holds WHERE id = $1 FOR UPDATE` (`src/routes/bookings.js`) so duplicate requests serialize.
  - Added a `UNIQUE (user_id, idempotency_key)` constraint on `bookings` so retries always return `200 OK` with the original booking instead of creating duplicates.

---

## 4. Trusting `userId` From the Request Body (G4)
- **Where the AI went wrong:** The starter routes accepted `userId` in `req.body` and fetched holds or bookings only by `id`, meaning any logged-in user could confirm or cancel someone else's hold if they passed the hold ID.
- **How I fixed it:**
  - Removed `userId` from request payloads completely and pulled `req.user.id` strictly from the verified JWT in `src/middleware/auth.js`.
  - Added explicit server-side checks (`hold.user_id !== req.user.id` and `booking.user_id !== req.user.id`) that reject unauthorized attempts with `403 Forbidden`.

---

## 5. Seat Counts Drifting After Cancellations (G5)
- **Where the AI went wrong:** An early version of the cancel booking route marked the booking as `CANCELLED` without adding the seats back to `events.available_seats` inside the same transaction, breaking `available_seats = capacity - active_holds - confirmed_bookings`.
- **How I fixed it:**
  - Wrapped every state change (`ACTIVE -> CONFIRMED`, `ACTIVE -> CANCELLED`, `ACTIVE -> EXPIRED`, `CONFIRMED -> CANCELLED`) in explicit `BEGIN ... COMMIT` blocks with `ROLLBACK` on failure so `available_seats` and booking/hold statuses always stay in sync.

---

## 6. Render Build Failure (`ENOENT: package.json`) During Deployment
- **What happened:** When I first connected `Kundana965/seat-booking-backend` to Render, the deploy failed immediately (`Exited with status 254` / `ENOENT: no such file or directory, open '/opt/render/project/src/package.json'`) because `package.json` wasn't placed at the repository root, and Render's setup screen defaulted to the `$7/month` paid tier instead of Free.
- **How I fixed it:**
  - Added `package.json` directly at the root of `Kundana965/seat-booking-backend` with `npm start` (`node src/server.js`) and `npm test` (`node tests/concurrency.test.js`).
  - Switched the Render instance to the `$0/month` Free tier in the **Singapore** region to match my Neon PostgreSQL database (`ap-southeast-1`), verified `https://seat-booking-backend-p0bk.onrender.com` live, and updated `README.md` with the live URL.
