const request = require('supertest');
const fs = require('fs/promises');
const { Client } = require('minio');
const { resetDatabase, ensureMinioBucket } = require('../../helpers/db');
const {
  sha256,
  createAllSystems,
  createStudentUser,
  createProfUser,
  createStudentFile,
} = require('../../helpers/factory');

const studentPath = '/cssys/work/student/recovery';
const adminPath = '/cssys/work/admin/recovery';
const contents = Buffer.from('%PDF-1.4 recovery');
const cutoff = new Date('2025-12-31T15:00:00Z'); // 2026-01-01 in the configured DB timezone
const legacyName = Buffer.from('A 1_서약서 #100% & (최종).pdf').toString('latin1');

let app, models, storage, client, bucket, schedule, admin, owner, outsider, professor, student, user;
const submitted = {};

async function login(ids, type = 2) {
  const agent = request.agent(app);
  const res = await agent.post(type === 0 ? '/cssys/master_oden' : '/cssys/login').send({ ids, password: 'test1234' });
  expect(res.body.type).toBe(type);
  return agent;
}

function submit(agent, section, id, name = '다른 파일명.dat', data = contents, contentType = 'application/pdf') {
  return agent
    .post(`${studentPath}/${section}/${id}`)
    .set('X-Requested-With', 'XMLHttpRequest')
    .attach('upload', data, { filename: name, contentType });
}

function openPeriod() {
  return {
    id: 20,
    phase: '자료 재업로드',
    start: new Date(Date.now() - 60_000),
    end: new Date(Date.now() + 60_000),
    createdAt: cutoff,
    reupload: null,
  };
}

beforeAll(async () => {
  models = require('../../../../models/cssys_work');
  const cssysModels = require('../../../../models/cssys');
  const { minio } = require('../../../../config');
  storage = require('../../../../lib/minio_storage');
  client = new Client({
    ...storage.resolveMinioEndpoint(minio.endPoint),
    accessKey: minio.accessKey,
    secretKey: minio.secretKey,
    region: 'us-east-1',
  });
  bucket = minio.bucket;
  await resetDatabase(models.sequelize, cssysModels.sequelize, require('../../../../models/cssys_guidance').sequelize);
  await ensureMinioBucket();
  app = require('../../../../app');
  await createAllSystems(models);
  await models.System.bulkCreate(
    [13, 14, 15, 16, 17, 18, 19].map((id) => ({
      id,
      phase: `Phase ${id}`,
      start: new Date(0),
      end: new Date(1000),
      reupload: null,
    })),
  );
  await models.User.create({
    ids: 'admin',
    type: 0,
    name: '관리자',
    password: sha256('test1234'),
    password_valid: true,
    time: new Date(),
    ip: '127.0.0.1',
  });
  const { prof } = await createProfUser(models, { ids: 'recovery-prof' });
  ({ user, student } = await createStudentUser(models, prof.id, 11, {
    ids: 'recovery-owner',
    name: '복구 대상 학생',
    student: { status: 3, islock: true, state: 122, result: 2 },
  }));
  const other = await createStudentUser(models, prof.id, 9, { ids: 'recovery-outsider', name: '대상 아님' });
  const sentinel = await createStudentFile(models, user.id, { id: 1, path: 'recovery/sentinel', createdAt: cutoff });
  const old = await createStudentFile(models, other.user.id, {
    path: 'recovery/old',
    createdAt: new Date(+cutoff - 1000),
  });
  await other.student.update({ oathId: sentinel.id, proposalId: old.id });
  for (const section of ['oath', 'proposal', 'midreport', 'finalreport', 'paperwork', 'presentation', 'conference']) {
    submitted[section] = await createStudentFile(models, user.id, {
      name: section === 'oath' ? legacyName : `${section}.pdf`,
      path: `recovery/${section === 'oath' ? legacyName : section}`,
      size: contents.length,
      type: section === 'oath' ? 'Application/PDF; charset=binary' : 'application/pdf',
      createdAt: cutoff,
    });
    await student.update({ [section + 'Id']: submitted[section].id });
  }
  await client.putObject(bucket, submitted.midreport.path, contents);
  admin = await login('admin', 0);
  owner = await login(user.ids);
  outsider = await login(other.user.ids);
  professor = await login('recovery-prof', 1);
}, 30000);

