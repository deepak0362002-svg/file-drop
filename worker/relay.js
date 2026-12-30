/* File Drop pairing relay core. Runs inside one Durable Object; it only stores FD2 offers and answers briefly. */

export const PIN_TTL_MS = 5 * 60 * 1000;
export const WRONG_WINDOW_MS = 10 * 60 * 1000;
export const MAX_WRONG_PER_IP = 5;
export const MAX_WRONG_GLOBAL = 100;
export const TOMBSTONE_MS = 5 * 60 * 1000;

const STATE_KEY = 'state';
const MAX_BODY_BYTES = 4096;
const CODE_PATTERN = /^FD2\.[A-Za-z0-9_-]{1,512}$/;
const PIN_PATTERN = /^\d{6}$/;

function freshState() {
  return {
    pins: {},
    expired: {},
    limits: { byIp: {}, global: { count: 0, resetAt: 0 } },
  };
}

function jsonResponse(origin, body, status = 200, extraHeaders = {}) {
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Vary': 'Origin',
    ...extraHeaders,
  };
  if (origin) headers['Access-Control-Allow-Origin'] = origin;
  return new Response(body === null ? null : JSON.stringify(body), { status, headers });
}

function noContent(origin) {
  return new Response(null, {
    status: 204,
    headers: {
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': origin,
      'Vary': 'Origin',
    },
  });
}

