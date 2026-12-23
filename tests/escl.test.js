import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { PAPER, baseUrl, getCapabilities, scan } from '../escl.js';

const originalFetch = global.fetch;
afterEach(() => { global.fetch = originalFetch; });

function mockFetch(handler) {
  global.fetch = async (url, opts) => handler(String(url), opts);
}

function textResponse(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    text: async () => body,
    arrayBuffer: async () => Buffer.from(body),
  };
}

test('baseUrl builds the eSCL root from host/port, defaulting root to eSCL', () => {
  assert.equal(baseUrl({ host: '192.168.1.50', port: 80 }), 'http://192.168.1.50:80/eSCL');
  assert.equal(baseUrl({ host: '10.0.0.5', port: 8080, root: 'MyRoot' }), 'http://10.0.0.5:8080/MyRoot');
});

test('PAPER sizes are defined in 1/300 inch units', () => {
  assert.deepEqual(PAPER.A4, { w: 2480, h: 3507 });
  assert.deepEqual(PAPER.Letter, { w: 2550, h: 3300 });
});

test('getCapabilities parses sources, colour modes, resolutions and name from ScannerCapabilities XML', async () => {
  const xml = `<?xml version="1.0"?>
<scan:ScannerCapabilities xmlns:scan="x" xmlns:pwg="y">
<pwg:MakeAndModel>Canon ImageTest</pwg:MakeAndModel>
<scan:Platen><scan:PlatenInputCaps>
<scan:SettingProfiles><scan:SettingProfile>
<scan:ColorModes><scan:ColorMode>RGB24</scan:ColorMode><scan:ColorMode>Grayscale8</scan:ColorMode><scan:ColorMode>BlackAndWhite1</scan:ColorMode></scan:ColorModes>
<scan:SupportedResolutions><scan:DiscreteResolution><scan:XResolution>300</scan:XResolution></scan:DiscreteResolution>
<scan:DiscreteResolution><scan:XResolution>600</scan:XResolution></scan:DiscreteResolution></scan:SupportedResolutions>
</scan:SettingProfile></scan:SettingProfiles>
</scan:PlatenInputCaps></scan:Platen>
</scan:ScannerCapabilities>`;
  mockFetch(async (url) => {
    assert.equal(url, 'http://1.2.3.4:80/eSCL/ScannerCapabilities');
    return textResponse(200, xml);
  });
  const caps = await getCapabilities({ host: '1.2.3.4', port: 80, name: 'fallback' });
  assert.equal(caps.name, 'Canon ImageTest');
  assert.deepEqual(caps.sources, ['Platen']);
  // BlackAndWhite1 can't be delivered as JPEG, so it must be filtered out; RGB24 sorted first.
  assert.deepEqual(caps.colorModes, ['RGB24', 'Grayscale8']);
  assert.deepEqual(caps.resolutions, [300, 600]);
});

test('getCapabilities falls back to scanner name and defaults when XML has no useful tags', async () => {
  mockFetch(async () => textResponse(200, '<scan:ScannerCapabilities/>'));
  const caps = await getCapabilities({ host: '1.2.3.4', port: 80, name: 'Fallback Name' });
  assert.equal(caps.name, 'Fallback Name');
  assert.deepEqual(caps.sources, ['Platen']);
  assert.deepEqual(caps.colorModes, ['RGB24', 'Grayscale8']);
  assert.deepEqual(caps.resolutions, [150, 200, 300, 600]);
});

test('getCapabilities throws when the device responds with a non-OK HTTP status', async () => {
  mockFetch(async () => textResponse(500, 'boom'));
  await assert.rejects(
    () => getCapabilities({ host: '1.2.3.4', port: 80 }),
    /HTTP 500/,
  );
});

test('scan returns one JPEG buffer per page and stops at the first 404', async () => {
  const calls = [];
  const pageBytes = ['page-one-bytes', 'page-two-bytes'];
  mockFetch(async (url, opts) => {
    calls.push({ url, method: opts?.method || 'GET' });
    if (url.endsWith('/ScanJobs')) {
      return textResponse(201, '', { location: '/eSCL/ScanJobs/42' });
    }
    if (url.endsWith('/NextDocument')) {
      const n = calls.filter((c) => c.url.endsWith('/NextDocument')).length;
      if (n <= pageBytes.length) return textResponse(200, pageBytes[n - 1]);
      return textResponse(404, '');
    }
    return textResponse(200, ''); // DELETE cleanup
  });
  const pages = await scan({ host: '1.2.3.4', port: 80 }, { source: 'Platen', colorMode: 'RGB24', dpi: 300 });
  assert.equal(pages.length, 2);
  assert.ok(Buffer.isBuffer(pages[0]));
  assert.equal(pages[0].toString(), 'page-one-bytes');
  assert.equal(pages[1].toString(), 'page-two-bytes');
  assert.ok(calls.some((c) => c.method === 'DELETE'));
});

test('scan throws a descriptive error when the scanner rejects the job immediately', async () => {
  mockFetch(async (url) => {
    if (url.endsWith('/ScanJobs')) return textResponse(400, '<error>bad settings</error>');
    return textResponse(200, '');
  });
  await assert.rejects(
    () => scan({ host: '1.2.3.4', port: 80 }, { dpi: 300 }),
    /Scanner rejected the job \(HTTP 400/,
  );
});

test('scan throws when no pages are produced (empty document)', async () => {
  mockFetch(async (url) => {
    if (url.endsWith('/ScanJobs')) return textResponse(201, '', { location: '/eSCL/ScanJobs/1' });
    if (url.endsWith('/NextDocument')) return textResponse(404, '');
    return textResponse(200, '');
  });
  await assert.rejects(
    () => scan({ host: '1.2.3.4', port: 80 }, { dpi: 300 }),
    /No pages scanned/,
  );
});