beforeEach(() => {
  // Mock the operator-managed row; never insert ID 20, even in this disposable database.
  schedule = openPeriod();
  const findByPk = models.System.findByPk.bind(models.System);
  jest
    .spyOn(models.System, 'findByPk')
    .mockImplementation((id, ...args) => (Number(id) === 20 ? Promise.resolve(schedule) : findByPk(id, ...args)));
});

afterEach(() => jest.restoreAllMocks());

async function uploadTempPaths() {
  return (await fs.readdir('webdata_tmp')).sort();
}

test('없음, 시작 전, 종료 후: 학생 메뉴와 API가 비활성화되고 기존 화면 및 관리자 조회는 동작한다', async () => {
  for (const period of [
    null,
    { ...schedule, start: new Date(Date.now() + 10_000) },
    { ...schedule, end: new Date(0) },
  ]) {
    schedule = period;
    const view = await owner.get('/cssys/work/student/main').expect(200);
    expect(view.text).not.toContain(`href="${studentPath}"`);
    await owner.get(studentPath).expect(404);
    await submit(owner, 'oath', submitted.oath.id).expect(404);
    await admin.get(adminPath).expect(200);
  }
});

test('7개 연결 자료, 연도 경계, 소유권, 특수 레코드, 역할, 기간 중 기존 단계와 공존', async () => {
  const view = await owner.get(studentPath).expect(200);
  expect(view.text).toContain('A 1_서약서 #100% &amp; (최종).pdf');
  expect(view.text).toContain('복구 필요');
  expect(view.text).toContain('복구 완료');
  expect(view.text).toContain('제안서/연구논문작품신청서');
  expect(view.text.match(/<tr data-file-id=/g)).toHaveLength(7);
  const dashboard = await owner.get('/cssys/work/student/main').expect(200);
  expect(dashboard.text).toContain(`href="${studentPath}"`);
  await outsider.get('/cssys/work/student/system').expect(200);
  await outsider.get(studentPath).expect(404);
  await submit(outsider, 'proposal', submitted.proposal.id).expect(404);
  await submit(owner, 'oath', 1).expect(404);
  await submit(owner, 'StudentInfo', submitted.oath.id).expect(404);
  await outsider.get(adminPath).expect(302);
  await professor.get(`${adminPath}/${user.id}`).expect(302);
  const summary = await admin.get(adminPath).expect(200);
  expect(summary.text).not.toContain('대상 아님');
});

test('파일명·확장자와 무관하게 기존 키만 복구하고 원본 DB 레코드는 유지한다', async () => {
  const file = submitted.oath;
  const beforeStudent = (await student.reload()).toJSON();
  const beforeFile = (await file.reload()).toJSON();
  const tempPaths = await uploadTempPaths();
  await submit(owner, 'oath', file.id, 'wrong.pdf', Buffer.from('wrong size')).expect(400);
  await submit(owner, 'midreport', submitted.midreport.id, 'different.pdf', Buffer.alloc(contents.length, 65)).expect(
    409,
  );
  // Same bytes with a different client MIME type must still restore.
  await submit(owner, 'oath', file.id, 'wrong.pdf', contents, 'text/plain')
    .field('path', 'recovery/ignored-client-key')
    .expect(200, { result: true });
  await submit(owner, 'oath', file.id).expect(409);
  expect(await uploadTempPaths()).toEqual(tempPaths);
  expect((await student.reload()).toJSON()).toEqual(beforeStudent);
  expect((await file.reload()).toJSON()).toEqual(beforeFile);
  const log = await models.RecoveryLog.findOne({ where: { StudentFileId: file.id } });
  expect(log).toMatchObject({
    UserId: user.id,
    StudentFileId: file.id,
    section: 'oath',
    time: expect.any(Date),
    ip: expect.any(String),
  });
  const stat = await client.statObject(bucket, file.path);
  expect(stat.metaData['cssys-recovery-id']).toBe(log.recoveryId);
  expect(stat.metaData['content-type']).toBe(beforeFile.type);
  const dl = await owner
    .get(`/cssys/work/ajax/file/download/oath/${encodeURIComponent(legacyName)}`)
    .buffer(true)
    .parse((res, done) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.once('end', () => done(null, Buffer.concat(chunks)));
      res.once('error', done);
    })
    .expect(200);
  expect(dl.body).toEqual(contents);
  expect(decodeURIComponent(dl.headers['content-disposition'])).toContain('A 1_서약서 #100% & (최종).pdf');
});

