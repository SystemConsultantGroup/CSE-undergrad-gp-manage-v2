const http = require('http');
const fs = require('fs/promises');
const path = require('path');
const os = require('os');

let server, storage, directory, status, bucketStatus, onPut;
beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.method === 'PUT') return onPut(req, res);
    const code = req.url === '/test-bucket' ? bucketStatus : status;
    res.writeHead(
      code,
      code === 200 && req.url !== '/test-bucket'
        ? {
            'Content-Length': '42',
            ETag: '"test-etag"',
            'Last-Modified': new Date(0).toUTCString(),
            'x-amz-meta-cssys-recovery-id': 'test-recovery',
          }
        : {},
    );
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  jest.resetModules();
  jest.doMock('../../config', () => ({
    minio: {
      endPoint: 'http://127.0.0.1',
      port: server.address().port,
      useSSL: false,
      accessKey: 'localtest',
      secretKey: 'localtest-secret',
      bucket: 'test-bucket',
      region: 'us-east-1',
    },
  }));
  storage = require('../../lib/minio_storage');
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'recovery-test-'));
});
beforeEach(() => {
  status = 200;
  bucketStatus = 200;
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(directory, { recursive: true, force: true });
});

test('HEAD size와 사용자 정의 메타데이터를 조회한다', async () => {
  expect(await storage.objectStats()('legacy-key')).toMatchObject({
    size: 42,
    metaData: { 'cssys-recovery-id': 'test-recovery' },
  });
});
test('Object 404와 버킷 404를 구분한다', async () => {
  status = 404;
  expect(await storage.objectStats()('missing')).toBeNull();
  bucketStatus = 404;
  await expect(storage.objectStats()('missing')).rejects.toMatchObject({ code: 'NotFound' });
});
test.each([
  [403, 'AccessDenied'],
  [401, ''],
])('HEAD 권한·인증 오류 HTTP %i는 유실이 아니다', async (code, error) => {
  status = code;
  await expect(storage.objectStats()('denied')).rejects.toMatchObject({ code: error });
});

test('한글이 깨진 원래 키와 조건부 PUT 및 메타데이터를 그대로 전달한다', async () => {
  const key = 'legacy/' + Buffer.from('자료 #100%.pdf').toString('latin1');
  const file = path.join(directory, 'success');
  await fs.writeFile(file, 'test');
  const seen = new Promise((resolve) => {
    onPut = (req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        resolve({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) });
        res.writeHead(200);
        res.end();
      });
    };
  });
  await storage.uploadTempFile(file, key, 'application/pdf', { 'x-amz-meta-cssys-recovery-id': 'test-recovery' });
  const result = await seen;
  expect(decodeURIComponent(result.url)).toBe('/test-bucket/' + key);
  expect(result.headers['if-none-match']).toBe('*');
  expect(result.headers['x-amz-meta-cssys-recovery-id']).toBe('test-recovery');
  expect(result.body.toString()).toBe('test');
  await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('조건부 PUT 전제조건 실패에서도 임시 파일을 정리한다', async () => {
  const file = path.join(directory, 'conflict');
  await fs.writeFile(file, 'test');
  onPut = (req, res) => {
    req.resume();
    res.writeHead(412, { 'Content-Type': 'application/xml' });
    res.end('<Error><Code>PreconditionFailed</Code><Message>exists</Message></Error>');
  };
  await expect(
    storage.uploadTempFile(file, 'existing', 'application/pdf', { 'x-amz-meta-cssys-recovery-id': 'attempt' }),
  ).rejects.toMatchObject({ code: 'PreconditionFailed' });
  await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('PUT 중 취소 신호가 실제 HTTP 요청을 중단하고 임시 파일을 정리한다', async () => {
  const file = path.join(directory, 'cancel');
  await fs.writeFile(file, 'test');
  const controller = new AbortController();
  onPut = (req) => {
    req.resume();
    req.once('end', () => controller.abort());
  };
  await expect(
    storage.uploadTempFile(
      file,
      'cancelled',
      'application/pdf',
      { 'x-amz-meta-cssys-recovery-id': 'attempt' },
      controller.signal,
    ),
  ).rejects.toMatchObject({ name: 'AbortError' });
  await expect(fs.stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
});
