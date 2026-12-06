const fs = require('fs/promises');
const { Readable } = require('stream');
const { EventEmitter } = require('events');

function response() {
  return Object.assign(new EventEmitter(), {
    finished: false,
    setHeader() {},
    writeHead() {},
    status: jest.fn().mockReturnThis(),
    send: jest.fn(),
  });
}
const { requestTimeout, upload } = require('../../lib/work-recovery-request');

afterEach(() => jest.useRealTimers());

test('신규 재업로드 POST만 3분 Timeout을 사용한다', async () => {
  jest.useFakeTimers();
  const req = Object.assign(new (require('events').EventEmitter)(), {
    method: 'POST',
    path: '/cssys/work/student/recovery/oath/2',
  });
  const res = response();
  const next = jest.fn();
  requestTimeout(req, res, next);
  await jest.advanceTimersByTimeAsync(31_001);
  expect(req.timedout).toBe(false);
  expect(next).toHaveBeenCalledTimes(1);
});

test.each([
  ['post', '/cssys/work/student/system/proc/midreport'],
  ['get', '/cssys/work/student/recovery/oath/2'],
  ['post', '/cssys/work/student/recovery/oath/2/extra'],
])('기존 API %s %s의 30초 Timeout을 유지한다', async (method, path) => {
  const req = Object.assign(new (require('events').EventEmitter)(), { method: method.toUpperCase(), path });
  const res = response();
  const next = jest.fn();
  jest.useFakeTimers();
  requestTimeout(req, res, next);
  await jest.advanceTimersByTimeAsync(30_000);
  expect(req.timedout).toBe(true);
  expect(next).toHaveBeenLastCalledWith(expect.objectContaining({ code: 'ETIMEDOUT', status: 503 }));
});

test.each([false, true])('재업로드 Timeout에서 PUT 시작 여부 %s를 구분하고 취소한다', async (writing) => {
  const req = Object.assign(new (require('events').EventEmitter)(), {
    method: 'POST',
    path: '/cssys/work/student/recovery/oath/2',
    recoveryWriting: writing,
  });
  const res = response();
  jest.useFakeTimers();
  requestTimeout(req, res, jest.fn());
  await jest.advanceTimersByTimeAsync(30_001);
  expect(res.send).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(149_998);
  expect(req.recoverySignal.aborted).toBe(false);
  expect(res.send).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(req.recoverySignal.aborted).toBe(true);
  expect(res.status).toHaveBeenCalledWith(writing ? 202 : 504);
  expect(res.send).toHaveBeenCalledWith(expect.objectContaining({ result: false, pending: writing }));
});

test.each(['abort', 'malformed'])('multipart 수신 실패 %s 시 부분 임시 파일을 정리한다', async (failure) => {
  await fs.mkdir('webdata_tmp', { recursive: true });
  const before = (await fs.readdir('webdata_tmp')).sort();
  const controller = new AbortController();
  const boundary = 'recovery-test-boundary';
  const req = new Readable({ read() {} });
  Object.assign(req, {
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'transfer-encoding': 'chunked',
    },
    recoverySignal: controller.signal,
  });
  const done = new Promise((resolve) => upload(req, {}, resolve));
  req.push(
    `--${boundary}\r\nContent-Disposition: form-data; name="upload"; filename="test.pdf"\r\nContent-Type: application/pdf\r\n\r\npartial data`,
  );
  await new Promise((resolve) => setImmediate(resolve));
  if (failure === 'abort') controller.abort();
  else req.push(null);
  expect(await done).toBeTruthy();
  for (let attempt = 0; attempt < 50; attempt++) {
    if (JSON.stringify((await fs.readdir('webdata_tmp')).sort()) === JSON.stringify(before)) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect((await fs.readdir('webdata_tmp')).sort()).toEqual(before);
  req.destroy();
});