test('동시 요청은 스토리지 조건부 쓰기에서 한 개만 성공하고 로그 실패 시에도 관리자 화면에서 구분한다', async () => {
  const file = submitted.proposal;
  const tempPaths = await uploadTempPaths();
  jest.spyOn(models.RecoveryLog, 'upsert').mockRejectedValueOnce(new Error('test log failure'));
  const head = jest.spyOn(storage, 'objectStats').mockReturnValue(async () => null);
  const responses = await Promise.all([submit(owner, 'proposal', file.id), submit(owner, 'proposal', file.id)]);
  head.mockRestore();
  expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
  expect(await uploadTempPaths()).toEqual(tempPaths);
  expect(await models.RecoveryLog.count({ where: { StudentFileId: file.id } })).toBe(0);
  schedule.end = new Date(0);
  const detail = await admin.get(`${adminPath}/${user.id}`).expect(200);
  expect(detail.text).toContain('재업로드 완료');
  expect(detail.text).toContain('기존 정상');
  expect(detail.text).toContain('미복구');
  expect(detail.text).toMatch(/재업로드 완료<\/td>\s*<td[^>]*>\s*\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/);
  expect(await models.RecoveryLog.count({ where: { StudentFileId: file.id } })).toBe(1);
});

test('스토리지 권한 오류를 미복구로 처리하지 않고 쓰지 않는다', async () => {
  const tempPaths = await uploadTempPaths();
  const stat = jest.fn().mockRejectedValue(Object.assign(new Error('denied'), { code: 'AccessDenied' }));
  jest.spyOn(storage, 'objectStats').mockReturnValue(stat);
  const upload = jest.spyOn(storage, 'uploadTempFile');
  await submit(owner, 'finalreport', submitted.finalreport.id).expect(503);
  expect(upload).not.toHaveBeenCalled();
  expect(await uploadTempPaths()).toEqual(tempPaths);
  const detail = await admin.get(`${adminPath}/${user.id}`).expect(200);
  expect(detail.text).toContain('조회 오류');
  expect(detail.text).not.toContain('미복구');
  expect(stat).not.toHaveBeenCalledWith('recovery/sentinel');
});

test('관리자 일정 조회 및 수정은 ID 순서를 보존하고 기간 기준 연도와 스케줄러를 변경하지 않는다', async () => {
  const row = models.System.build(schedule, { isNewRecord: false });
  row.setDataValue('createdAt', cutoff);
  const olderRows = await models.System.findAll();
  const find = jest.spyOn(models.System, 'findAll');
  const update = jest.spyOn(row, 'update').mockImplementation(async (patch) => row.set(patch));
  find.mockResolvedValueOnce([row, ...olderRows.reverse()]);
  const page = await admin.get('/cssys/work/admin/system').expect(200);
  expect(page.text.indexOf('name="12"')).toBeLessThan(page.text.indexOf('name="20"'));
  expect(page.text).not.toContain('scheduleStart(20)');
  const scheduleJob = jest.spyOn(require('node-schedule'), 'scheduleJob');
  find.mockResolvedValueOnce([row, ...olderRows]);
  await admin.post('/cssys/work/admin/system').send({ 20: '2030-01-01 - 2030-02-01' }).expect(200);
  expect(update).toHaveBeenCalledWith({
    start: new Date('2029-12-31T15:00:00Z'),
    end: new Date('2030-02-01T14:59:59Z'),
  });
  expect(row.createdAt).toEqual(cutoff);
  expect(scheduleJob).not.toHaveBeenCalled();
  await admin.post('/cssys/work/admin/system/20').expect(404);
  schedule = row;
  const dashboard = await admin.get(`${adminPath}/${user.id}`).expect(200);
  expect(dashboard.text.match(/<tr data-file-id=/g)).toHaveLength(7);
  const create = await admin.post('/cssys/work/admin/student_register').send({ SystemId: '20' }).expect(200);
  expect(create.body.result).toBe(false);
  const forbidden = await admin.post('/cssys/work/admin/student_register').send({ id: user.id, SystemId: 20 });
  expect(forbidden.body.result).toBe(false);
  expect((await student.reload()).SystemId).toBe(11);
});

