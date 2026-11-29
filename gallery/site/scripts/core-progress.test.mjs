import test from 'node:test';
import assert from 'node:assert/strict';
import { storage } from '../public/publish/core.mjs';

function fakeXHR({ status = 200, text = '{"etag":"\\\"ok\\\""}', fail = false } = {}) {
  const xhr = { upload: {}, headers: {}, status, response: new TextEncoder().encode(text).buffer,
    open(method, url) { this.method = method; this.url = url; },
    setRequestHeader(name, value) { this.headers[name] = value; },
    getAllResponseHeaders() { return 'Content-Type: application/json\r\nETag: "ok"\r\n'; },
    send(body) { this.body = body; queueMicrotask(() => {
      this.upload.onprogress({ lengthComputable: false, loaded: 2 });
      this.upload.onprogress({ lengthComputable: true, loaded: 2, total: body.size });
      this.upload.onprogress({ lengthComputable: true, loaded: body.size + 10, total: body.size });
      if (fail) this.onerror(); else this.onload();
    }); },
  };
  return xhr;
}

test('Blob PUT with progress uses actual XHR events, same-origin auth, and fetch-compatible Response', async () => {
  const xhr = fakeXHR(), reports = [];
  const api = storage('test-only-token', () => { throw Error('must not fetch'); }, () => xhr);
  const blob = new Blob(['original'], { type: 'image/heic' });
  const response = await api('PUT', '/albums/旅行/a.heic', blob, { 'If-Match': '*' }, event => reports.push(event));
  assert.equal(xhr.url, '/api/albums/旅行/a.heic'); assert.equal(xhr.method, 'PUT');
  assert.equal(xhr.headers.Authorization, 'Bearer test-only-token'); assert.equal(xhr.headers['Content-Type'], 'image/heic'); assert.equal(xhr.body, blob);
  assert.deepEqual(reports, [{ loaded: 2, total: 8 }, { loaded: 8, total: 8 }]);
  assert.equal(response.status, 200); assert.equal(response.headers.get('etag'), '"ok"'); assert.deepEqual(await response.json(), { etag: '"ok"' });
});

test('ordinary requests and optional progress-free callers retain fetch', async () => {
  const calls = [], api = storage('test', async (url, options) => { calls.push([url, options]); return new Response('{}'); }, () => { throw Error('no XHR'); });
  await api('GET', '/rebuild'); await api('POST', '/rebuild/retry'); await api('PUT', '/albums/x', 'config'); await api('PUT', '/albums/x/a.jpg', new Blob(['file']));
  assert.equal(calls.length, 4); assert.ok(calls.every(([url]) => url.startsWith('/api/')));
  await assert.rejects(api('GET', '//elsewhere.invalid'), /路径/);
});

test('XHR status errors share fetch checking and redact token; interrupted originals never suggest blind retry', async () => {
  for (const status of [401, 409, 500]) {
    const api = storage('test-secret', undefined, () => fakeXHR({ status, text: '{"message":"denied test-secret"}' }));
    await assert.rejects(api('PUT', '/albums/x/a.jpg', new Blob(['x']), {}, () => {}), error => error.status === status && !error.message.includes('test-secret') && error.message.includes('不要直接重传'));
  }
  await assert.rejects(storage('test', undefined, () => fakeXHR({ fail: true }))('PUT', '/albums/x/a.jpg', new Blob(['x']), {}, () => {}), /连接中断/);
  assert.equal(await storage('test', undefined, () => fakeXHR({ status: 204 }))('PUT', '/albums/x/a.jpg', new Blob(['x']), {}, () => {}), null);
});
