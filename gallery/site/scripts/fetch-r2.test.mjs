import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { signedHeaders, fetchContent } from './fetch-r2-content.mjs';

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();

test('SigV4 headers match an independent derivation for R2 (region auto, service s3)', () => {
  const now = new Date('2026-11-25T08:09:10.000Z');
  const args = { method: 'GET', host: 'account.r2.cloudflarestorage.com', pathname: '/bucket/albums/trip/照片.jpg', query: 'list-type=2&prefix=albums%2F', accessKey: 'AK', secretKey: 'SK', now };
  const headers = signedHeaders(args);
  const amzDate = '20261125T080910Z', date = '20261125';
  assert.equal(headers['x-amz-date'], amzDate);
  assert.equal(headers['x-amz-content-sha256'], sha256(''));
  const canonicalQuery = 'list-type=2&prefix=albums%2F';
  const canonicalPath = '/bucket/albums/trip/' + encodeURIComponent('照片.jpg');
  const canonical = `GET\n${canonicalPath}\n${canonicalQuery}\nhost:${args.host}\nx-amz-content-sha256:${sha256('')}\nx-amz-date:${amzDate}\n\nhost;x-amz-content-sha256;x-amz-date\n${sha256('')}`;
  const scope = `${date}/auto/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n');
  let key = Buffer.from('AWS4SK');
  for (const part of [date, 'auto', 's3', 'aws4_request']) key = hmac(key, part);
  assert.equal(headers.authorization, `AWS4-HMAC-SHA256 Credential=AK/${scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${hmac(key, toSign).toString('hex')}`);
});

test('signature matches the canonical request hash returned by Cloudflare R2', () => {
  const args = { method: 'GET', host: 'b0d00a11233e563f6ae4342de03bd596.r2.cloudflarestorage.com', pathname: '/life-hyper', query: 'list-type=2&prefix=albums%2F', accessKey: 'test-access', secretKey: 'test-secret', now: new Date('2026-11-28T13:35:24.000Z') };
  const scope = '20261128/auto/s3/aws4_request';
  const canonical = `GET\n/life-hyper\nlist-type=2&prefix=albums%2F\nhost:${args.host}\nx-amz-content-sha256:${sha256('')}\nx-amz-date:20261128T133524Z\n\nhost;x-amz-content-sha256;x-amz-date\n${sha256('')}`;
  const canonicalHash = '854e142c19c15bed5a3a7615943dcb59c262fa95733fbda9b7d35e6e72305476';
  assert.equal(sha256(canonical), canonicalHash);
  let key = Buffer.from('AWS4test-secret');
  for (const part of ['20261128', 'auto', 's3', 'aws4_request']) key = hmac(key, part);
  const signature = hmac(key, `AWS4-HMAC-SHA256\n20261128T133524Z\n${scope}\n${canonicalHash}`).toString('hex');
  assert.equal(signedHeaders(args).authorization, `AWS4-HMAC-SHA256 Credential=test-access/${scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${signature}`);
});

test('S3 path and query signing percent-encodes reserved punctuation', () => {
  const args = { method: 'GET', host: 'h', pathname: "/b/albums/照片 !'()*.jpg", query: "prefix=albums%2F!'()*", accessKey: 'AK', secretKey: 'SK', now: new Date(0) };
  const canonical = `GET\n/b/albums/%E7%85%A7%E7%89%87%20%21%27%28%29%2A.jpg\nprefix=albums%2F%21%27%28%29%2A\nhost:h\nx-amz-content-sha256:${sha256('')}\nx-amz-date:19700101T000000Z\n\nhost;x-amz-content-sha256;x-amz-date\n${sha256('')}`;
  let key = Buffer.from('AWS4SK');
  for (const part of ['19700101', 'auto', 's3', 'aws4_request']) key = hmac(key, part);
  const signature = hmac(key, `AWS4-HMAC-SHA256\n19700101T000000Z\n19700101/auto/s3/aws4_request\n${sha256(canonical)}`).toString('hex');
  assert.ok(signedHeaders(args).authorization.endsWith('Signature=' + signature));
});

test('canonical query sorting and encoding are order-independent', () => {
  const base = { method: 'GET', host: 'h', pathname: '/b', accessKey: 'AK', secretKey: 'SK', now: new Date(0) };
  const a = signedHeaders({ ...base, query: 'prefix=albums%2F&list-type=2&continuation-token=a%2Bb' });
  const b = signedHeaders({ ...base, query: 'continuation-token=a+b&list-type=2&prefix=albums/' });
  assert.equal(a.authorization, b.authorization);
});

function xmlList(entries, next) {
  return `<?xml version="1.0"?><ListBucketResult>${entries.map(e => `<Contents><Key>${e.key.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</Key><Size>${e.size}</Size>${e.uploadedAt === undefined ? '' : `<LastModified>${e.uploadedAt}</LastModified>`}</Contents>`).join('')}${next ? `<IsTruncated>true</IsTruncated><NextContinuationToken>${next}</NextContinuationToken>` : '<IsTruncated>false</IsTruncated>'}</ListBucketResult>`;
}

test('fetchContent pages through listings, decodes XML entities and writes verified bytes', async () => {
  const objects = new Map([
    ['albums/trip/index.md', Buffer.from('---\ntitle: "T"\n---\n')],
    ['albums/trip/照片 & 更多!()*.jpg', Buffer.from('original bytes')],
    ['albums/other/index.md', Buffer.from('---\ntitle: "O"\n---\n')],
  ]);
  const requests = [];
  const request = async (url, options) => {
    requests.push({ url, options });
    assert.match(options.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AK\/\d{8}\/auto\/s3\/aws4_request/);
    const parsed = new URL(url);
    if (parsed.searchParams.get('list-type') === '2') {
      assert.equal(parsed.searchParams.get('prefix'), 'albums/');
      const token = parsed.searchParams.get('continuation-token');
      const keys = [...objects.keys()].sort();
      const entry = key => ({ key, size: objects.get(key).length, uploadedAt: key.endsWith('.jpg') ? '2026-11-29T10:00:00.123Z' : '2026-11-30T11:00:00Z' });
      return new Response(token ? xmlList(keys.slice(2).map(entry)) : xmlList(keys.slice(0, 2).map(entry), 'page2'));
    }
    const key = decodeURIComponent(parsed.pathname.slice('/bucket/'.length));
    const bytes = objects.get(key);
    return bytes ? new Response(bytes) : new Response('missing', { status: 404 });
  };
  const content = await fs.mkdtemp(path.join(os.tmpdir(), 'r2-content-'));
  try {
    const count = await fetchContent({ accountId: 'account', accessKey: 'AK', secretKey: 'SK', bucket: 'bucket', content, request });
    assert.equal(count, 3);
    assert.equal(await fs.readFile(path.join(content, 'trip/照片 & 更多!()*.jpg'), 'utf8'), 'original bytes');
    assert.ok(await fs.readFile(path.join(content, 'other/index.md'), 'utf8'));
    const uploadTimes = JSON.parse(await fs.readFile(path.join(content, '_upload-times.json'), 'utf8'));
    assert.equal(uploadTimes['trip/照片 & 更多!()*.jpg'], '2026-11-29T10:00:00.123Z');
    assert.equal(uploadTimes['other/index.md'], '2026-11-30T11:00:00.000Z');
    assert.ok(requests.some(r => r.url.includes('continuation-token=page2')));
    assert.ok(requests.some(r => r.url.endsWith('%E7%85%A7%E7%89%87%20%26%20%E6%9B%B4%E5%A4%9A%21%28%29%2A.jpg')));
  } finally { await fs.rm(content, { recursive: true, force: true }); }
});

test('missing upload timestamps stay unknown and malformed timestamps are rejected', async () => {
  const content = await fs.mkdtemp(path.join(os.tmpdir(), 'r2-content-'));
  const base = { accountId: 'a', accessKey: 'AK', secretKey: 'SK', bucket: 'bucket', content };
  const request = uploadedAt => async url => new URL(url).searchParams.get('list-type') === '2'
    ? new Response(xmlList([{ key: 'albums/t/index.md', size: 1, uploadedAt }]))
    : new Response('x');
  try {
    await fetchContent({ ...base, request: request(undefined) });
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(content, '_upload-times.json'), 'utf8')), {});
    for (const uploadedAt of ['invalid', '2026-02-30T10:00:00Z', '2026-11-29', '2026-11-29T10:00:00+08:00']) await assert.rejects(fetchContent({ ...base, request: request(uploadedAt) }), /Invalid R2 LastModified/);
  } finally { await fs.rm(content, { recursive: true, force: true }); }
});

test('in-progress uploads are excluded and listed object versions are required', async () => {
  const content = await fs.mkdtemp(path.join(os.tmpdir(), 'r2-upload-snapshot-'));
  const config = Buffer.from('---\ntitle: "Existing"\nresources:\n  - src: a.jpg\n---\n');
  const objects = new Map([
    ['albums/existing/index.md', config], ['albums/existing/a.jpg', Buffer.from('original')],
    ['albums/existing/not-committed.jpg', Buffer.from('new upload')], ['albums/new-in-progress/b.jpg', Buffer.from('upload')],
  ]);
  const requested = [];
  const request = async (url, options) => {
    const parsed = new URL(url);
    if (parsed.searchParams.get('list-type') === '2') return new Response(xmlList([...objects].map(([key, bytes]) => ({ key, size: bytes.length }))).replace(/<\/Size>/g, '</Size><ETag>&quot;version&quot;</ETag>'));
    const key = decodeURIComponent(parsed.pathname.slice('/bucket/'.length));
    requested.push(key);
    assert.equal(options.headers['if-match'], '"version"');
    return new Response(objects.get(key));
  };
  try {
    assert.equal(await fetchContent({ accountId: 'a', accessKey: 'AK', secretKey: 'SK', bucket: 'bucket', content, request }), 2);
    assert.deepEqual(requested, ['albums/existing/index.md', 'albums/existing/a.jpg']);
    await assert.rejects(fs.access(path.join(content, 'existing/not-committed.jpg')));
    await assert.rejects(fs.access(path.join(content, 'new-in-progress')));
  } finally { await fs.rm(content, { recursive: true, force: true }); }
});

test('missing committed resources fail instead of falsely publishing a partial album', async () => {
  const content = await fs.mkdtemp(path.join(os.tmpdir(), 'r2-incomplete-'));
  const config = Buffer.from('---\nresources:\n  - src: absent.jpg\n---\n');
  const request = async url => new URL(url).searchParams.get('list-type') === '2'
    ? new Response(xmlList([{ key: 'albums/t/index.md', size: config.length }])) : new Response(config);
  try { await assert.rejects(fetchContent({ accountId: 'a', accessKey: 'AK', secretKey: 'SK', bucket: 'bucket', content, request }), /Incomplete committed album/); }
  finally { await fs.rm(content, { recursive: true, force: true }); }
});

test('legacy albums exclude originals uploaded after their config was committed', async () => {
  const content = await fs.mkdtemp(path.join(os.tmpdir(), 'r2-legacy-'));
  const objects = new Map([['albums/t/index.md', Buffer.from('---\ntitle: Legacy\n---\n')], ['albums/t/old.jpg', Buffer.from('old')], ['albums/t/new.jpg', Buffer.from('new')]]);
  const request = async url => {
    const parsed = new URL(url);
    if (parsed.searchParams.get('list-type') === '2') return new Response(xmlList([...objects].map(([key, bytes]) => ({ key, size: bytes.length, uploadedAt: key.endsWith('new.jpg') ? '2026-11-29T10:01:00Z' : '2026-11-29T10:00:00Z' }))));
    return new Response(objects.get(decodeURIComponent(parsed.pathname.slice('/bucket/'.length))));
  };
  try {
    assert.equal(await fetchContent({ accountId: 'a', accessKey: 'AK', secretKey: 'SK', bucket: 'bucket', content, request }), 2);
    await assert.rejects(fs.access(path.join(content, 't/new.jpg')));
  } finally { await fs.rm(content, { recursive: true, force: true }); }
});

test('fetchContent supports an empty gallery but rejects unsafe keys and size mismatches', async () => {
  const content = await fs.mkdtemp(path.join(os.tmpdir(), 'r2-content-'));
  const serve = objects => async url => {
    const parsed = new URL(url);
    if (parsed.searchParams.get('list-type') === '2') return new Response(xmlList([...objects.entries()].map(([key, bytes]) => ({ key, size: bytes.length }))));
    const bytes = objects.get(decodeURIComponent(parsed.pathname.slice('/bucket/'.length)));
    return bytes ? new Response(bytes) : new Response('missing', { status: 404 });
  };
  const base = { accountId: 'a', accessKey: 'AK', secretKey: 'SK', bucket: 'bucket', content };
  try {
    assert.equal(await fetchContent({ ...base, request: serve(new Map()) }), 0);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(content, '_upload-times.json'), 'utf8')), {});
    await assert.rejects(fetchContent({ ...base, request: serve(new Map([['albums/../escape/index.md', Buffer.from('x')]])) }), /Unsafe R2 key/);
    const lying = new Map([['albums/t/index.md', Buffer.from('---\n---\n')]]);
    const request = async url => new URL(url).searchParams.get('list-type') === '2'
      ? new Response(xmlList([{ key: 'albums/t/index.md', size: 999 }]))
      : new Response(lying.get('albums/t/index.md'));
    await assert.rejects(fetchContent({ ...base, request }), /size mismatch/);
  } finally { await fs.rm(content, { recursive: true, force: true }); }
});