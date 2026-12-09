const { randomUUID } = require('crypto');
const moment = require('moment-timezone');
const { Op } = require('sequelize');
const { db } = require('../config');
const models = require('../models/cssys_work');
const storage = require('./minio_storage');

const scheduleId = 20;
const sections = {
  oath: '서약서',
  proposal: '제안서/연구논문작품신청서',
  midreport: '중간보고서',
  finalreport: '최종보고서',
  paperwork: '논문/작품',
  presentation: '교내 발표자료',
  conference: '학회 발표증빙자료',
};

function localTime(value) {
  return moment.tz.zone(db.timezone) ? moment.tz(value, db.timezone) : moment.utc(value).utcOffset(db.timezone);
}

function parseDay(value) {
  const format = 'YYYY-MM-DD';
  return moment.tz.zone(db.timezone)
    ? moment.tz(value, format, true, db.timezone)
    : moment.parseZone(`${value}${db.timezone}`, format + 'Z', true);
}

function isOpen(schedule, now = new Date()) {
  return !!schedule && schedule.start <= now && now <= schedule.end;
}

function normalizeMime(type) {
  const mime = String(type || '')
    .split(';', 1)[0]
    .trim()
    .toLowerCase();
  return /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(mime) ? mime : '';
}

async function targets(schedule, userId, onlySection) {
  if (!schedule?.createdAt) return [];
  const cutoff = localTime(schedule.createdAt).startOf('year').toDate();
  if (!Number.isFinite(+cutoff)) return [];
  const keys = onlySection ? [onlySection] : Object.keys(sections);
  const users = await models.User.findAll({
    attributes: ['id', 'ids', 'name'],
    where: userId === undefined ? { type: 2 } : { type: 2, id: userId },
    include: [
      {
        model: models.Student,
        required: true,
        attributes: ['id'],
        include: keys.map((as) => ({
          model: models.StudentFile,
          as,
          required: false,
          where: { id: { [Op.ne]: 1 }, createdAt: { [Op.gte]: cutoff } },
        })),
      },
    ],
    order: [['ids', 'ASC']],
  });
  return users.flatMap((user) => {
    const files = keys.flatMap((section) => {
      const file = user.Student[section];
      if (
        !file ||
        file.id === 1 ||
        (file.UserId != null && file.UserId !== user.id) ||
        !file.name?.trim() ||
        !file.path?.trim() ||
        !normalizeMime(file.type) ||
        !Number.isSafeInteger(file.size) ||
        file.size < 0 ||
        !file.time ||
        !Number.isFinite(+new Date(file.time))
      ) {
        return [];
      }
      return [{ section, label: sections[section], file }];
    });
    return files.length ? [{ user, files }] : [];
  });
}

const objectChecks = new Map();
let activeChecks = 0;
const waitingChecks = [];

async function checkObject(path, stat, cached) {
  const previous = objectChecks.get(path);
  if (previous && (previous.pending || (cached && previous.expires > Date.now()))) return previous.promise;
  const entry = { pending: true };
  entry.promise = (async () => {
    if (activeChecks >= 16) await new Promise((resolve) => waitingChecks.push(resolve));
    else activeChecks++;
    try {
      return await stat(path);
    } finally {
      if (waitingChecks.length) waitingChecks.shift()();
      else activeChecks--;
    }
  })();
  objectChecks.set(path, entry);
  try {
    const object = await entry.promise;
    entry.expires = Date.now() + 15_000;
    return object;
  } catch (err) {
    if (objectChecks.get(path) === entry) objectChecks.delete(path);
    throw err;
  } finally {
    entry.pending = false;
    // Bound the process-local cache; pending requests remain shared until they settle.
    for (const [key, value] of objectChecks) {
      if (objectChecks.size <= 10_000) break;
      if (!value.pending) objectChecks.delete(key);
    }
  }
}

