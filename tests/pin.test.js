'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { chromium } = require('playwright');
const { startRelayServer, startAppServer } = require('./helpers/relay-server');

let browser;
let appServer;
let relay;
let PAGE_URL;

async function newAppContext(options = {}, relayUrl = relay.url) {
  const context = await browser.newContext(options);
  await context.addInitScript((url) => { window.FILE_DROP_SERVER_URL = url; }, relayUrl);
  return context;
}

async function newAppPage(context) {
  const page = await context.newPage();
  await page.goto(PAGE_URL);
  return page;
}

async function startHost(page) {
  await page.locator('#createBtn').click();
  await page.waitForFunction(() => /^\d{6}$/.test(document.querySelector('#pinDisplay').textContent)
    && /^Expires in [0-5]:\d{2}$/.test(document.querySelector('#pinTimer').textContent), null, { timeout: 15000 });
  return page.locator('#pinDisplay').textContent();
}

async function openJoin(page) {
  await page.locator('#joinBtn').click();
  await page.waitForFunction(() => document.querySelector('#joinDialog').open);
}

async function typePin(page, pin) {
  const input = page.locator('#pinInput');
  await input.click();
  await input.pressSequentially(pin, { delay: 20 });
}

const verifyVisible = () => {
  const panel = document.querySelector('#verifyPanel');
  return !panel.hidden && /^\d{4}$/.test(document.querySelector('#checkNumber').textContent);
};

async function waitForVerify(host, guest) {
  for (const page of [host, guest]) {
    await page.waitForFunction(verifyVisible, null, { timeout: 25000 });
  }
  const [hostCheck, guestCheck] = await Promise.all([
    host.locator('#checkNumber').textContent(),
    guest.locator('#checkNumber').textContent(),
  ]);
  assert.match(hostCheck, /^\d{4}$/);
  assert.equal(hostCheck, guestCheck, 'both screens must show the same 4-digit check number');
  return hostCheck;
}

async function matchBoth(host, guest) {
  await host.locator('#verifyMatchBtn').click();
  await guest.locator('#verifyMatchBtn').click();
  for (const page of [host, guest]) {
    await page.waitForFunction(() => document.querySelector('#connectionText').textContent === 'Connected'
      && !document.querySelector('#transferGrid').hidden, null, { timeout: 20000 });
  }
}

async function pairWithPin(hostPage, guestContext) {
  const pin = await startHost(hostPage);
  const guestPage = await newAppPage(guestContext);
  await openJoin(guestPage);
  await typePin(guestPage, pin);
  await waitForVerify(hostPage, guestPage);
  return { pin, guestPage };
}

