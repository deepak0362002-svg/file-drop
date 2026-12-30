'use strict';

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { memoryStorage, importRelay } = require('./helpers/relay-server');

const ORIGIN = 'https://app.example';
const OFFER = `FD2.${'A'.repeat(48)}`;
const ANSWER = `FD2.${'B'.repeat(48)}`;

let relayModule;

before(async () => {
  relayModule = await importRelay();
});

function makeRelay(options = {}) {
  return new relayModule.RelayCore(memoryStorage(), { allowedOrigins: [ORIGIN], ...options });
}

function call(core, method, path, { body, token, origin = ORIGIN, ip = '203.0.113.10', headers = {} } = {}) {
  const requestHeaders = new Headers({ Origin: origin, ...headers });
  if (token) requestHeaders.set('Authorization', `Bearer ${token}`);
  let payload;
  if (body !== undefined) {
    requestHeaders.set('Content-Type', 'application/json');
    payload = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const request = new Request(`https://relay.example${path}`, { method, headers: requestHeaders, body: payload });
  return core.handle(request, ip);
}

async function createPin(core, ip = '203.0.113.10') {
  const response = await call(core, 'POST', '/api/pins', { body: { offer: OFFER }, ip });
  assert.equal(response.status, 201);
  return response.json();
}

test('PIN is securely formatted as 6 digits, keeps leading zeros, and stays unique among active PINs', async () => {
  const values = [123, 123, 45];
  const core = makeRelay({ randomInt: () => values.shift() });

  const first = await createPin(core);
  assert.equal(first.pin, '000123');
  assert.match(first.pin, /^\d{6}$/);
  assert.equal(first.expiresIn, relayModule.PIN_TTL_MS);
  assert.ok(first.hostToken.length >= 40);

  const second = await createPin(core);
  assert.equal(second.pin, '000045');
  assert.notEqual(second.pin, first.pin);
});

test('full exchange passes offer and answer once, allows one joiner, and deletes codes after collection', async () => {
  const core = makeRelay();
  const created = await createPin(core);
  const pin = created.pin;

  assert.equal((await call(core, 'POST', `/api/pins/${pin}/answer`, { body: { answer: ANSWER } })).status, 409);

  const joined = await call(core, 'GET', `/api/pins/${pin}/offer`);
  assert.equal(joined.status, 200);
  const joinData = await joined.json();
  assert.equal(joinData.offer, OFFER);
  assert.ok(joinData.joinToken);

  const secondJoin = await call(core, 'GET', `/api/pins/${pin}/offer`, { ip: '203.0.113.11' });
  assert.equal(secondJoin.status, 409);
  assert.deepEqual(await secondJoin.json(), { error: 'joined' });

  assert.equal((await call(core, 'POST', `/api/pins/${pin}/answer`, { token: 'wrong-token', body: { answer: ANSWER } })).status, 403);

  const posted = await call(core, 'POST', `/api/pins/${pin}/answer`, { token: joinData.joinToken, body: { answer: ANSWER } });
  assert.equal(posted.status, 200);
  assert.equal((await call(core, 'POST', `/api/pins/${pin}/answer`, { token: joinData.joinToken, body: { answer: ANSWER } })).status, 409);

  assert.equal((await call(core, 'GET', `/api/pins/${pin}/answer`, { token: 'wrong-token' })).status, 403);

  const collected = await call(core, 'GET', `/api/pins/${pin}/answer`, { token: created.hostToken });
  assert.equal(collected.status, 200);
  assert.deepEqual(await collected.json(), { answer: ANSWER });

  assert.equal((await call(core, 'GET', `/api/pins/${pin}/answer`, { token: created.hostToken })).status, 404);
  assert.equal((await call(core, 'GET', `/api/pins/${pin}/offer`)).status, 404);

  const stored = JSON.stringify(core.storage.dump());
  assert.ok(!stored.includes(OFFER));
  assert.ok(!stored.includes(ANSWER));
  assert.ok(!stored.includes(created.hostToken));
  assert.ok(!stored.includes(joinData.joinToken));
});

test('PIN expires after 5 minutes, the alarm deletes the offer, and the PIN reports expired', async () => {
  let now = 2_000_000;
  const core = makeRelay({ now: () => now });
  const created = await createPin(core);
  const pin = created.pin;
  const joined = await call(core, 'GET', `/api/pins/${pin}/offer`);
  assert.equal(joined.status, 200);
  const { joinToken } = await joined.json();

  assert.equal(await core.storage.getAlarm(), now + relayModule.PIN_TTL_MS);

  now += relayModule.PIN_TTL_MS - 1;
  assert.equal((await call(core, 'GET', `/api/pins/${pin}/offer`)).status, 409);

  now += 1;
  await core.alarm();
  const stored = JSON.stringify(core.storage.dump());
  assert.ok(!stored.includes(OFFER));
  assert.ok(!stored.includes(joinToken));

  const expiredOffer = await call(core, 'GET', `/api/pins/${pin}/offer`, { ip: '203.0.113.20' });
  assert.equal(expiredOffer.status, 410);
  assert.deepEqual(await expiredOffer.json(), { error: 'expired' });

  const expiredAnswer = await call(core, 'POST', `/api/pins/${pin}/answer`, { token: joinToken, body: { answer: ANSWER } });
  assert.equal(expiredAnswer.status, 410);

  const expiredCollect = await call(core, 'GET', `/api/pins/${pin}/answer`, { token: created.hostToken });
  assert.equal(expiredCollect.status, 410);

  now += relayModule.TOMBSTONE_MS;
  assert.equal((await call(core, 'GET', `/api/pins/${pin}/offer`, { ip: '203.0.113.21' })).status, 404);
});

test('wrong PIN returns 404 and stops one IP after the per-IP guess limit', async () => {
  const core = makeRelay({ randomInt: () => 1 });
  const created = await createPin(core);
  assert.equal(created.pin, '000001');

  for (let i = 0; i < relayModule.MAX_WRONG_PER_IP; i += 1) {
    const response = await call(core, 'GET', '/api/pins/999999/offer', { ip: '198.51.100.7' });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: 'wrong_pin' });
  }

  const blocked = await call(core, 'GET', `/api/pins/${created.pin}/offer`, { ip: '198.51.100.7' });
  assert.equal(blocked.status, 429);
  assert.deepEqual(await blocked.json(), { error: 'rate_limited' });
  assert.ok(Number(blocked.headers.get('Retry-After')) > 0);

  const otherIp = await call(core, 'GET', `/api/pins/${created.pin}/offer`, { ip: '198.51.100.8' });
  assert.equal(otherIp.status, 200);
});

