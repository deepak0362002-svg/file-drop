'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium, devices } = require('playwright');
const { startRelayServer, startAppServer } = require('./helpers/relay-server');

let PAGE_URL = '';
let relay = null;
let appServer = null;

const FP_1 = Array.from({ length: 32 }, (_, i) => i + 1);
const FP_2 = Array.from({ length: 32 }, (_, i) => 0xa0 + i);
const hex = (bytes) => bytes.map((b) => b.toString(16).padStart(2, '0').toUpperCase()).join(':');

function makeSdp({ ufrag = 'Ab+9', pwd = 'pwd0123456789abcdefghijk', setup = 'actpass', fp = FP_1, candidates = [] } = {}) {
  return [
    'v=0',
    'o=- 1234567890 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'a=group:BUNDLE 0',
    'a=extmap-allow-mixed',
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    ...candidates,
    `a=ice-ufrag:${ufrag}`,
    `a=ice-pwd:${pwd}`,
    'a=ice-options:trickle',
    `a=fingerprint:sha-256 ${hex(fp)}`,
    `a=setup:${setup}`,
    'a=mid:0',
    'a=sctp-port:5000',
    'a=max-message-size:262144',
    '',
  ].join('\r\n');
}

function candidate(addr, port, extra = '') {
  return `a=candidate:1234 1 udp 2122260223 ${addr} ${port} typ host generation 0${extra ? ` ${extra}` : ''}`;
}

let browser;
let codecContext;
let codecPage;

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

async function openOfflineJoin(page) {
  const summary = page.locator('#offlineJoin > summary');
  if (!(await page.locator('#offlineJoin').evaluate((node) => node.open))) await summary.click();
}

async function openOfflinePair(page) {
  const summary = page.locator('#offlinePair > summary');
  if (!(await page.locator('#offlinePair').evaluate((node) => node.open))) await summary.click();
}

async function currentStep(page, listSelector) {
  return page.locator(`${listSelector} li[aria-current="step"]`).textContent();
}

before(async () => {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  appServer = await startAppServer();
  relay = await startRelayServer({ allowedOrigins: [appServer.origin] });
  PAGE_URL = appServer.url;
  codecContext = await newAppContext();
  codecPage = await newAppPage(codecContext);
});

after(async () => {
  await codecContext.close();
  await browser.close();
  await relay.close();
  await appServer.close();
});

function callCodec(method, ...args) {
  return codecPage.evaluate(({ method, args }) => {
    if (!window.FileDropCodec) throw new Error('FileDropCodec is not available');
    return window.FileDropCodec[method](...args);
  }, { method, args });
}

test('FD2 encodes, decodes and rebuilds an offer with an IPv4 host candidate', async () => {
  const sdp = makeSdp({
    candidates: [
      candidate('192.168.1.42', 51000, 'network-cost 999'),
      'a=candidate:99 1 tcp 2122260223 192.168.1.42 9 typ host tcptype active generation 0',
      'a=candidate:98 1 udp 1686052607 203.0.113.5 51000 typ srflx raddr 192.168.1.42 rport 51000 generation 0',
      'a=candidate:97 1 udp 41885439 198.51.100.9 3478 typ relay raddr 203.0.113.5 rport 51000 generation 0',
    ],
  });

  const code = await callCodec('encodeSignal', 'offer', sdp);
  assert.match(code, /^FD2\.[A-Za-z0-9_-]+$/);
  assert.ok(code.length < 220, `offer code was ${code.length} characters`);

  const sig = await callCodec('decodeSignal', code, 'offer');
  assert.equal(sig.type, 'offer');
  assert.equal(sig.ufrag, 'Ab+9');
  assert.equal(sig.pwd, 'pwd0123456789abcdefghijk');
  assert.equal(sig.setup, 'actpass');
  assert.equal(sig.candidates.length, 1);
  assert.deepEqual(sig.candidates.map((c) => [c.kind, c.address, c.port]), [[4, '192.168.1.42', 51000]]);

  const rebuilt = sig.sdp;
  assert.match(rebuilt, /^v=0\r\n/);
  assert.match(rebuilt, /m=application 9 UDP\/DTLS\/SCTP webrtc-datachannel\r\n/);
  assert.match(rebuilt, /a=ice-ufrag:Ab\+9\r\n/);
  assert.match(rebuilt, /a=ice-pwd:pwd0123456789abcdefghijk\r\n/);
  assert.ok(rebuilt.includes(`a=fingerprint:sha-256 ${hex(FP_1)}\r\n`));
  assert.match(rebuilt, /a=setup:actpass\r\n/);
  assert.match(rebuilt, /a=mid:0\r\n/);
  assert.match(rebuilt, /a=sctp-port:5000\r\n/);
  assert.ok(rebuilt.includes('a=candidate:1 1 udp 2122260223 192.168.1.42 51000 typ host generation 0\r\n'));
  assert.doesNotMatch(rebuilt, /tcp|srflx|relay|203\.0\.113\.5|198\.51\.100\.9/i);

  const again = await callCodec('encodeSignal', 'offer', rebuilt);
  assert.equal(again, code);
});

