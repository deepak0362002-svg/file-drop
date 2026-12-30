import { DurableObject } from 'cloudflare:workers';
import { RelayCore, parseAllowedOrigins } from './relay.js';

const RELAY_NAME = 'global';

export class PairRelay extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.core = new RelayCore(ctx.storage, {
      allowedOrigins: parseAllowedOrigins(env.ALLOWED_ORIGINS),
    });
  }

  fetch(request) {
    return this.core.handle(request, request.headers.get('X-FileDrop-Client-IP') || 'unknown');
  }

  alarm() {
    return this.core.alarm();
  }
}

export default {
  async fetch(request, env) {
    const headers = new Headers(request.headers);
    headers.set('X-FileDrop-Client-IP', request.headers.get('CF-Connecting-IP') || 'unknown');
    const method = request.method.toUpperCase();
    const forwarded = new Request(request.url, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' || method === 'OPTIONS' ? undefined : request.body,
    });
    const stub = env.PAIR.get(env.PAIR.idFromName(RELAY_NAME));
    return stub.fetch(forwarded);
  },
};