function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function secureRandomToken() {
  return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

function secureRandomInt(max) {
  const limit = Math.floor(0x100000000 / max) * max;
  const value = new Uint32Array(1);
  do {
    crypto.getRandomValues(value);
  } while (value[0] >= limit);
  return value[0] % max;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function parseAllowedOrigins(value) {
  return String(value || '')
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

export class RelayCore {
  constructor(storage, options = {}) {
    this.storage = storage;
    this.now = options.now || (() => Date.now());
    this.randomInt = options.randomInt || secureRandomInt;
    this.randomToken = options.randomToken || secureRandomToken;
    this.allowedOrigins = (options.allowedOrigins || []).map((origin) => String(origin).trim().replace(/\/+$/, '')).filter(Boolean);
    this.wrongWindowMs = options.wrongWindowMs || WRONG_WINDOW_MS;
    this.maxWrongPerIp = options.maxWrongPerIp || MAX_WRONG_PER_IP;
    this.maxWrongGlobal = options.maxWrongGlobal || MAX_WRONG_GLOBAL;
    this.tombstoneMs = options.tombstoneMs || TOMBSTONE_MS;
    this.state = null;
    this.queue = Promise.resolve();
  }

  handle(request, ip) {
    const run = this.queue.then(() => this._handle(request, ip || 'unknown'));
    this.queue = run.catch(() => {});
    return run;
  }

  alarm() {
    const run = this.queue.then(async () => {
      await this.load();
      const now = this.now();
      if (this.cleanup(now)) await this.save();
      await this.scheduleAlarm(now);
    });
    this.queue = run.catch(() => {});
    return run;
  }

  async load() {
    if (this.state) return;
    const stored = await this.storage.get(STATE_KEY);
    const state = freshState();
    if (stored && typeof stored === 'object') {
      if (stored.pins && typeof stored.pins === 'object') state.pins = stored.pins;
      if (stored.expired && typeof stored.expired === 'object') state.expired = stored.expired;
      if (stored.limits && stored.limits.byIp && typeof stored.limits.byIp === 'object') state.limits.byIp = stored.limits.byIp;
      if (stored.limits && stored.limits.global && typeof stored.limits.global === 'object') state.limits.global = stored.limits.global;
    }
    this.state = state;
  }

  save() {
    return this.storage.put(STATE_KEY, this.state);
  }

  cleanup(now) {
    const { pins, expired, limits } = this.state;
    let changed = false;
    for (const pin of Object.keys(pins)) {
      if (now >= pins[pin].expiresAt) {
        delete pins[pin];
        expired[pin] = now + this.tombstoneMs;
        changed = true;
      }
    }
    for (const pin of Object.keys(expired)) {
      if (now >= expired[pin]) {
        delete expired[pin];
        changed = true;
      }
    }
    for (const key of Object.keys(limits.byIp)) {
      if (now >= limits.byIp[key].resetAt) {
        delete limits.byIp[key];
        changed = true;
      }
    }
    if (limits.global.resetAt && now >= limits.global.resetAt) {
      limits.global = { count: 0, resetAt: 0 };
      changed = true;
    }
    return changed;
  }

  async scheduleAlarm(now) {
    if (typeof this.storage.setAlarm !== 'function') return;
    const times = [];
    for (const record of Object.values(this.state.pins)) times.push(record.expiresAt);
    for (const until of Object.values(this.state.expired)) times.push(until);
    if (times.length) {
      await this.storage.setAlarm(Math.max(now + 1, Math.min(...times)));
    } else if (typeof this.storage.deleteAlarm === 'function') {
      await this.storage.deleteAlarm();
    }
  }

  async readJson(request) {
    if (Number(request.headers.get('Content-Length') || 0) > MAX_BODY_BYTES) return { tooLarge: true };
    let text;
    try {
      text = await request.text();
    } catch (error) {
      return { invalid: true };
    }
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) return { tooLarge: true };
    try {
      const value = JSON.parse(text);
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { invalid: true };
      return { value };
    } catch (error) {
      return { invalid: true };
    }
  }

  bearerToken(request) {
    const header = request.headers.get('Authorization') || '';
    const match = /^Bearer\s+([A-Za-z0-9_-]+)$/.exec(header.trim());
    return match ? match[1] : '';
  }

  async blockedByLimits(ipKey, now) {
    const { limits } = this.state;
    const ip = limits.byIp[ipKey];
    if (ip && ip.count >= this.maxWrongPerIp) return Math.max(1, ip.resetAt - now);
    if (limits.global.count >= this.maxWrongGlobal) return Math.max(1, limits.global.resetAt - now);
    return 0;
  }

  async recordWrong(ipKey, now) {
    const { limits } = this.state;
    let ip = limits.byIp[ipKey];
    if (!ip || now >= ip.resetAt) ip = { count: 0, resetAt: now + this.wrongWindowMs };
    ip.count += 1;
    limits.byIp[ipKey] = ip;
    let global = limits.global;
    if (!global.resetAt || now >= global.resetAt) global = { count: 0, resetAt: now + this.wrongWindowMs };
    global.count += 1;
    limits.global = global;
  }

  async _handle(request, ip) {
    const origin = request.headers.get('Origin') || '';
    if (!origin || !this.allowedOrigins.includes(origin)) {
      return jsonResponse('', { error: 'origin_not_allowed' }, 403);
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = request.method.toUpperCase();

    if (method === 'OPTIONS') {
      const requestedMethod = (request.headers.get('Access-Control-Request-Method') || '').toUpperCase();
      if (requestedMethod && !['GET', 'POST'].includes(requestedMethod)) {
        return jsonResponse(origin, { error: 'method_not_allowed' }, 405, { Allow: 'GET, POST, OPTIONS' });
      }
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
          'Access-Control-Max-Age': '600',
          'Vary': 'Origin',
          'Cache-Control': 'no-store',
        },
      });
    }

    await this.load();
    const now = this.now();
    const ipKey = await sha256Hex(`${ip}`);

    try {
      if (path === '/api/pins') {
        if (method !== 'POST') return jsonResponse(origin, { error: 'method_not_allowed' }, 405, { Allow: 'POST' });
        return await this.createPin(request, origin, now);
      }

      const match = /^\/api\/pins\/(\d{6})\/(offer|answer)$/.exec(path);
      if (!match) return jsonResponse(origin, { error: 'not_found' }, 404);
      const pin = match[1];
      const resource = match[2];

      if (resource === 'offer') {
        if (method !== 'GET') return jsonResponse(origin, { error: 'method_not_allowed' }, 405, { Allow: 'GET' });
        return await this.getOffer(pin, ipKey, origin, now);
      }

      if (method === 'POST') return await this.postAnswer(request, pin, origin, now);
      if (method === 'GET') return await this.getAnswer(request, pin, origin, now);
      return jsonResponse(origin, { error: 'method_not_allowed' }, 405, { Allow: 'GET, POST' });
    } catch (error) {
      return jsonResponse(origin, { error: 'server_error' }, 500);
    }
  }

  async createPin(request, origin, now) {
    const parsed = await this.readJson(request);
    if (parsed.tooLarge) return jsonResponse(origin, { error: 'payload_too_large' }, 413);
    if (!parsed.value || typeof parsed.value.offer !== 'string' || !CODE_PATTERN.test(parsed.value.offer)) {
      return jsonResponse(origin, { error: 'bad_offer' }, 400);
    }

    if (this.cleanup(now)) await this.save();

    let pin = '';
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const candidate = String(this.randomInt(1000000)).padStart(6, '0');
      if (!PIN_PATTERN.test(candidate)) return jsonResponse(origin, { error: 'server_error' }, 500);
      if (!this.state.pins[candidate]) {
        pin = candidate;
        break;
      }
    }
    if (!pin) return jsonResponse(origin, { error: 'no_pin_available' }, 503);

    delete this.state.expired[pin];
    const hostToken = this.randomToken();
    const expiresAt = now + PIN_TTL_MS;
    this.state.pins[pin] = {
      offer: parsed.value.offer,
      hostToken,
      joinToken: null,
      joined: false,
      answer: null,
      createdAt: now,
      expiresAt,
    };
    await this.save();
    await this.scheduleAlarm(now);
    return jsonResponse(origin, { pin, hostToken, expiresAt, expiresIn: PIN_TTL_MS }, 201);
  }

  async getOffer(pin, ipKey, origin, now) {
    if (this.cleanup(now)) await this.save();

    const retryAfterMs = await this.blockedByLimits(ipKey, now);
    if (retryAfterMs) {
      return jsonResponse(origin, { error: 'rate_limited' }, 429, { 'Retry-After': String(Math.ceil(retryAfterMs / 1000)) });
    }

    if (this.state.expired[pin]) return jsonResponse(origin, { error: 'expired' }, 410);

    const record = this.state.pins[pin];
    if (!record) {
      await this.recordWrong(ipKey, now);
      await this.save();
      return jsonResponse(origin, { error: 'wrong_pin' }, 404);
    }
    if (record.joined) return jsonResponse(origin, { error: 'joined' }, 409);

    record.joined = true;
    record.joinToken = this.randomToken();
    await this.save();
    return jsonResponse(origin, {
      offer: record.offer,
      joinToken: record.joinToken,
      expiresAt: record.expiresAt,
      expiresIn: Math.max(0, record.expiresAt - now),
    });
  }

  async postAnswer(request, pin, origin, now) {
    if (this.cleanup(now)) await this.save();
    if (this.state.expired[pin]) return jsonResponse(origin, { error: 'expired' }, 410);

    const record = this.state.pins[pin];
    if (!record) return jsonResponse(origin, { error: 'wrong_pin' }, 404);
    if (!record.joined || !record.joinToken) return jsonResponse(origin, { error: 'not_joined' }, 409);
    if (this.bearerToken(request) !== record.joinToken) return jsonResponse(origin, { error: 'forbidden' }, 403);
    if (record.answer !== null) return jsonResponse(origin, { error: 'already_answered' }, 409);

    const parsed = await this.readJson(request);
    if (parsed.tooLarge) return jsonResponse(origin, { error: 'payload_too_large' }, 413);
    if (!parsed.value || typeof parsed.value.answer !== 'string' || !CODE_PATTERN.test(parsed.value.answer)) {
      return jsonResponse(origin, { error: 'bad_answer' }, 400);
    }

    record.answer = parsed.value.answer;
    record.answeredAt = now;
    await this.save();
    return jsonResponse(origin, { ok: true });
  }

  async getAnswer(request, pin, origin, now) {
    if (this.cleanup(now)) await this.save();
    if (this.state.expired[pin]) return jsonResponse(origin, { error: 'expired' }, 410);

    const record = this.state.pins[pin];
    if (!record) return jsonResponse(origin, { error: 'not_found' }, 404);
    if (this.bearerToken(request) !== record.hostToken) return jsonResponse(origin, { error: 'forbidden' }, 403);
    if (record.answer === null) return noContent(origin);

    const answer = record.answer;
    delete this.state.pins[pin];
    await this.save();
    await this.scheduleAlarm(now);
    return jsonResponse(origin, { answer });
  }
}