test.each([9, 14, 15, 16, 17, 18, 19])('변경된 일정 %i만 갱신하고 이전 작업 및 로그 작업을 취소한다', async (id) => {
  const system = await models.System.findByPk(id);
  await system.update({ reupload: id > 13 ? 9 : null });
  const jobs = [];
  const scheduleJob = jest.spyOn(require('node-schedule'), 'scheduleJob').mockImplementation(() => {
    const job = { cancel: jest.fn() };
    jobs.push(job);
    return job;
  });
  await admin
    .post('/cssys/work/admin/system')
    .send({ [id]: '2031-01-01 - 2031-02-01' })
    .expect(200);
  expect(scheduleJob).toHaveBeenCalledTimes(2);
  await admin
    .post('/cssys/work/admin/system')
    .send({ [id]: '2031-01-01 - 2031-02-01' })
    .expect(200);
  expect(scheduleJob).toHaveBeenCalledTimes(2);
  await admin
    .post('/cssys/work/admin/system')
    .send({ [id]: '2031-01-01 - 2031-03-01' })
    .expect(200);
  expect(scheduleJob).toHaveBeenCalledTimes(4);
  expect(jobs[0].cancel).toHaveBeenCalledTimes(1);
  expect(jobs[1].cancel).toHaveBeenCalledTimes(1);
});

test('대상 파일 집계에서 동일한 StudentFile ID를 중복 계산하지 않는다', async () => {
  const other = await models.Student.findOne({
    include: [{ model: models.User, where: { ids: 'recovery-outsider' } }],
  });
  const before = other.paperworkId;
  const shared = submitted.paperwork;
  await shared.update({ UserId: null });
  await other.update({ paperworkId: shared.id });
  try {
    const overview = await admin.get(adminPath).expect(200);
    expect(overview.text).toMatch(/<td>2<\/td><td>7<\/td><td>1<\/td>\s*<td>2<\/td><td>4<\/td><td>0<\/td><td>0<\/td>/);
  } finally {
    await other.update({ paperworkId: before });
    await shared.update({ UserId: user.id });
  }
});

test('나머지 자료를 개별 복구한 뒤에도 학생은 완료 상태를 확인할 수 있다', async () => {
  for (const section of ['finalreport', 'paperwork', 'presentation', 'conference']) {
    await submit(owner, section, submitted[section].id).expect(200, { result: true });
  }
  const page = await owner.get(studentPath).expect(200);
  expect(page.text.match(/>복구 완료</g)).toHaveLength(7);
  expect(page.text).not.toContain('class="recovery-upload"');
  const overview = await admin.get(adminPath).expect(200);
  expect(overview.text).toMatch(/<td>1<\/td><td>7<\/td><td>1<\/td>\s*<td>6<\/td><td>0<\/td><td>0<\/td><td>1<\/td>/);
});

