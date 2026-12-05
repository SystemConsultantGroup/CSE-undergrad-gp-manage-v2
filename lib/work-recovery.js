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

async function inspect(rows) {
  const files = rows.flatMap(({ files }) => files);
  const stats = new Map(files.map(({ file }) => [file.path, null]));
  const paths = stats.keys();
  const stat = storage.objectStats();
  await Promise.all(
    Array.from({ length: Math.min(stats.size, 16) }, async () => {
      for (const path of paths) {
        try {
          stats.set(path, await stat(path));
        } catch {
          stats.set(path, undefined);
        }
      }
    }),
  );

  const restored = new Set();
  for (const row of files) {
    const object = stats.get(row.file.path);
    row.name = storage.decodeFileName(row.file.name);
    const size = row.file.size;
    if (size >= 1024 ** 2) row.sizeText = `${(size / 1024 ** 2).toFixed(1)} MB`;
    else if (size >= 1024) row.sizeText = `${(size / 1024).toFixed(1)} KB`;
    else row.sizeText = `${size} B`;
    row.time = localTime(row.file.time).format('YYYY-MM-DD HH:mm:ss');
    row.recoveryId = object?.metaData?.['cssys-recovery-id'];
    if (row.recoveryId && object.metaData['cssys-recovery-file'] === String(row.file.id)) {
      row.status = 'recovered';
      row.recoveryTime = object.lastModified;
      restored.add(row.file.id);
    } else if (object === undefined) row.status = 'error';
    else row.status = object === null ? 'missing' : 'existing';
  }
  if (!restored.size) return;

  // Object metadata stays authoritative if the DB write failed or the object was replaced later.
  let logs;
  try {
    logs = await models.RecoveryLog.findAll({ where: { StudentFileId: [...restored] } });
  } catch (err) {
    console.error('Recovery log lookup failed:', err.name);
    logs = [];
  }
  const byId = new Map(logs.map((log) => [log.StudentFileId, log]));
  for (const row of files) {
    if (row.status !== 'recovered') continue;
    const log = byId.get(row.file.id);
    const time = log?.recoveryId === row.recoveryId ? log.time : row.recoveryTime;
    row.recoveryTime = time ? localTime(time).format('YYYY-MM-DD HH:mm:ss') : '';
  }
}

function counts(files) {
  const result = { total: 0, existing: 0, recovered: 0, missing: 0, error: 0 };
  const unique = new Map(files.map((row) => [row.file.id, row.status]));
  result.total = unique.size;
  for (const status of unique.values()) result[status]++;
  return result;
}

async function restore(row, upload, userId, ip, canUpload) {
  const { file, section } = row;
  if (!upload || upload.size !== file.size || normalizeMime(upload.mimetype) !== normalizeMime(file.type)) {
    return { status: 400, text: '기존 파일과 파일 형식(MIME Type) 및 크기(Byte)가 같아야 합니다.' };
  }
  if (await storage.objectStats()(file.path)) return { status: 409, text: '이미 파일이 존재합니다.' };
  if (!(await canUpload())) return { status: 404, text: '자료 재업로드 기간이 아닙니다.' };

  const recoveryId = randomUUID();
  await storage.uploadTempFile(upload.path, file.path, file.type, {
    'x-amz-meta-cssys-recovery-id': recoveryId,
    'x-amz-meta-cssys-recovery-file': String(file.id),
    'x-amz-meta-cssys-recovery-user': String(userId),
    'x-amz-meta-cssys-recovery-section': section,
  });
  try {
    await models.RecoveryLog.upsert({
      UserId: userId,
      StudentFileId: file.id,
      section,
      recoveryId,
      time: new Date(),
      ip,
    });
  } catch (err) {
    // Don't delete a restored object to compensate for a DB failure.
    console.error('Recovery log write failed (file %d, %s): %s', file.id, recoveryId, err.name);
  }
  return { status: 200 };
}

module.exports = { scheduleId, sections, localTime, parseDay, isOpen, targets, inspect, counts, restore };
