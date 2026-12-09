jest.mock('../../config', () => ({ db: { timezone: '+09:00' } }));
jest.mock('../../models/cssys_work', () => ({
  RecoveryLog: { findAll: jest.fn(), bulkCreate: jest.fn(), update: jest.fn(), upsert: jest.fn() },
}));
jest.mock('../../lib/minio_storage', () => ({
  objectStats: jest.fn(),
  uploadTempFile: jest.fn(),
  decodeFileName: (name) => name,
}));

let recovery, models, storage, stat;
const time = new Date('2026-01-02T00:00:00Z');
function rows(count = 1) {
  return [
    {
      user: { id: 9 },
      files: Array.from({ length: count }, (_, i) => ({
        section: 'oath',
        file: { id: i + 2, path: `legacy/${i}`, name: 'old.pdf', size: 20, type: 'application/pdf', time },
      })),
    },
  ];
}
function object(size = 20) {
  return { size, lastModified: time, metaData: {} };
}
function recovered() {
  return { ...object(), metaData: { 'cssys-recovery-id': 'old-recovery', 'cssys-recovery-file': '2' } };
}

beforeEach(() => {
  jest.resetModules();
  recovery = require('../../lib/work-recovery');
  models = require('../../models/cssys_work');
  storage = require('../../lib/minio_storage');
  models.RecoveryLog.findAll.mockResolvedValue([]);
  models.RecoveryLog.bulkCreate.mockResolvedValue([]);
  models.RecoveryLog.upsert.mockResolvedValue([]);
  stat = jest.fn().mockResolvedValue(null);
  storage.objectStats.mockReturnValue(stat);
  storage.uploadTempFile.mockResolvedValue('legacy/0');
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test.each([null, object(), object(1)])('과거 로그는 현재 Object 상태 %j와 분리한다', async (current) => {
  const data = rows();
  const log = { UserId: 9, StudentFileId: 2, section: 'oath', recoveryId: 'old-recovery', time };
  models.RecoveryLog.findAll.mockResolvedValue([log]);
  stat.mockResolvedValue(current);
  await recovery.inspect(data);
  expect(data[0].files[0].recoveryTime).toBe('2026-01-02 09:00:00');
  expect(data[0].files[0].status).toBe(current === null ? 'missing' : current.size === 20 ? 'existing' : 'mismatch');
  expect(recovery.counts(data[0].files).recovered).toBe(0);
});

test('일반 제출로 StudentFile 연결이 교체되어도 해당 학생·자료 종류의 이력을 유지한다', async () => {
  models.RecoveryLog.findAll.mockResolvedValue([{ UserId: 9, StudentFileId: 100, section: 'oath', time }]);
  const data = rows();
  await recovery.inspect(data);
  expect(data[0].files[0]).toMatchObject({ status: 'missing', recoveryTime: '2026-01-02 09:00:00' });
});

test('메타데이터에서 누락 로그를 복원하며 실패해도 Object와 기존 레코드를 변경하지 않는다', async () => {
  stat.mockResolvedValue(recovered());
  models.RecoveryLog.bulkCreate.mockRejectedValue(new Error('DB unavailable'));
  const data = rows();
  const beforeFile = { ...data[0].files[0].file };
  await recovery.inspect(data);
  expect(models.RecoveryLog.bulkCreate).toHaveBeenCalledWith(
    [
      expect.objectContaining({
        StudentFileId: 2,
        UserId: 9,
        section: 'oath',
        recoveryId: 'old-recovery',
        time,
      }),
    ],
    { ignoreDuplicates: true },
  );
  expect(data[0].files[0].status).toBe('recovered');
  expect(data[0].files[0].file).toEqual(beforeFile);
});

test('이전 로그가 남아 있으면 최신 메타데이터로 조건부 갱신한다', async () => {
  models.RecoveryLog.findAll.mockResolvedValue([{ StudentFileId: 2, recoveryId: 'earlier', time: new Date(0) }]);
  stat.mockResolvedValue(recovered());
  await recovery.inspect(rows());
  expect(models.RecoveryLog.update).toHaveBeenCalledWith(expect.objectContaining({ recoveryId: 'old-recovery' }), {
    where: { StudentFileId: 2, recoveryId: 'earlier' },
  });
});

test('오래된 캐시 메타데이터로 더 최신 로그를 되돌리지 않는다', async () => {
  models.RecoveryLog.findAll.mockResolvedValue([
    { StudentFileId: 2, recoveryId: 'newer', time: new Date(+time + 1000) },
  ]);
  stat.mockResolvedValue(recovered());
  await recovery.inspect(rows());
  expect(models.RecoveryLog.update).not.toHaveBeenCalled();
});

test('대량 조회는 중복 키와 동시 페이지 요청을 공유하고 최대 16개만 조회한다', async () => {
  let active = 0,
    max = 0;
  stat.mockImplementation(async () => {
    active++;
    max = Math.max(max, active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return object();
  });
  const first = rows(1500),
    second = rows(1500);
  first[0].files.push({ ...first[0].files[0] });
  await Promise.all([recovery.inspect(first, { cached: true }), recovery.inspect(second, { cached: true })]);
  expect(stat).toHaveBeenCalledTimes(1500);
  expect(max).toBeLessThanOrEqual(16);
  expect(recovery.counts(first[0].files)).toMatchObject({ total: 1500, existing: 1500 });
  await recovery.inspect(rows(1500), { cached: true });
  expect(stat).toHaveBeenCalledTimes(1500);
});

test('느린 대량 조회도 10초 안에 반환하고 미확인 파일은 유실로 집계하지 않는다', async () => {
  jest.useFakeTimers();
  const pending = [];
  stat.mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
  const data = rows(32);
  const inspect = recovery.inspect(data, { cached: true });
  await jest.advanceTimersByTimeAsync(10_000);
  await inspect;
  expect(recovery.counts(data[0].files)).toMatchObject({ total: 32, missing: 0, error: 32 });
  pending.splice(0).forEach((resolve) => resolve(object()));
  await jest.advanceTimersByTimeAsync(1);
  pending.splice(0).forEach((resolve) => resolve(object()));
  await jest.advanceTimersByTimeAsync(1);
});

test('캐시는 15초 뒤 갱신되고 권한 오류는 캐시하거나 유실로 분류하지 않는다', async () => {
  jest.useFakeTimers();
  await recovery.inspect(rows(), { cached: true });
  stat.mockRejectedValue(Object.assign(new Error('denied'), { code: 'AccessDenied' }));
  await jest.advanceTimersByTimeAsync(15_001);
  const data = rows();
  await recovery.inspect(data, { cached: true });
  expect(data[0].files[0].status).toBe('error');
  await recovery.inspect(rows(), { cached: true });
  expect(stat).toHaveBeenCalledTimes(3);
});

test('성공한 재업로드는 누락 캐시를 즉시 무효화하고 로그 실패로 복구를 취소하지 않는다', async () => {
  await recovery.inspect(rows(), { cached: true });
  models.RecoveryLog.upsert.mockRejectedValue(new Error('DB down'));
  const row = rows()[0].files[0];
  const original = { ...row.file };
  expect(
    await recovery.restore(row, { path: 'temp', size: 20, mimetype: 'application/pdf' }, 9, '::1', async () => true),
  ).toEqual({ status: 200 });
  stat.mockResolvedValue(recovered());
  const data = rows();
  await recovery.inspect(data, { cached: true });
  expect(data[0].files[0].status).toBe('recovered');
  expect(row.file).toEqual(original);
});

test.each([object(), object(1)])('존재하는 Object는 크기에 관계없이 덮어쓰지 않는다', async (current) => {
  stat.mockResolvedValue(current);
  const result = await recovery.restore(
    rows()[0].files[0],
    { size: 20, mimetype: 'application/pdf' },
    9,
    '',
    async () => true,
  );
  expect(result.status).toBe(409);
  expect(storage.uploadTempFile).not.toHaveBeenCalled();
});

test('MIME Type이 달라도 크기가 같으면 기존 DB MIME Type으로 복구하고 경고만 남긴다', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const row = rows()[0].files[0];
  const original = { ...row.file };
  const upload = { path: 'temp', size: 20, mimetype: 'application/octet-stream' };
  expect(await recovery.restore(row, upload, 9, '', async () => true)).toEqual({ status: 200 });
  expect(warn).toHaveBeenCalledWith('[RECOVERY_MIME_MISMATCH]', {
    fileId: 2,
    section: 'oath',
    expectedMime: 'application/pdf',
    actualMime: 'application/octet-stream',
  });
  expect(storage.uploadTempFile).toHaveBeenCalledWith(
    'temp',
    'legacy/0',
    'application/pdf',
    expect.any(Object),
    undefined,
  );
  expect(models.RecoveryLog.upsert).toHaveBeenCalled();
  expect(row.file).toEqual(original);
});

test('MIME Type 표기만 다르면 경고하지 않는다', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const upload = { path: 'temp', size: 20, mimetype: 'Application/PDF; charset=binary' };
  expect(await recovery.restore(rows()[0].files[0], upload, 9, '', async () => true)).toEqual({ status: 200 });
  expect(warn).not.toHaveBeenCalled();
});

test.each([
  [{ path: 'temp', size: 19, mimetype: 'application/pdf' }, 19],
  [{ path: 'temp', size: 21, mimetype: 'text/plain' }, 21],
  [undefined, undefined],
])('업로드 파일이 없거나 크기가 1 Byte라도 다르면 400으로 거절한다 (%j)', async (upload, actualSize) => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const canUpload = jest.fn(async () => true);
  const result = await recovery.restore(rows()[0].files[0], upload, 9, '', canUpload);
  expect(result).toEqual({ status: 400, text: '기존 파일과 파일 크기(Byte)가 같아야 합니다.' });
  expect(warn).toHaveBeenCalledWith('[RECOVERY_SIZE_MISMATCH]', {
    fileId: 2,
    section: 'oath',
    expectedSize: 20,
    actualSize,
  });
  expect(stat).not.toHaveBeenCalled();
  expect(canUpload).not.toHaveBeenCalled();
  expect(storage.uploadTempFile).not.toHaveBeenCalled();
  expect(models.RecoveryLog.upsert).not.toHaveBeenCalled();
});