test('FD2 encodes, decodes and rebuilds an answer with IPv6 host candidates', async () => {
  const sdp = makeSdp({
    ufrag: 'v6Offr',
    pwd: 'v6-password-0123456789abcd',
    setup: 'active',
    fp: FP_2,
    candidates: [
      'a=candidate:7 1 udp 2122260223 2001:0db8:0000:0000:0000:0000:0000:0001 52000 typ host generation 0',
      'a=candidate:8 1 udp 2122260223 fe80:0:0:0:0:0:0:2 52001 typ host generation 0',
    ],
  });

  const code = await callCodec('encodeSignal', 'answer', sdp);
  assert.match(code, /^FD2\.[A-Za-z0-9_-]+$/);
  assert.ok(code.length < 220, `answer code was ${code.length} characters`);

  const sig = await callCodec('decodeSignal', code, 'answer');
  assert.equal(sig.type, 'answer');
  assert.equal(sig.setup, 'active');
  assert.equal(sig.candidates.length, 2);
  assert.deepEqual(sig.candidates.map((c) => [c.kind, c.address, c.port]), [
    [6, '2001:db8::1', 52000],
    [6, 'fe80::2', 52001],
  ]);

  const rebuilt = sig.sdp;
  assert.ok(rebuilt.includes(`a=fingerprint:sha-256 ${hex(FP_2)}\r\n`));
  assert.match(rebuilt, /a=setup:active\r\n/);
  assert.ok(rebuilt.includes('a=candidate:1 1 udp 2122260223 2001:db8::1 52000 typ host generation 0\r\n'));
  assert.ok(rebuilt.includes('a=candidate:2 1 udp 2122260223 fe80::2 52001 typ host generation 0\r\n'));
  assert.equal(await callCodec('encodeSignal', 'answer', rebuilt), code);
});

test('FD2 packs mDNS candidates as raw UUID bytes in a binary payload', async () => {
  const ufrag = 'u4x+';
  const pwd = 'pwd0123456789abcdefghijk';
  const setup = 'actpass';
  const uuids = [
    ['123e4567-e89b-12d3-a456-426614174000', 53000, '123e4567-e89b-12d3-a456-426614174000.local'],
    ['abcdef01-2345-6789-abcd-ef0123456789', 53001, 'ABCDEF01-2345-6789-ABCD-EF0123456789.local'],
  ];
  const sdp = makeSdp({
    ufrag,
    pwd,
    setup,
    candidates: uuids.map(([, port, local]) => candidate(local, port)),
  });

  const code = await callCodec('encodeSignal', 'offer', sdp);
  assert.match(code, /^FD2\.[A-Za-z0-9_-]+$/);
  assert.ok(code.length < 220, `mDNS offer code was ${code.length} characters`);

  const payload = Buffer.from(code.slice(4), 'base64url');
  const expected = Buffer.concat([
    Buffer.from([2, 0]),
    Buffer.from([ufrag.length]), Buffer.from(ufrag, 'ascii'),
    Buffer.from([pwd.length]), Buffer.from(pwd, 'ascii'),
    Buffer.from([setup.length]), Buffer.from(setup, 'ascii'),
    Buffer.from(FP_1),
    Buffer.from([uuids.length]),
    ...uuids.flatMap(([uuid, port]) => [
      Buffer.from([2]),
      Buffer.from(uuid.replace(/-/g, ''), 'hex'),
      Buffer.from([port >> 8, port & 0xff]),
    ]),
  ]);
  assert.deepEqual(payload, expected);

  const sig = await callCodec('decodeSignal', code, 'offer');
  assert.deepEqual(sig.candidates.map((c) => [c.kind, c.address, c.port]), uuids.map(([, port, local]) => [2, local.toLowerCase(), port]));
  const rebuilt = sig.sdp;
  assert.ok(rebuilt.includes('a=candidate:1 1 udp 2122260223 123e4567-e89b-12d3-a456-426614174000.local 53000 typ host generation 0\r\n'));
  assert.ok(rebuilt.includes('a=candidate:2 1 udp 2122260223 abcdef01-2345-6789-abcd-ef0123456789.local 53001 typ host generation 0\r\n'));
  assert.equal(await callCodec('encodeSignal', 'offer', rebuilt), code);
});