test('관리자 페이지는 1500개 파일을 중복 Object 조회 없이 최대 16개씩 처리한다', async () => {
  const recovery = require('../../../../lib/work-recovery');
  const rows = Array.from({ length: 250 }, (_, i) => ({
    user: { id: 10000 + i, ids: `large-${i}`, name: `학생 ${i}` },
    files: Object.keys(recovery.sections)
      .slice(0, 6)
      .map((section, j) => ({
        section,
        label: recovery.sections[section],
        file: {
          id: 10000 + i * 6 + j,
          name: 'old.pdf',
          path: `large/${Math.floor((i * 6 + j) / 2)}`,
          size: contents.length,
          time: cutoff,
        },
      })),
  }));
  jest.spyOn(recovery, 'targets').mockResolvedValue(rows);
  let active = 0,
    max = 0;
  const stat = jest.fn(async () => {
    active++;
    max = Math.max(max, active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    active--;
    return { size: contents.length, metaData: {} };
  });
  jest.spyOn(storage, 'objectStats').mockReturnValue(stat);
  const page = await admin.get(adminPath).expect(200);
  expect(page.text).toContain('<td>250</td><td>1500</td><td>1500</td>');
  expect(stat).toHaveBeenCalledTimes(750);
  expect(max).toBeLessThanOrEqual(16);
  await admin.get(adminPath).expect(200);
  expect(stat).toHaveBeenCalledTimes(750);
});

test('100 MiB 제한에 가까운 자료도 복구하고 기존 Object를 덮어쓰지 않는다', async () => {
  const payload = Buffer.alloc(99 * 1024 ** 2, 66);
  const target = await createStudentUser(models, student.ProfId, 10, { ids: 'recovery-large-file' });
  const file = await createStudentFile(models, target.user.id, { path: 'recovery/large', size: payload.length });
  await target.student.update({ midreportId: file.id });
  const agent = await login(target.user.ids);
  await submit(agent, 'midreport', file.id, '다른 파일.dat', payload).expect(200, { result: true });
  const before = await client.statObject(bucket, file.path);
  expect(before.size).toBe(payload.length);
  const head = jest.spyOn(storage, 'objectStats').mockReturnValue(async () => null);
  await submit(agent, 'midreport', file.id, 'overwrite.dat', Buffer.alloc(payload.length, 65)).expect(409);
  head.mockRestore();
  expect((await client.statObject(bucket, file.path)).etag).toBe(before.etag);
});

test('Object 재유실·교체·크기 불일치에서도 과거 이력을 표시하고 정상 복구와 구분한다', async () => {
  const file = submitted.oath;
  const beforeStudent = (await student.reload()).toJSON();
  const beforeFile = (await file.reload()).toJSON();
  const log = await models.RecoveryLog.findOne({ where: { StudentFileId: file.id } });
  await client.removeObject(bucket, file.path);
  let detail = await admin.get(`${adminPath}/${user.id}`).expect(200);
  expect(detail.text).toMatch(/미복구<\/td>\s*<td[^>]*>\s*\d{4}-\d\d-\d\d/);
  expect((await log.reload()).recoveryId).toBe(log.recoveryId);
  await client.putObject(bucket, file.path, contents);
  detail = await admin.get(`${adminPath}/${user.id}`).expect(200);
  expect(detail.text).toMatch(/기존 정상<\/td>\s*<td[^>]*>\s*\d{4}-\d\d-\d\d/);
  await client.putObject(bucket, file.path, Buffer.from('partial'));
  const before = await client.statObject(bucket, file.path);
  detail = await admin.get(`${adminPath}/${user.id}`).expect(200);
  expect(detail.text).toContain('크기 불일치');
  const page = await owner.get(studentPath).expect(200);
  expect(page.text).toContain('크기 불일치');
  expect(page.text).not.toContain('class="recovery-upload"');
  await submit(owner, 'oath', file.id).expect(409);
  expect((await client.statObject(bucket, file.path)).etag).toBe(before.etag);
  expect((await student.reload()).toJSON()).toEqual(beforeStudent);
  expect((await file.reload()).toJSON()).toEqual(beforeFile);
});

test('스토리지 업로드 실패 시 임시 파일과 기존 레코드를 보존·정리한다', async () => {
  const file = submitted.presentation;
  await client.removeObject(bucket, file.path);
  const beforeStudent = (await student.reload()).toJSON();
  const beforeFile = (await file.reload()).toJSON();
  const tempPaths = await uploadTempPaths();
  jest.spyOn(storage, 'uploadTempFile').mockRejectedValue(Object.assign(new Error('denied'), { code: 'AccessDenied' }));
  await submit(owner, 'presentation', file.id).expect(503);
  expect(await uploadTempPaths()).toEqual(tempPaths);
  expect((await student.reload()).toJSON()).toEqual(beforeStudent);
  expect((await file.reload()).toJSON()).toEqual(beforeFile);
});

test.each([false, true])(
  '재업로드 Timeout 시 PUT 시작 여부 %s에 맞게 반환하고 임시 파일을 정리한다',
  async (writing) => {
    const recoveryRequest = require('../../../../lib/work-recovery-request');
    const receive = recoveryRequest.upload;
    let activeRequest;
    jest.spyOn(recoveryRequest, 'upload').mockImplementation((req, res, callback) => {
      activeRequest = req;
      receive(req, res, (err) => {
        if (!writing) {
          req.timedout = true;
          req.emit('timeout');
        }
        callback(err);
      });
    });
    const put = jest.spyOn(storage, 'uploadTempFile').mockImplementation(async (...args) => {
      const signal = args[4];
      const aborted = new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
      );
      activeRequest.timedout = true;
      activeRequest.emit('timeout');
      return aborted;
    });
    const tempPaths = await uploadTempPaths();
    const result = await submit(owner, 'presentation', submitted.presentation.id).expect(writing ? 202 : 504);
    expect(result.body).toMatchObject({ result: false, pending: writing });
    for (let attempt = 0; attempt < 50; attempt++) {
      if (JSON.stringify(await uploadTempPaths()) === JSON.stringify(tempPaths)) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await uploadTempPaths()).toEqual(tempPaths);
    expect(put).toHaveBeenCalledTimes(writing ? 1 : 0);
  },
);

