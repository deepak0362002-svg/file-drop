'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..', '..');

function memoryStorage() {
  const data = new Map();
  let alarm = null;
  return {
    async get(key) { return data.has(key) ? structuredClone(data.get(key)) : undefined; },
    async put(key, value) { data.set(key, structuredClone(value)); },
    async delete(key) { data.delete(key); },
    async setAlarm(at) { alarm = at; },
    async deleteAlarm() { alarm = null; },
    async getAlarm() { return alarm; },
    dump() { return structuredClone(Object.fromEntries(data)); },
  };
}

async function importRelay() {
  return import(pathToFileURL(path.join(ROOT, 'worker', 'relay.js')).href);
}

async function startRelayServer({ allowedOrigins, now, relayOptions = {} } = {}) {
  const { RelayCore } = await importRelay();
  let offset = 0;
  const clock = now || (() => Date.now() + offset);
  const storage = memoryStorage();
  const core = new RelayCore(storage, { allowedOrigins, now: clock, ...relayOptions });
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
      }
      const method = req.method.toUpperCase();
      const request = new Request(`http://${req.headers.host || '127.0.0.1'}${req.url}`, {
        method,
        headers,
        body: method === 'GET' || method === 'HEAD' ? undefined : Buffer.concat(chunks),
      });
      const response = await core.handle(request, req.socket.remoteAddress || '127.0.0.1');
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      const body = Buffer.from(await response.arrayBuffer());
      res.end(body);
    } catch (error) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'test_server_error' }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    core,
    storage,
    advance(ms) { offset += ms; },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

async function startAppServer() {
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      let pathname = decodeURIComponent(url.pathname);
      if (pathname === '/') pathname = '/index.html';
      const file = path.resolve(ROOT, `.${pathname}`);
      if (!file.startsWith(ROOT + path.sep)) {
        res.writeHead(403);
        res.end();
        return;
      }
      const body = fs.readFileSync(file);
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      res.end(body);
    } catch (error) {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}/index.html`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

module.exports = { memoryStorage, importRelay, startRelayServer, startAppServer };