test('FD2 keeps only the first three UDP host candidates and drops other candidate kinds', async () => {
  const sdp = makeSdp({
    candidates: [
      candidate('10.0.0.1', 50001),
      'a=candidate:2 1 udp 2122260223 10.0.0.2 50002 typ host generation 0',
      'a=candidate:3 1 udp 2122260223 10.0.0.3 50003 typ srflx raddr 10.0.0.3 rport 50003',
      'a=candidate:4 1 tcp 2122260223 10.0.0.4 50004 typ host tcptype active',
      'a=candidate:5 1 udp 2122260223 10.0.0.5 50005 typ host generation 0',
      'a=candidate:6 1 udp 2122260223 10.0.0.6 50006 typ relay raddr 10.0.0.6 rport 50006',
      'a=candidate:7 1 udp 2122260223 10.0.0.7 50007 typ host generation 0',
    ],
  });

  const code = await callCodec('encodeSignal', 'offer', sdp);
  const sig = await callCodec('decodeSignal', code, 'offer');
  assert.deepEqual(sig.candidates.map((c) => c.address), ['10.0.0.1', '10.0.0.2', '10.0.0.5']);
  assert.ok(code.length < 220, `3-candidate offer code was ${code.length} characters`);
  assert.doesNotMatch(sig.sdp, /10\.0\.0\.(3|4|6|7)\b/);
});

test('FD2 rejects old FD1 codes and invalid or incompatible codes with clear errors', async () => {
  await assert.rejects(
    () => callCodec('decodeSignal', 'FD1.AAAAAAAAAAAAAA', 'offer'),
    (error) => /old FD1 code/i.test(error.message) && /FD2/.test(error.message),
  );
  await assert.rejects(
    () => callCodec('decodeSignal', 'not-a-file-drop-code', 'offer'),
    (error) => /isn't a File Drop code/i.test(error.message) && /FD2/.test(error.message),
  );

  const offerCode = await callCodec('encodeSignal', 'offer', makeSdp({ candidates: [candidate('192.168.1.42', 51000)] }));
  await assert.rejects(
    () => callCodec('decodeSignal', offerCode, 'answer'),
    /offer code/i,
  );
  await assert.rejects(
    () => callCodec('decodeSignal', 'FD2.!!!!', 'offer'),
    /damaged or incomplete/i,
  );
  await assert.rejects(
    () => callCodec('decodeSignal', offerCode.slice(0, Math.floor(offerCode.length / 2)), 'offer'),
    /damaged or incomplete/i,
  );

  const valid = Buffer.from(offerCode.slice(4), 'base64url');
  const makeCode = (bytes) => `FD2.${Buffer.from(bytes).toString('base64url')}`;

  const wrongVersion = Buffer.from(valid);
  wrongVersion[0] = 3;
  await assert.rejects(() => callCodec('decodeSignal', makeCode(wrongVersion), 'offer'), /version/i);

  const tooMany = Buffer.from([2, 0, 1, 0x41, 1, 0x42, 1, 0x43, ...FP_1, 4, 4, 1, 2, 3, 4, 0x13, 0x88, 4, 1, 2, 3, 5, 0x13, 0x89, 4, 1, 2, 3, 6, 0x13, 0x8a, 4, 1, 2, 3, 7, 0x13, 0x8b]);
  await assert.rejects(() => callCodec('decodeSignal', makeCode(tooMany), 'offer'), /damaged or incomplete/i);

  const trailing = Buffer.from([...valid, 0]);
  await assert.rejects(() => callCodec('decodeSignal', makeCode(trailing), 'offer'), /damaged or incomplete/i);

  const badSetup = Buffer.from([2, 1, 1, 0x41, 1, 0x42, 7, ...Buffer.from('actpass'), ...FP_1, 0]);
  await assert.rejects(() => callCodec('decodeSignal', makeCode(badSetup), 'answer'), /damaged or incomplete/i);
});