test('일반 업로드와 Work 파일 다운로드에서 정상적인 혼합 파일명을 유지한다', async () => {
  const name = 'A 2_중간보고서 #100% (최종).pdf';
  const normal = await createStudentUser(models, student.ProfId, 10, { ids: 'recovery-normal-upload' });
  const agent = await login(normal.user.ids);
  const result = await agent
    .post('/cssys/work/student/system/proc/midreport')
    .attach('midreport', contents, { filename: name, contentType: 'application/pdf' })
    .expect(200);
  expect(result.body.result).toBe(true);
  const file = await models.StudentFile.findByPk((await normal.student.reload()).midreportId);
  expect(file.name).toBe(name);
  expect(file.path.endsWith('-' + name)).toBe(true);
  const link = `/cssys/work/ajax/file/download/midreport/${encodeURIComponent(file.path.split('/').pop())}`;
  expect((await agent.get('/cssys/work/student/system').expect(200)).text).toContain(link);
  const download = await agent.get(link).expect(200);
  expect(download.body).toEqual(contents);
  expect(decodeURIComponent(download.headers['content-disposition'])).toContain(name);
});

test.each([
  [15, 9, 'oath_proposal', 'oath'],
  [17, 10, 'midreport', 'midreport'],
  [19, 11, 'final_etc', 'finalreport'],
])('기존 재업로드 ID %i는 ID 20과 기간이 중복되어도 제출 API가 동작한다', async (id, phase, endpoint, section) => {
  const base = await models.System.findByPk(phase);
  const oldEnd = base.end;
  const legacy = await models.System.findByPk(id);
  const { start, end } = legacy;
  await base.update({ end: new Date(1000) });
  await legacy.update({ start: schedule.start, end: schedule.end, reupload: phase });
  try {
    const legacyStudent = await createStudentUser(models, student.ProfId, phase, { ids: `legacy-${id}` });
    const agent = await login(legacyStudent.user.ids);
    const res = await agent
      .post(`/cssys/work/student/system/proc/${endpoint}`)
      .attach(section, contents, { filename: `${section}.pdf`, contentType: 'application/pdf' })
      .expect(200);
    expect(res.body.result).toBe(true);
    expect((await legacyStudent.student.reload())[`${section}Id`]).toBeGreaterThan(1);
  } finally {
    await legacy.update({ start, end, reupload: null });
    await base.update({ end: oldEnd });
  }
});
