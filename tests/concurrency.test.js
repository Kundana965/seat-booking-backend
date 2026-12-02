const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const BASE_URL = (process.env.BASE_URL || 'http://localhost:3000').replace(/\/$/, '');

async function request(path, { method = 'GET', token, headers = {}, body } = {}) {
  const reqHeaders = { 'Content-Type': 'application/json', ...headers };
  if (token) reqHeaders['Authorization'] = `Bearer ${token}`;

  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: reqHeaders,
    body: body ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function createTestUser(prefix) {
  const suffix = crypto.randomBytes(4).toString('hex');
  const email = `${prefix}_${suffix}@example.com`;
  const res = await request('/api/auth/signup', {
    method: 'POST',
    body: { name: `User ${prefix}`, email, password: 'password123' }
  });
  assert.equal(res.status, 201, `Signup failed: ${JSON.stringify(res.data)}`);
  return res.data;
}

async function runTests() {
  console.log(`Running guarantee verification suite against ${BASE_URL}...\n`);

  const health = await request('/api/health');
  assert.equal(health.status, 200, 'Server health check failed');

  const organizer = await createTestUser('org');
  const userA = await createTestUser('buyerA');
  const userB = await createTestUser('buyerB');

  // ---------------------------------------------------------
  // TEST G1: No Oversell Under Concurrent Burst
  // ---------------------------------------------------------
  const CAPACITY = 10;
  const RUSH_REQUESTS = 30;

  const createEv = await request('/api/events', {
    method: 'POST',
    token: organizer.token,
    body: { name: `Rush Concert ${Date.now()}`, capacity: CAPACITY }
  });
  assert.equal(createEv.status, 201);
  const eventId = createEv.data.event.id;

  // Fire 30 concurrent hold requests for 1 seat each against a 10-seat event
  const burstPromises = Array.from({ length: RUSH_REQUESTS }, (_, idx) => {
    const buyerToken = idx % 2 === 0 ? userA.token : userB.token;
    return request(`/api/events/${eventId}/holds`, {
      method: 'POST',
      token: buyerToken,
      body: { seats: 1 }
    });
  });

  const burstResults = await Promise.all(burstPromises);
  const successes = burstResults.filter((r) => r.status === 201);
  const conflicts = burstResults.filter((r) => r.status === 409);

  assert.equal(successes.length, CAPACITY, `Expected exactly ${CAPACITY} holds, got ${successes.length}`);
  assert.equal(conflicts.length, RUSH_REQUESTS - CAPACITY, 'Remaining requests must fail with 409');

  const evAfterRush = await request(`/api/events/${eventId}`, { token: organizer.token });
  assert.equal(evAfterRush.data.event.available_seats, 0, 'Available seats must be 0');
  assert.equal(evAfterRush.data.event.active_holds, CAPACITY, 'Active holds must equal capacity');
  console.log('PASS [G1]: No oversell under 30 concurrent requests for 10 seats.');

  // ---------------------------------------------------------
  // TEST G4: Owners Only (Server-side enforcement)
  // ---------------------------------------------------------
  const userAHold = successes.find((r) => r.data.hold.user_id === userA.user.id).data.hold;

  const stealConfirm = await request(`/api/holds/${userAHold.id}/confirm`, {
    method: 'POST',
    token: userB.token,
    headers: { 'Idempotency-Key': crypto.randomUUID() }
  });
  assert.equal(stealConfirm.status, 403, 'User B must be forbidden from confirming User A hold');

  const stealCancel = await request(`/api/holds/${userAHold.id}/cancel`, {
    method: 'POST',
    token: userB.token
  });
  assert.equal(stealCancel.status, 403, 'User B must be forbidden from cancelling User A hold');
  console.log('PASS [G4]: Server blocks non-owners (403 Forbidden) on confirm and cancel.');

  // ---------------------------------------------------------
  // TEST G3: Confirm Is Idempotent
  // ---------------------------------------------------------
  const idemKey = crypto.randomUUID();
  const confirmRetries = await Promise.all(
    Array.from({ length: 5 }, () =>
      request(`/api/holds/${userAHold.id}/confirm`, {
        method: 'POST',
        token: userA.token,
        headers: { 'Idempotency-Key': idemKey }
      })
    )
  );

  for (const r of confirmRetries) {
    assert.ok(r.status === 200 || r.status === 201, `Unexpected status ${r.status}`);
  }
  const uniqueBookingIds = new Set(confirmRetries.map((r) => r.data.booking.id));
  assert.equal(uniqueBookingIds.size, 1, 'All idempotent retries must return the exact same booking ID');
  const confirmedBookingId = [...uniqueBookingIds][0];

  // Also test G4 on booking cancellation
  const stealBookingCancel = await request(`/api/bookings/${confirmedBookingId}/cancel`, {
    method: 'POST',
    token: userB.token
  });
  assert.equal(stealBookingCancel.status, 403, 'User B must be forbidden from cancelling User A booking');
  console.log('PASS [G3]: Concurrent & repeated confirm retries with same Idempotency-Key yield 1 booking.');

  // ---------------------------------------------------------
  // TEST G2: Holds Release Themselves After TTL
  // ---------------------------------------------------------
  const ttlEvent = await request('/api/events', {
    method: 'POST',
    token: organizer.token,
    body: { name: `TTL Expiry Test ${Date.now()}`, capacity: 5 }
  });
  const ttlEventId = ttlEvent.data.event.id;

  const shortHold = await request(`/api/events/${ttlEventId}/holds`, {
    method: 'POST',
    token: userA.token,
    body: { seats: 3, ttl_seconds: 2 }
  });
  assert.equal(shortHold.status, 201);
  const shortHoldId = shortHold.data.hold.id;

  // Wait 2.5 seconds for TTL to expire
  await new Promise((resolve) => setTimeout(resolve, 2500));

  const lateConfirm = await request(`/api/holds/${shortHoldId}/confirm`, {
    method: 'POST',
    token: userA.token,
    headers: { 'Idempotency-Key': crypto.randomUUID() }
  });
  assert.equal(lateConfirm.status, 410, 'Expired hold must reject confirmation with 410 Gone');

  const afterExpiry = await request(`/api/events/${ttlEventId}`, { token: organizer.token });
  assert.equal(afterExpiry.data.event.available_seats, 5, 'Expired seats must return to available_seats');
  assert.equal(afterExpiry.data.event.active_holds, 0, 'Active holds must drop to 0');
  console.log('PASS [G2]: Expired holds automatically release seats back to inventory.');

  // ---------------------------------------------------------
  // TEST G5: The Books Reconcile
  // ---------------------------------------------------------
  const evFinal = await request(`/api/events/${eventId}`, { token: organizer.token });
  const e = evFinal.data.event;
  assert.equal(
    e.available_seats,
    e.capacity - e.active_holds - e.confirmed_bookings,
    `Reconciliation failed: ${e.available_seats} != ${e.capacity} - ${e.active_holds} - ${e.confirmed_bookings}`
  );
  console.log('PASS [G5]: available_seats === capacity - active_holds - confirmed_bookings.');
  console.log('\nALL GUARANTEES (G1-G5) PASSED!');
}

runTests().catch((err) => {
  console.error('\nTEST FAILED:', err);
  process.exit(1);
});