test('Check number is 4 digits, uses both fingerprints, and does not depend on device order', async () => {
  const result = await codecPage.evaluate(() => {
    const fpA = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
    const fpB = Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + i);
    const check = window.FileDropCodec.computeCheckNumber;
    return { ab: check(fpA, fpB), ba: check(fpB, fpA), aa: check(fpA, fpA), bb: check(fpB, fpB) };
  });
  assert.match(result.ab, /^\d{4}$/);
  assert.equal(result.ab, result.ba);
  assert.notEqual(result.ab, result.aa);
  assert.notEqual(result.aa, result.bb);
});

test('Join dialog shows clear old-FD1 and damaged-code errors without starting a session', { timeout: 30000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await page.goto(PAGE_URL);
  await page.locator('#joinBtn').click();
  await openOfflineJoin(page);

  await page.locator('#offerInput').fill('FD1.AAAAAAAAAAAAAA');
  await page.locator('#submitJoin').click();
  const oldError = await page.locator('#joinError');
  assert.equal(await oldError.isVisible(), true);
  assert.match(await oldError.textContent(), /old FD1 code/i);
  assert.match(await oldError.textContent(), /FD2/);
  assert.equal(await page.locator('#joinStepOffer').isVisible(), true);

  await page.locator('#offerInput').fill('FD2.!!!!');
  await page.locator('#submitJoin').click();
  assert.equal(await oldError.isVisible(), true);
  assert.match(await oldError.textContent(), /damaged or incomplete/i);
  assert.equal(await page.locator('#joinStepOffer').isVisible(), true);
  assert.equal(await page.locator('#submitJoin').isEnabled(), true);
  await context.close();
});