async function startToggleProxy(targetUrl) {
  const target = new URL(targetUrl);
  let down = false;
  const forward = ['origin', 'content-type', 'authorization', 'access-control-request-method', 'access-control-request-headers'];
  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin || '';
    if (down && req.method !== 'OPTIONS') {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': origin, 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ error: 'down' }));
      return;
    }
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const headers = {};
      for (const name of forward) if (req.headers[name]) headers[name] = req.headers[name];
      const response = await fetch(`${target.origin}${req.url}`, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
      });
      const outHeaders = {};
      response.headers.forEach((value, key) => { outHeaders[key] = value; });
      res.writeHead(response.status, outHeaders);
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      res.writeHead(502, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': origin });
      res.end(JSON.stringify({ error: 'proxy_error' }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    setDown(value) { down = value; },
    close() {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

before(async () => {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  appServer = await startAppServer();
  relay = await startRelayServer({ allowedOrigins: [appServer.origin] });
  PAGE_URL = appServer.url;
});

after(async () => {
  await browser.close();
  await relay.close();
  await appServer.close();
});

test('6-digit PIN pairs two browsers automatically and gates notes and files behind the Match check', { timeout: 90000 }, async () => {
  const hostContext = await newAppContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  const guestContext = await newAppContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const host = await newAppPage(hostContext);
  const guest = await newAppPage(guestContext);
  const errors = [];
  for (const [label, page] of [['host', host], ['guest', guest]]) {
    page.on('pageerror', (error) => errors.push(`${label} pageerror: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(`${label} console: ${message.text()}`);
    });
  }
  try {
    const pin = await startHost(host);
    assert.match(pin, /^\d{6}$/);
    assert.equal(await host.locator('#pinStatusText').textContent(), 'Waiting for the other device to enter this PIN…');
    assert.equal(await host.locator('#hostPinError').isVisible(), false);

    await openJoin(guest);
    const inputAttrs = await guest.locator('#pinInput').evaluate((node) => ({
      inputmode: node.getAttribute('inputmode'),
      maxlength: node.getAttribute('maxlength'),
      type: node.getAttribute('type'),
    }));
    assert.equal(inputAttrs.inputmode, 'numeric');
    assert.equal(inputAttrs.maxlength, '6');

    await typePin(guest, pin);
    await waitForVerify(host, guest);

    assert.equal(await guest.locator('#joinDialog').evaluate((node) => node.open), false, 'join dialog closes automatically');
    assert.equal(await host.locator('#pairPanel').isVisible(), false, 'host leaves the PIN panel once the answer arrives');
    assert.equal(await host.locator('#hostPinError').isVisible(), false);

    for (const page of [host, guest]) {
      assert.equal(await page.locator('#transferGrid').isVisible(), false, 'transfer UI stays hidden before both tap Match');
      assert.equal(await page.locator('#sendBtn').isDisabled(), true, 'sending is disabled before both tap Match');
    }

    await host.locator('#verifyMatchBtn').click();
    await host.waitForFunction(() => document.querySelector('#verifyStatusText').textContent.includes('Waiting for the other device to tap Match'));
    assert.equal(await host.locator('#verifyMatchBtn').isDisabled(), true);
    assert.equal(await host.locator('#transferGrid').isVisible(), false, 'one Match is not enough');

    await guest.locator('#verifyMatchBtn').click();
    for (const page of [host, guest]) {
      await page.waitForFunction(() => document.querySelector('#connectionText').textContent === 'Connected'
        && !document.querySelector('#transferGrid').hidden && document.querySelector('#verifyPanel').hidden, null, { timeout: 20000 });
    }
    assert.equal(await host.locator('#sendBtn').isEnabled(), true);

    await host.locator('#messageInput').fill('hello over the PIN link');
    await host.locator('#sendBtn').click();
    await guest.waitForFunction(() => document.querySelector('#receivedList').textContent.includes('hello over the PIN link'));

    await guest.locator('#fileInput').setInputFiles({
      name: 'pin-note.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('sent after the PIN handshake\n'),
    });
    await guest.locator('#sendBtn').click();
    await host.waitForFunction(() => document.querySelector('#receivedList').textContent.includes('pin-note.txt') && document.querySelector('.download-link'));
    const receivedText = await host.evaluate(async () => {
      const href = document.querySelector('.download-link').getAttribute('href');
      return (await fetch(href)).text();
    });
    assert.equal(receivedText, 'sent after the PIN handshake\n');
    assert.deepEqual(errors, []);
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
});

test('Doesn\'t match disconnects both devices without enabling transfer', { timeout: 60000 }, async () => {
  const hostContext = await newAppContext();
  const guestContext = await newAppContext();
  const host = await newAppPage(hostContext);
  try {
    const { guestPage } = await pairWithPin(host, guestContext);
    await guestPage.locator('#verifyMismatchBtn').click();
    for (const page of [host, guestPage]) {
      await page.waitForFunction(() => !document.querySelector('#landingScreen').hidden
        && /didn't match/i.test(document.querySelector('#statusText').textContent), null, { timeout: 15000 });
      await page.waitForFunction(() => document.querySelector('#transferScreen').hidden);
      assert.equal(await page.locator('#verifyPanel').isVisible(), false);
      assert.equal(await page.locator('#receivedList > *').count(), 0);
    }
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
});

test('Wrong PIN and already-used PIN show clear errors with Retry', { timeout: 60000 }, async () => {
  const hostContext = await newAppContext();
  const guestContext = await newAppContext();
  const host = await newAppPage(hostContext);
  const guest = await newAppPage(guestContext);
  try {
    const pin = await startHost(host);
    const wrongPin = pin === '000000' ? '000001' : '000000';
    await openJoin(guest);
    await typePin(guest, wrongPin);
    await guest.waitForFunction(() => !document.querySelector('#pinError').hidden
      && /Wrong PIN/i.test(document.querySelector('#pinError').textContent)
      && !document.querySelector('#pinRetryActions').hidden, null, { timeout: 15000 });
    assert.equal(await guest.locator('#pinInput').inputValue(), '');
    assert.equal(await guest.locator('#pinInput').isEnabled(), true);
    assert.equal(await guest.locator('#pinRetryBtn').isEnabled(), true);
    assert.equal(await guest.locator('#joinStepOffer').isVisible(), true);
    assert.equal(await guest.locator('#pinConnecting').isVisible(), false);

    const created = await fetch(`${relay.url}/api/pins`, {
      method: 'POST',
      headers: { Origin: appServer.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ offer: 'FD2.AAAA' }),
    });
    assert.equal(created.status, 201);
    const used = (await created.json()).pin;
    const claimed = await fetch(`${relay.url}/api/pins/${used}/offer`, { headers: { Origin: appServer.origin } });
    assert.equal(claimed.status, 200);

    await guest.locator('#pinInput').click();
    await guest.locator('#pinInput').pressSequentially(used, { delay: 20 });
    await guest.waitForFunction(() => /already been used/i.test(document.querySelector('#pinError').textContent)
      && !document.querySelector('#pinRetryActions').hidden, null, { timeout: 15000 });
    assert.equal(await guest.locator('#pinInput').inputValue(), '');
    assert.equal(await guest.locator('#pinInput').isEnabled(), true);
    assert.equal(await host.locator('#hostPinError').isVisible(), false, 'host PIN stays usable after a wrong guess');
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
});

test('Expired PIN is reported on both screens and Retry creates a usable new PIN', { timeout: 60000 }, async () => {
  const hostContext = await newAppContext();
  const guestContext = await newAppContext();
  const host = await newAppPage(hostContext);
  const guest = await newAppPage(guestContext);
  try {
    const oldPin = await startHost(host);
    relay.advance(5 * 60 * 1000 + 1000);

    await host.waitForFunction(() => !document.querySelector('#hostPinError').hidden
      && /expired/i.test(document.querySelector('#pinStatusText').textContent)
      && /expired/i.test(document.querySelector('#hostPinError').textContent)
      && !document.querySelector('#pinErrorActions').hidden, null, { timeout: 15000 });
    assert.equal(await host.locator('#pinDisplay').textContent(), oldPin);
    assert.equal(await host.locator('#pinTimer').textContent(), 'PIN expired');

    await openJoin(guest);
    await typePin(guest, oldPin);
    await guest.waitForFunction(() => !document.querySelector('#pinError').hidden
      && /This PIN has expired/i.test(document.querySelector('#pinError').textContent)
      && !document.querySelector('#pinRetryActions').hidden, null, { timeout: 15000 });
    assert.equal(await guest.locator('#pinInput').inputValue(), '');
    assert.equal(await guest.locator('#pinRetryBtn').isEnabled(), true);

    await host.locator('#retryPinBtn').click();
    await host.waitForFunction(() => /^\d{6}$/.test(document.querySelector('#pinDisplay').textContent)
      && document.querySelector('#hostPinError').hidden
      && document.querySelector('#pinTimer').textContent.startsWith('Expires in')
      && document.querySelector('#pinStatusText').textContent.includes('Waiting for the other device'), null, { timeout: 15000 });
    const newPin = await host.locator('#pinDisplay').textContent();

    await guest.locator('#pinRetryBtn').click();
    assert.equal(await guest.locator('#pinError').isVisible(), false);
    await typePin(guest, newPin);
    await waitForVerify(host, guest);
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
});

test('Server down offers Retry, resumes the same PIN, and an offline guest can retry', { timeout: 90000 }, async () => {
  const proxy = await startToggleProxy(relay.url);
  const hostContext = await newAppContext({}, proxy.url);
  const guestContext = await newAppContext({}, relay.url);
  const host = await newAppPage(hostContext);
  const guest = await newAppPage(guestContext);
  try {
    proxy.setDown(true);
    await host.locator('#createBtn').click();
    await host.waitForFunction(() => !document.querySelector('#hostPinError').hidden
      && /pairing server is down/i.test(document.querySelector('#hostPinError').textContent)
      && !document.querySelector('#pinErrorActions').hidden, null, { timeout: 15000 });
    assert.equal(await host.locator('#pinDisplay').textContent(), '------');
    assert.equal(await host.locator('#pinTimer').isVisible(), false);
    assert.equal(await host.locator('#retryPinBtn').isEnabled(), true);

    proxy.setDown(false);
    await host.locator('#retryPinBtn').click();
    await host.waitForFunction(() => /^\d{6}$/.test(document.querySelector('#pinDisplay').textContent)
      && document.querySelector('#pinTimer').textContent.startsWith('Expires in')
      && document.querySelector('#hostPinError').hidden, null, { timeout: 15000 });
    const pin = await host.locator('#pinDisplay').textContent();

    proxy.setDown(true);
    await host.waitForFunction(() => !document.querySelector('#hostPinError').hidden
      && document.querySelector('#pinStatusText').textContent === 'Pairing server connection lost'
      && !document.querySelector('#pinErrorActions').hidden, null, { timeout: 15000 });
    assert.equal(await host.locator('#pinDisplay').textContent(), pin);

    proxy.setDown(false);
    await host.locator('#retryPinBtn').click();
    await host.waitForFunction(() => document.querySelector('#hostPinError').hidden
      && document.querySelector('#pinStatusText').textContent.includes('Waiting for the other device'), null, { timeout: 15000 });
    assert.equal(await host.locator('#pinDisplay').textContent(), pin, 'retry after a server outage keeps the same PIN');

    await openJoin(guest);
    await guestContext.setOffline(true);
    await typePin(guest, pin);
    await guest.waitForFunction(() => !document.querySelector('#pinError').hidden
      && /No internet connection/i.test(document.querySelector('#pinError').textContent)
      && !document.querySelector('#pinRetryActions').hidden, null, { timeout: 15000 });
    assert.equal(await guest.locator('#pinInput').inputValue(), pin, 'PIN is kept so Retry can reuse it');

    await guestContext.setOffline(false);
    await guest.locator('#pinRetryBtn').click();
    await waitForVerify(host, guest);
    await matchBoth(host, guest);
  } finally {
    await hostContext.close();
    await guestContext.close();
    await proxy.close();
  }
});