async function inspect(rows, { cached = false } = {}) {
  const files = rows.flatMap(({ files }) => files);
  if (!files.length) return;
  const stats = new Map(files.map(({ file }) => [file.path, undefined]));
  const paths = stats.keys();
  const stat = storage.objectStats();
  const checks = Promise.all(
    Array.from({ length: Math.min(stats.size, 16) }, async () => {
      for (const path of paths) {
        try {
          stats.set(path, await checkObject(path, stat, cached));
        } catch {
          stats.set(path, undefined);
        }
      }
    }),
  );
  let timer;
  // Unfinished checks stay unknown, never missing; background workers warm the short-lived cache.
  await Promise.race([checks, new Promise((resolve) => (timer = setTimeout(resolve, 10_000)))]);
  clearTimeout(timer);

  let logs;
  try {
    logs = await models.RecoveryLog.findAll({
      where: {
        [Op.or]: [
          { StudentFileId: [...new Set(files.map(({ file }) => file.id))] },
          { UserId: rows.map(({ user }) => user.id) },
        ],
      },
    });
  } catch (err) {
    console.error('Recovery log lookup failed:', err.name);
    logs = [];
  }
  const byId = new Map(logs.map((log) => [log.StudentFileId, log]));
  const history = new Map();
  for (const log of logs) {
    const key = `${log.UserId}:${log.section}`;
    if (!history.has(key) || +new Date(log.time) > +new Date(history.get(key))) history.set(key, log.time);
  }
  const repairs = new Map();
  for (const { user, files: userFiles } of rows) {
    for (const row of userFiles) {
      const object = stats.get(row.file.path);
      row.name = storage.decodeFileName(row.file.name);
      const size = row.file.size;
      if (size >= 1024 ** 2) row.sizeText = `${(size / 1024 ** 2).toFixed(1)} MB`;
      else if (size >= 1024) row.sizeText = `${(size / 1024).toFixed(1)} KB`;
      else row.sizeText = `${size} B`;
      row.time = localTime(row.file.time).format('YYYY-MM-DD HH:mm:ss');
      const metadata = object?.metaData || {};
      row.recoveryId = metadata['cssys-recovery-id'];
      const recovered = row.recoveryId && metadata['cssys-recovery-file'] === String(row.file.id);
      if (object === undefined) row.status = 'error';
      else if (object === null) row.status = 'missing';
      else if (object.size !== size) row.status = 'mismatch';
      else row.status = recovered ? 'recovered' : 'existing';

      // History is independent of the current object's existence, size, or metadata.
      const log = byId.get(row.file.id);
      let time = history.get(`${user.id}:${row.section}`) || log?.time;
      if (recovered) {
        const objectTime = metadata['cssys-recovery-time'] || object.lastModified;
        if (!time || +new Date(objectTime) > +new Date(time)) time = objectTime;
        if (
          row.status === 'recovered' &&
          (!log || log.recoveryId !== row.recoveryId) &&
          Number.isFinite(+new Date(objectTime)) &&
          (!log || +new Date(objectTime) > +new Date(log.time))
        ) {
          repairs.set(row.file.id, {
            UserId: user.id,
            StudentFileId: row.file.id,
            section: row.section,
            recoveryId: row.recoveryId,
            time: new Date(objectTime),
            ip: metadata['cssys-recovery-ip'] || '',
          });
        }
      }
      row.recoveryTime = time ? localTime(time).format('YYYY-MM-DD HH:mm:ss') : '';
    }
  }
  try {
    const missing = [...repairs.values()].filter((log) => !byId.has(log.StudentFileId));
    if (missing.length) await models.RecoveryLog.bulkCreate(missing, { ignoreDuplicates: true });
    for (const log of repairs.values()) {
      const previous = byId.get(log.StudentFileId);
      if (previous)
        await models.RecoveryLog.update(log, {
          where: { StudentFileId: log.StudentFileId, recoveryId: previous.recoveryId },
        });
    }
  } catch (err) {
    console.error('Recovery log repair failed:', err.name);
  }
}

function counts(files) {
  const result = { total: 0, existing: 0, recovered: 0, missing: 0, error: 0, mismatch: 0 };
  const unique = new Map(files.map((row) => [row.file.id, row.status]));
  result.total = unique.size;
  for (const status of unique.values()) result[status]++;
  return result;
}

async function restore(row, upload, userId, ip, canUpload, signal) {
  const { file, section } = row;
  if (!upload || upload.size !== file.size) {
    console.warn('[RECOVERY_SIZE_MISMATCH]', {
      fileId: file.id,
      section,
      expectedSize: file.size,
      actualSize: upload?.size,
    });
    return { status: 400, text: '기존 파일과 파일 크기(Byte)가 같아야 합니다.' };
  }
  // Client MIME types vary by OS/browser for identical bytes: log only, and keep the stored DB type.
  if (normalizeMime(upload.mimetype) !== normalizeMime(file.type)) {
    console.warn('[RECOVERY_MIME_MISMATCH]', {
      fileId: file.id,
      section,
      expectedMime: file.type,
      actualMime: upload.mimetype,
    });
  }
  if (await storage.objectStats()(file.path)) return { status: 409, text: '이미 파일이 존재합니다.' };
  if (!(await canUpload())) return { status: 404, text: '자료 재업로드 기간이 아닙니다.' };

  const recoveryId = randomUUID();
  const time = new Date();
  objectChecks.delete(file.path);
  try {
    await storage.uploadTempFile(
      upload.path,
      file.path,
      file.type,
      {
        'x-amz-meta-cssys-recovery-id': recoveryId,
        'x-amz-meta-cssys-recovery-file': String(file.id),
        'x-amz-meta-cssys-recovery-user': String(userId),
        'x-amz-meta-cssys-recovery-section': section,
        'x-amz-meta-cssys-recovery-time': time.toISOString(),
        'x-amz-meta-cssys-recovery-ip': ip,
      },
      signal,
    );
  } catch (err) {
    if (err.code === 'PreconditionFailed' || err.code === 'ConditionalRequestConflict') throw err;
    // A lost PUT response is not proof of failure: reconcile using this attempt's metadata.
    const object = await storage
      .objectStats()(file.path)
      .catch(() => undefined);
    if (object?.size !== file.size || object.metaData?.['cssys-recovery-id'] !== recoveryId) {
      if (signal?.aborted || !err.code || /^(E[A-Z_]+|ERR_)/.test(err.code)) {
        return { status: 202, text: require('./work-recovery-request').pendingText };
      }
      throw err;
    }
  } finally {
    objectChecks.delete(file.path);
  }
  try {
    await models.RecoveryLog.upsert({
      UserId: userId,
      StudentFileId: file.id,
      section,
      recoveryId,
      time,
      ip,
    });
  } catch (err) {
    // Don't delete a restored object to compensate for a DB failure.
    console.error('Recovery log write failed (file %d, %s): %s', file.id, recoveryId, err.name);
  }
  return { status: 200 };
}

module.exports = { scheduleId, sections, localTime, parseDay, isOpen, targets, inspect, counts, restore };