test('FD2 keeps the offer QR at least 280px wide without horizontal overflow on a 320px phone', { timeout: 30000 }, async () => {
  const context = await browser.newContext({ viewport: { width: 320, height: 700 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  await page.goto(PAGE_URL);
  await page.locator('#createBtn').click();
  await page.waitForFunction(() => document.querySelector('#offerCode').value.startsWith('FD2.'));
  await page.locator('#offlinePair > summary').click();
  await page.waitForFunction(() => {
    const img = document.querySelector('#offerQr');
    return !img.hidden && img.complete && img.naturalWidth > 0;
  });
  const layout = await page.evaluate(() => {
    const img = document.querySelector('#offerQr');
    return {
      qrWidth: img.getBoundingClientRect().width,
      frameWidth: img.parentElement.getBoundingClientRect().width,
      viewportWidth: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
    };
  });
  assert.ok(layout.qrWidth >= 280, `QR was ${layout.qrWidth}px wide at 320px viewport`);
  assert.ok(layout.frameWidth >= 280, `QR frame was ${layout.frameWidth}px wide at 320px viewport`);
  assert.ok(layout.scrollWidth <= layout.viewportWidth, `page scrolled horizontally: ${layout.scrollWidth} > ${layout.viewportWidth}`);
  await context.close();
});

async function completeMatchCheck(laptop, phone) {
  for (const page of [laptop, phone]) {
    await page.waitForFunction(() => !document.querySelector('#verifyPanel').hidden
      && /^\d{4}$/.test(document.querySelector('#checkNumber').textContent), null, { timeout: 20000 });
  }
  const laptopCheck = await laptop.locator('#checkNumber').textContent();
  const phoneCheck = await phone.locator('#checkNumber').textContent();
  assert.equal(laptopCheck, phoneCheck, 'both screens should show the same check number');
  assert.equal(await laptop.locator('#transferGrid').isVisible(), false, 'transfer stays hidden before Match');
  assert.equal(await laptop.locator('#sendBtn').isDisabled(), true, 'sending stays disabled before Match');
  await laptop.locator('#verifyMatchBtn').click();
  await phone.locator('#verifyMatchBtn').click();
  for (const page of [laptop, phone]) {
    await page.waitForFunction(() => document.querySelector('#connectionText').textContent === 'Connected'
      && !document.querySelector('#transferGrid').hidden, null, { timeout: 20000 });
  }
  assert.equal(await laptop.locator('#verifyPanel').isVisible(), false);
  assert.equal(await phone.locator('#verifyPanel').isVisible(), false);
}

async function runPhoneLaptopScenario(phoneBrowser) {
  const laptopContext = await newAppContext({ viewport: { width: 1366, height: 900 }, acceptDownloads: true });
  const phoneContext = await phoneBrowser.newContext({ ...devices['Pixel 7'] });
  await phoneContext.addInitScript((url) => { window.FILE_DROP_SERVER_URL = url; }, relay.url);
  const laptop = await laptopContext.newPage();
  const phone = await phoneContext.newPage();
  const errors = [];
  for (const [label, page] of [['laptop', laptop], ['phone', phone]]) {
    page.on('pageerror', (error) => errors.push(`${label} pageerror: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(`${label} console: ${message.text()}`);
    });
    await page.goto(PAGE_URL);
  }

  const qrInfo = async (page, imgSelector) => {
    await page.waitForFunction((selector) => {
      const img = document.querySelector(selector);
      return img && !img.hidden && img.complete && img.naturalWidth > 0;
    }, imgSelector);
    return page.evaluate((selector) => {
      const img = document.querySelector(selector);
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0);
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const decoded = self.jsQR(pixels.data, canvas.width, canvas.height, { inversionAttempts: 'dontInvert' });
      const probe = self.qrcode(0, 'L');
      probe.addData(decoded.data);
      probe.make();
      const totalModules = probe.getModuleCount() + 8;
      const scale = img.naturalWidth / totalModules;
      const scaleOk = Number.isInteger(scale) && scale > 0;
      const border = 4 * scale;
      let quietAllWhite = scaleOk;
      for (let y = 0; y < canvas.height && quietAllWhite; y += 1) {
        for (let x = 0; x < canvas.width; x += 1) {
          if (x >= border && y >= border && x < canvas.width - border && y < canvas.height - border) continue;
          const i = (y * canvas.width + x) * 4;
          if (pixels.data[i] < 250 || pixels.data[i + 1] < 250 || pixels.data[i + 2] < 250) { quietAllWhite = false; break; }
        }
      }
      const firstModule = ctx.getImageData(border, border, 1, 1).data;
      const shownCanvas = document.createElement('canvas');
      shownCanvas.width = 280;
      shownCanvas.height = 280;
      const shownCtx = shownCanvas.getContext('2d', { willReadFrequently: true });
      shownCtx.drawImage(img, 0, 0, 280, 280);
      const shownPixels = shownCtx.getImageData(0, 0, 280, 280);
      const shownDecoded = self.jsQR(shownPixels.data, 280, 280, { inversionAttempts: 'dontInvert' });
      return {
        text: decoded && decoded.data,
        displayDecoded: shownDecoded && shownDecoded.data,
        width: img.getBoundingClientRect().width,
        frameWidth: img.parentElement.getBoundingClientRect().width,
        naturalWidth: img.naturalWidth,
        scaleOk,
        quietAllWhite,
        finderStartsAtBorder: firstModule[0] < 5 && firstModule[1] < 5 && firstModule[2] < 5,
      };
    }, imgSelector);
  };

  await laptop.locator('#createBtn').click();
  await laptop.waitForFunction(() => document.querySelector('#offerCode').value.startsWith('FD2.'));
  await openOfflinePair(laptop);
  assert.equal(await laptop.locator('#offerPane').isVisible(), true, 'host starts on step 1: show offer');
  assert.equal(await laptop.locator('#answerPane').isVisible(), false, 'host answer step stays hidden until Next');
  assert.match(await currentStep(laptop, '#hostOfflineSteps'), /^1 /);
  assert.match(await laptop.locator('.offline-wifi').first().textContent(), /same Wi-Fi or hotspot/i);
  assert.equal(await laptop.locator('#copyOfferBtn').isEnabled(), true);
  assert.equal(await laptop.locator('#shareOfferBtn').isEnabled(), true);
  const offerCode = await laptop.locator('#offerCode').inputValue();
  assert.match(offerCode, /^FD2\.[A-Za-z0-9_-]+$/);
  assert.ok(offerCode.length < 220, `offer code was ${offerCode.length} characters`);

  const offerQr = await qrInfo(laptop, '#offerQr');
  assert.equal(offerQr.text, offerCode);
  assert.equal(offerQr.displayDecoded, offerCode, 'offer QR should scan at 280px');
  assert.ok(offerQr.width >= 300, `offer QR was ${offerQr.width}px wide`);
  assert.ok(offerQr.frameWidth >= 300, `offer QR frame was ${offerQr.frameWidth}px wide`);
  assert.equal(offerQr.scaleOk, true, 'offer QR geometry should match error-correction level L');
  assert.equal(offerQr.quietAllWhite, true, 'offer QR should have a 4-module white border');
  assert.equal(offerQr.finderStartsAtBorder, true, 'offer QR should start right after the 4-module border');

  await laptop.locator('#nextOfflineBtn').click();
  assert.equal(await laptop.locator('#offerPane').isVisible(), false, 'host shows one step at a time');
  assert.equal(await laptop.locator('#answerPane').isVisible(), true);
  assert.match(await currentStep(laptop, '#hostOfflineSteps'), /^2 /);
  assert.equal(await laptop.locator('#scanAnswerBtn').isVisible(), true);
  assert.equal(await laptop.locator('#pasteAnswerBtn').isVisible(), true);

  await phone.locator('#joinBtn').click();
  await openOfflineJoin(phone);
  assert.equal(await phone.locator('#scanOfferBtn').isVisible(), true);
  assert.equal(await phone.locator('#pasteOfferBtn').isVisible(), true);
  assert.equal(await phone.locator('#pinInput').isVisible(), false, 'PIN entry hides while offline pairing is open');
  assert.match(await currentStep(phone, '#guestOfflineSteps'), /^1 /);
  await phone.locator('#offerInput').fill(offerCode);
  await phone.locator('#submitJoin').click();
  await phone.waitForFunction(() => document.querySelector('#answerCode').value.startsWith('FD2.'));
  const answerCode = await phone.locator('#answerCode').inputValue();
  assert.match(answerCode, /^FD2\.[A-Za-z0-9_-]+$/);
  assert.ok(answerCode.length < 220, `answer code was ${answerCode.length} characters`);
  assert.equal(await phone.locator('#joinStepOffer').isVisible(), false, 'guest moves to the answer step automatically');
  assert.equal(await phone.locator('#joinStepAnswer').isVisible(), true);
  assert.match(await currentStep(phone, '#guestAnswerSteps'), /^2 /);
  assert.equal(await phone.locator('#copyAnswerBtn').isEnabled(), true);
  assert.equal(await phone.locator('#shareAnswerBtn').isEnabled(), true);

  const answerQr = await qrInfo(phone, '#answerQr');
  assert.equal(answerQr.text, answerCode);
  assert.equal(answerQr.displayDecoded, answerCode, 'answer QR should scan at 280px');
  assert.ok(answerQr.width >= 300, `answer QR was ${answerQr.width}px wide on the phone viewport`);
  assert.equal(answerQr.scaleOk, true, 'answer QR geometry should match error-correction level L');
  assert.equal(answerQr.quietAllWhite, true, 'answer QR should have a 4-module white border');
  assert.equal(answerQr.finderStartsAtBorder, true, 'answer QR should start right after the 4-module border');
  assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

  await laptop.locator('#answerInput').fill(answerCode);
  await laptop.locator('#connectBtn').click();
  await laptop.waitForFunction(() => !document.querySelector('#hostConnectPane').hidden
    && document.querySelector('#hostOfflineSteps li[aria-current="step"]').dataset.step === '3', null, { timeout: 10000 });

  await completeMatchCheck(laptop, phone);

  await laptop.locator('#messageInput').fill('hello from the laptop');
  await laptop.locator('#sendBtn').click();
  await phone.waitForFunction(() => document.querySelector('#receivedList').textContent.includes('hello from the laptop'));

  await phone.locator('#fileInput').setInputFiles({
    name: 'phone-note.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('sent from the phone over the data channel\n'),
  });
  await phone.locator('#sendBtn').click();
  await laptop.waitForFunction(() => document.querySelector('#receivedList').textContent.includes('phone-note.txt') && document.querySelector('.download-link'));
  const receivedText = await laptop.evaluate(async () => {
    const href = document.querySelector('.download-link').getAttribute('href');
    return (await fetch(href)).text();
  });
  assert.equal(receivedText, 'sent from the phone over the data channel\n');

  assert.deepEqual(errors, []);
  await laptopContext.close();
  await phoneContext.close();
}

test('Chrome connects a phone-emulated guest to a laptop host using FD2 codes, QR, and a real data channel', { timeout: 60000 }, async () => {
  const phoneBrowser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    await runPhoneLaptopScenario(phoneBrowser);
  } finally {
    await phoneBrowser.close();
  }
});

async function stubQrScanner(page, scannedCode) {
  await page.evaluate((code) => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 240;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const stream = canvas.captureStream(15);
    navigator.mediaDevices.getUserMedia = async () => stream;
    window.jsQR = () => ({ data: code });
  }, scannedCode);
}

test('Offline scan buttons open the camera scanner and auto-advance after a good scan', { timeout: 60000 }, async () => {
  const hostContext = await newAppContext({ viewport: { width: 1280, height: 900 } });
  const guestContext = await newAppContext({ viewport: { width: 412, height: 860 }, isMobile: true, hasTouch: true });
  const host = await newAppPage(hostContext);
  const guest = await newAppPage(guestContext);
  try {
    await host.locator('#createBtn').click();
    await host.waitForFunction(() => document.querySelector('#offerCode').value.startsWith('FD2.'));
    await openOfflinePair(host);
    const offerCode = await host.locator('#offerCode').inputValue();

    await guest.locator('#joinBtn').click();
    await openOfflineJoin(guest);
    await guest.locator('#scanOfferBtn').click();
    await guest.waitForFunction(() => document.querySelector('#scanDialog').open);
    assert.equal(await guest.locator('#scanHeading').textContent(), 'Scan offer QR');
    await guest.locator('#scanCloseBtn').click();

    await stubQrScanner(guest, offerCode);
    await guest.locator('#scanOfferBtn').click();
    await guest.waitForFunction(() => !document.querySelector('#joinStepAnswer').hidden
      && document.querySelector('#answerCode').value.startsWith('FD2.'), null, { timeout: 15000 });
    assert.equal(await guest.locator('#joinStepOffer').isVisible(), false, 'a good offer scan moves straight to the answer step');
    const answerCode = await guest.locator('#answerCode').inputValue();

    await host.locator('#nextOfflineBtn').click();
    await stubQrScanner(host, answerCode);
    await host.locator('#scanAnswerBtn').click();
    await completeMatchCheck(host, guest);
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
});

test('Offline guest sees a clear reason after the timeout and Start again resets the scan step', { timeout: 30000 }, async () => {
  const hostContext = await newAppContext({ viewport: { width: 1280, height: 900 } });
  const guestContext = await newAppContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await guestContext.addInitScript(() => { window.FILE_DROP_OFFLINE_TIMEOUT_MS = 1200; });
  const host = await newAppPage(hostContext);
  const guest = await newAppPage(guestContext);
  try {
    await host.locator('#createBtn').click();
    await host.waitForFunction(() => document.querySelector('#offerCode').value.startsWith('FD2.'));
    const offerCode = await host.locator('#offerCode').inputValue();

    await guest.locator('#joinBtn').click();
    await openOfflineJoin(guest);
    await guest.locator('#offerInput').fill(offerCode);
    await guest.locator('#submitJoin').click();
    await guest.waitForFunction(() => document.querySelector('#answerCode').value.startsWith('FD2.'));
    await guest.waitForFunction(() => !document.querySelector('#joinStepError').hidden
      && /timed out/i.test(document.querySelector('#joinStepError').textContent)
      && /same Wi-Fi or hotspot/i.test(document.querySelector('#joinStepError').textContent), null, { timeout: 10000 });
    assert.equal(await guest.locator('#startOverJoin').isVisible(), true);
    assert.equal(await guest.locator('#startOverJoin').textContent(), 'Start again');

    await guest.locator('#startOverJoin').click();
    assert.equal(await guest.locator('#joinStepAnswer').isVisible(), false);
    assert.equal(await guest.locator('#joinStepOffer').isVisible(), true);
    assert.equal(await guest.locator('#offlineJoin').evaluate((node) => node.open), true);
    assert.equal(await guest.locator('#joinStepError').isVisible(), false);
    assert.match(await currentStep(guest, '#guestOfflineSteps'), /^1 /);
    assert.equal(await guest.locator('#scanOfferBtn').isVisible(), true);
  } finally {
    await hostContext.close();
    await guestContext.close();
  }
});

test('Offline host shows a clear reason when connecting fails and Start again creates a fresh offer', { timeout: 30000 }, async () => {
  const hostContext = await newAppContext({ viewport: { width: 1280, height: 900 } });
  await hostContext.addInitScript(() => { window.FILE_DROP_OFFLINE_TIMEOUT_MS = 1500; });
  const guestContext = await newAppContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const host = await newAppPage(hostContext);
  const guest = await newAppPage(guestContext);
  let guestClosed = false;
  try {
    await host.locator('#createBtn').click();
    await host.waitForFunction(() => document.querySelector('#offerCode').value.startsWith('FD2.'));
    await openOfflinePair(host);
    const oldOffer = await host.locator('#offerCode').inputValue();

    await guest.locator('#joinBtn').click();
    await openOfflineJoin(guest);
    await guest.locator('#offerInput').fill(oldOffer);
    await guest.locator('#submitJoin').click();
    await guest.waitForFunction(() => document.querySelector('#answerCode').value.startsWith('FD2.'));
    const answerCode = await guest.locator('#answerCode').inputValue();
    await guestContext.close();
    guestClosed = true;

    await host.locator('#nextOfflineBtn').click();
    await host.locator('#answerInput').fill(answerCode);
    await host.locator('#connectBtn').click();
    await host.waitForFunction(() => !document.querySelector('#hostConnectPane').hidden
      && document.querySelector('#hostOfflineSteps li[aria-current="step"]').dataset.step === '3', null, { timeout: 10000 });
    await host.waitForFunction(() => !document.querySelector('#offlineHostError').hidden
      && /timed out|connection failed/i.test(document.querySelector('#offlineHostError').textContent)
      && /same Wi-Fi or hotspot/i.test(document.querySelector('#offlineHostError').textContent), null, { timeout: 10000 });
    assert.equal(await host.locator('#offlineHostRestartBtn').isVisible(), true);
    assert.equal(await host.locator('#offlineHostRestartBtn').textContent(), 'Start again');

    await host.locator('#offlineHostRestartBtn').click();
    await host.waitForFunction((oldCode) => {
      const code = document.querySelector('#offerCode').value;
      return code.startsWith('FD2.') && code !== oldCode && !document.querySelector('#nextOfflineBtn').disabled;
    }, oldOffer, { timeout: 15000 });
    assert.equal(await host.locator('#offlinePair').evaluate((node) => node.open), true);
    assert.equal(await host.locator('#offerPane').isVisible(), true);
    assert.equal(await host.locator('#answerPane').isVisible(), false);
    assert.equal(await host.locator('#offlineHostError').isVisible(), false);
    assert.match(await currentStep(host, '#hostOfflineSteps'), /^1 /);
  } finally {
    await hostContext.close();
    if (!guestClosed) await guestContext.close();
  }
});

test('Offline Copy, Share and Paste buttons move both codes between devices', { timeout: 60000 }, async () => {
  const context = await newAppContext({ viewport: { width: 1280, height: 900 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: appServer.origin });
  const host = await newAppPage(context);
  const guest = await newAppPage(context);
  try {
    await host.locator('#createBtn').click();
    await host.waitForFunction(() => document.querySelector('#offerCode').value.startsWith('FD2.'));
    await openOfflinePair(host);
    const offerCode = await host.locator('#offerCode').inputValue();

    await host.evaluate(() => {
      Object.defineProperty(navigator, 'share', {
        configurable: true,
        value: async (data) => { window.__shared = data; },
      });
    });
    await host.locator('#shareOfferBtn').click();
    assert.equal((await host.evaluate(() => window.__shared)).text, offerCode);
    assert.equal(await host.locator('#shareOfferBtn').textContent(), 'Shared');
    await guest.evaluate(() => {
      Object.defineProperty(navigator, 'share', {
        configurable: true,
        value: async (data) => { window.__shared = data; },
      });
    });

    await host.locator('#copyOfferBtn').click();
    assert.equal(await host.evaluate(() => navigator.clipboard.readText()), offerCode);
    assert.equal(await host.locator('#copyOfferBtn').textContent(), 'Copied');
    await guest.locator('#joinBtn').click();
    await openOfflineJoin(guest);
    await guest.locator('#pasteOfferBtn').click();
    await guest.waitForFunction(() => document.querySelector('#answerCode').value.startsWith('FD2.'), null, { timeout: 15000 });
    assert.equal(await guest.locator('#joinStepAnswer').isVisible(), true, 'pasting a good offer code moves to the answer step');
    const answerCode = await guest.locator('#answerCode').inputValue();

    await guest.locator('#shareAnswerBtn').click();
    assert.equal((await guest.evaluate(() => window.__shared)).text, answerCode);
    await guest.locator('#copyAnswerBtn').click();
    assert.equal(await guest.evaluate(() => navigator.clipboard.readText()), answerCode);

    await host.locator('#nextOfflineBtn').click();
    await host.locator('#pasteAnswerBtn').click();
    await completeMatchCheck(host, guest);
  } finally {
    await context.close();
  }
});