test('wrong PIN attempts are capped globally across all IPs and reset after the window', async () => {
  let now = 3_000_000;
  const core = makeRelay({ now: () => now, randomInt: () => 7, wrongWindowMs: 60_000 });
  const created = await createPin(core);
  assert.equal(created.pin, '000007');

  for (let i = 0; i < relayModule.MAX_WRONG_GLOBAL; i += 1) {
    const response = await call(core, 'GET', '/api/pins/999999/offer', { ip: `10.0.${Math.floor(i / 250)}.${i % 250}-${i}` });
    assert.equal(response.status, 404, `attempt ${i}`);
  }

  const blocked = await call(core, 'GET', `/api/pins/${created.pin}/offer`, { ip: '192.0.2.200' });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('Retry-After')) > 0);

  now += 60_000;
  const afterReset = await call(core, 'GET', `/api/pins/${created.pin}/offer`, { ip: '192.0.2.201' });
  assert.equal(afterReset.status, 200);
});

test('only the configured app origin is allowed, with CORS preflight for the app', async () => {
  const core = makeRelay();

  assert.equal((await call(core, 'POST', '/api/pins', { body: { offer: OFFER }, origin: '' })).status, 403);
  const wrong = await call(core, 'POST', '/api/pins', { body: { offer: OFFER }, origin: 'https://evil.example' });
  assert.equal(wrong.status, 403);
  assert.equal(wrong.headers.get('Access-Control-Allow-Origin'), null);

  const preflight = await call(core, 'OPTIONS', '/api/pins', {
    headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), ORIGIN);
  assert.match(preflight.headers.get('Access-Control-Allow-Methods'), /POST/);
  assert.match(preflight.headers.get('Access-Control-Allow-Headers'), /Content-Type/i);

  const allowed = await call(core, 'POST', '/api/pins', { body: { offer: OFFER } });
  assert.equal(allowed.status, 201);
  assert.equal(allowed.headers.get('Access-Control-Allow-Origin'), ORIGIN);
});

test('the relay accepts only well-formed FD2 offers and answers', async () => {
  const core = makeRelay();
  assert.equal((await call(core, 'POST', '/api/pins', { body: { offer: 'hello' } })).status, 400);
  assert.equal((await call(core, 'POST', '/api/pins', { body: { offer: 'FD2.' } })).status, 400);
  assert.equal((await call(core, 'POST', '/api/pins', { body: { offer: `FD2.${'A'.repeat(600)}` } })).status, 400);
  assert.equal((await call(core, 'POST', '/api/pins', { body: { offer: OFFER }, headers: { 'Content-Length': '5000' } })).status, 413);

  const created = await createPin(core);
  const joined = await (await call(core, 'GET', `/api/pins/${created.pin}/offer`)).json();
  const badAnswer = await call(core, 'POST', `/api/pins/${created.pin}/answer`, { token: joined.joinToken, body: { answer: 'FD1.old' } });
  assert.equal(badAnswer.status, 400);
  assert.deepEqual(await badAnswer.json(), { error: 'bad_answer' });
});