test('PUT 응답 유실 후 이번 복구 메타데이터가 확인되면 성공으로 처리한다', async () => {
  storage.uploadTempFile.mockImplementation(async (path, key, type, metadata) => {
    stat.mockResolvedValue({
      ...object(),
      metaData: { 'cssys-recovery-id': metadata['x-amz-meta-cssys-recovery-id'] },
    });
    throw Object.assign(new Error('lost response'), { code: 'ECONNRESET' });
  });
  const result = await recovery.restore(
    rows()[0].files[0],
    { size: 20, mimetype: 'application/pdf' },
    9,
    '',
    async () => true,
  );
  expect(result.status).toBe(200);
  expect(models.RecoveryLog.upsert).toHaveBeenCalled();
});

test.each(['ECONNRESET', 'ETIMEDOUT', 'ERR_STREAM_PREMATURE_CLOSE'])(
  'PUT 응답 오류 %s에서 결과가 불확실하면 실패로 단정하지 않는다',
  async (code) => {
    storage.uploadTempFile.mockRejectedValue(Object.assign(new Error('lost response'), { code }));
    const result = await recovery.restore(
      rows()[0].files[0],
      { size: 20, mimetype: 'application/pdf' },
      9,
      '',
      async () => true,
    );
    expect(result.status).toBe(202);
    expect(models.RecoveryLog.upsert).not.toHaveBeenCalled();
  },
);

test('PUT 중 Timeout 후 결과가 불확실하면 실패로 단정하지 않는다', async () => {
  const controller = new AbortController();
  storage.uploadTempFile.mockImplementation(async () => {
    controller.abort();
    throw controller.signal.reason;
  });
  const result = await recovery.restore(
    rows()[0].files[0],
    { size: 20, mimetype: 'application/pdf' },
    9,
    '',
    async () => true,
    controller.signal,
  );
  expect(result.status).toBe(202);
  expect(models.RecoveryLog.upsert).not.toHaveBeenCalled();
});
