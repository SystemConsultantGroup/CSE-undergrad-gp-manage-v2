describe('lib/minio_storage', () => {
  let makeObjectKey;
  let normalizeUploadedFileName;
  let resolveMinioEndpoint;

  beforeAll(() => {
    jest.resetModules();
    // Mock config to avoid real env dependency
    jest.mock('../../config', () => ({
      cssys: { upload_path: 'uploads/cssys' },
      minio: {
        endPoint: '',
        accessKey: '',
        secretKey: '',
        bucket: '',
      },
    }));
    // Mock minio client to prevent connection
    jest.mock('minio', () => ({
      Client: jest.fn().mockImplementation(() => ({
        regionMap: {},
      })),
    }));
    const storage = require('../../lib/minio_storage');
    makeObjectKey = storage.makeObjectKey;
    normalizeUploadedFileName = storage.normalizeUploadedFileName;
    resolveMinioEndpoint = storage.resolveMinioEndpoint;
  });

  describe('resolveMinioEndpoint', () => {
    test('returns null for empty endpoint', () => {
      expect(resolveMinioEndpoint('')).toBeNull();
      expect(resolveMinioEndpoint('   ')).toBeNull();
    });

    test('defaults to https:443 when scheme and port are omitted', () => {
      expect(resolveMinioEndpoint('s3.ap-northeast-2.amazonaws.com')).toEqual({
        endPoint: 's3.ap-northeast-2.amazonaws.com',
        port: 443,
        useSSL: true,
      });
    });

    test('defaults to port 80 for http endpoint', () => {
      expect(resolveMinioEndpoint('http://localhost')).toEqual({
        endPoint: 'localhost',
        port: 80,
        useSSL: false,
      });
    });

    test('uses port from URL', () => {
      expect(resolveMinioEndpoint('http://127.0.0.1:9000')).toEqual({
        endPoint: '127.0.0.1',
        port: 9000,
        useSSL: false,
      });
    });

    test('explicit port and useSSL override URL', () => {
      expect(resolveMinioEndpoint('http://example.com:9000', { port: 443, useSSL: true })).toEqual({
        endPoint: 'example.com',
        port: 443,
        useSSL: true,
      });
    });
  });

  test.each(['서약서.pdf', 'A 123_한글 #100% (최종) & 🎓.pdf', 'café & final.pdf'])(
    'normalizes multipart UTF-8 without changing already decoded %s',
    (name) => {
      const latin1 = Buffer.from(name, 'utf8').toString('latin1');
      expect(normalizeUploadedFileName(latin1)).toBe(name);
      expect(normalizeUploadedFileName(name)).toBe(name);
      expect(makeObjectKey(['work'], latin1).endsWith('-' + name)).toBe(true);
    },
  );

  test('keeps genuine Latin-1 when UTF-8 decoding would be lossy', () => {
    expect(normalizeUploadedFileName('élève.pdf')).toBe('élève.pdf');
  });

  test('makeObjectKey creates path with upload root', () => {
    const key = makeObjectKey(['board', 'files'], 'test.pdf');
    expect(key).toMatch(/^uploads\/cssys\/board\/files\/\d+-test\.pdf$/);
  });

  test('makeObjectKey handles empty parts', () => {
    const key = makeObjectKey([], 'file.txt');
    expect(key).toMatch(/^uploads\/cssys\/\d+-file\.txt$/);
  });

  test('makeObjectKey filters null/undefined parts', () => {
    const key = makeObjectKey([null, 'docs', undefined, 'sub'], 'report.docx');
    expect(key).toMatch(/^uploads\/cssys\/docs\/sub\/\d+-report\.docx$/);
  });

  test('makeObjectKey handles no originalName', () => {
    const key = makeObjectKey(['test'], null);
    expect(key).toMatch(/^uploads\/cssys\/test\/\d+-file$/);
  });

  test('makeObjectKey strips leading/trailing slashes from parts', () => {
    const key = makeObjectKey(['/leading/', '/trailing/'], 'test.txt');
    expect(key).toMatch(/^uploads\/cssys\/leading\/trailing\/\d+-test\.txt$/);
  });

  test('makeObjectKey uses timestamp prefix for uniqueness', () => {
    const before = Date.now();
    const key = makeObjectKey(['dir'], 'test.txt');
    const after = Date.now();
    const match = key.match(/\/(\d+)-test\.txt$/);
    expect(match).toBeTruthy();
    const ts = parseInt(match[1], 10);
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(after);
  });
});
