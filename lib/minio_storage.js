const fs = require('fs');
const { createHash } = require('crypto');
const path = require('path');
const Minio = require('minio');
const config = require('../config');

const minioConfig = config.minio || {};
const hasMinioConfig =
  !!minioConfig.endPoint && !!minioConfig.accessKey && !!minioConfig.secretKey && !!minioConfig.bucket;

let client = null;

const DEFAULT_REGION = 'us-east-1';

/**
 * 엔드포인트 문자열을 minio Client 옵션으로 변환한다.
 * - endpointValue: "s3.ap-northeast-2.amazonaws.com", "https://host", "http://host:9000" 등
 * - options.port: 명시 포트 (MINIO_PORT). 없으면 URL의 포트, 그것도 없으면 SSL 여부에 따라 443/80
 * - options.useSSL: 명시 SSL 여부 (MINIO_USE_SSL). 없으면 URL 프로토콜로 판단 (스킴 생략 시 https)
 */
function resolveMinioEndpoint(endpointValue, options) {
  const opts = options || {};
  if (!endpointValue) {
    return null;
  }

  const raw = String(endpointValue).trim();
  if (!raw) {
    return null;
  }

  const normalized = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  const url = new URL(normalized);

  const useSSL = typeof opts.useSSL === 'boolean' ? opts.useSSL : url.protocol === 'https:';
  const port = opts.port || (url.port ? Number(url.port) : useSSL ? 443 : 80);

  return {
    endPoint: url.hostname,
    port,
    useSSL,
  };
}

if (hasMinioConfig) {
  const endpoint = resolveMinioEndpoint(minioConfig.endPoint, {
    port: minioConfig.port,
    useSSL: minioConfig.useSSL,
  });
  // region을 Client에 직접 지정하면 GetBucketLocation 사전 조회 없이 해당 리전으로 서명한다.
  // (AWS S3는 버킷 리전과 서명 리전이 다르면 요청이 실패하므로 MINIO_REGION을 버킷 리전에 맞출 것)
  client = new Minio.Client({
    endPoint: endpoint.endPoint,
    port: endpoint.port,
    useSSL: endpoint.useSSL,
    accessKey: minioConfig.accessKey,
    secretKey: minioConfig.secretKey,
    region: minioConfig.region || DEFAULT_REGION,
  });
}

function assertConfigured() {
  if (!client) {
    throw new Error('MinIO is not configured. Check MINIO_* environment variables.');
  }
}

function decodeFileName(name) {
  // Busboy reads unlabelled multipart filename bytes as Latin-1. Only decode lossless UTF-8.
  // shortcut: byte-identical Latin-1 and mojibake are ambiguous without parser charset metadata.
  if (/^[\x00-\xFF]+$/.test(name) && /[\x80-\xFF]/.test(name)) {
    const bytes = Buffer.from(name, 'latin1');
    const decoded = bytes.toString('utf8');
    if (Buffer.from(decoded, 'utf8').equals(bytes)) return decoded;
  }
  return name;
}

function normalizeUploadedFileName(originalName) {
  const input = decodeFileName(String(originalName || 'file'));
  const rawName = path.basename(input.replace(/\\/g, '/').replace(/[\x00-\x1F\x7F]/g, ''));
  return !rawName || rawName === '.' || rawName === '..' ? 'file' : rawName;
}

function makeObjectKey(parts, originalName) {
  const safeParts = (parts || []).filter(Boolean).map((part) =>
    String(part)
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, ''),
  );
  const uploadRoot = String((config.cssys && config.cssys.upload_path) || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  const rawName = normalizeUploadedFileName(originalName);
  const fileName = `${Date.now()}-${rawName}`;
  const keyParts = uploadRoot ? [uploadRoot].concat(safeParts) : safeParts;
  return keyParts.concat([fileName]).join('/');
}

async function discardTempFile(tempPath) {
  try {
    await fs.promises.unlink(tempPath);
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Temporary upload cleanup failed:', err.code);
  }
}

async function uploadTempFile(tempPath, objectKey, contentType, recoveryMetadata, signal) {
  try {
    assertConfigured();
    const metaData = contentType ? { 'Content-Type': contentType } : {};
    if (!recoveryMetadata) {
      await client.fPutObject(minioConfig.bucket, objectKey, tempPath, metaData);
    } else {
      // MinIO SDK 8 does not send the precondition on multipart completion. Force a single PUT.
      signal?.throwIfAborted();
      // Isolate cancellation from the shared client used by existing upload APIs.
      const requestClient = Object.assign(Object.create(client), { reqOptions: { ...client.reqOptions, signal } });
      const { size } = await fs.promises.stat(tempPath);
      let sha256 = '';
      // The SDK requires a payload hash when signing over plain HTTP.
      if (client.enableSHA256) {
        const hash = createHash('sha256');
        for await (const chunk of fs.createReadStream(tempPath, { signal })) hash.update(chunk);
        sha256 = hash.digest('hex');
      }
      signal?.throwIfAborted();
      const stream = fs.createReadStream(tempPath, { signal });
      try {
        const response = await requestClient.makeRequestStreamAsync(
          {
            method: 'PUT',
            bucketName: minioConfig.bucket,
            objectName: objectKey,
            headers: { ...metaData, ...recoveryMetadata, 'If-None-Match': '*', 'Content-Length': size },
          },
          stream,
          sha256,
          [200],
          '',
        );
        response.resume();
      } finally {
        stream.destroy();
      }
    }
    return objectKey;
  } finally {
    await discardTempFile(tempPath);
  }
}

function objectStats() {
  let bucketCheck;
  return async function (objectKey) {
    assertConfigured();
    try {
      return await client.statObject(minioConfig.bucket, objectKey);
    } catch (err) {
      if (err.code === 'NoSuchKey') return null;
      if (err.code === 'NotFound') {
        // A bodyless HEAD 404 can also mean that the bucket does not exist.
        bucketCheck ||= client.bucketExists(minioConfig.bucket);
        if (await bucketCheck) return null;
      }
      throw err;
    }
  };
}

function encodeFileName(name) {
  return encodeURIComponent(decodeFileName(name || 'download')).replace(
    /[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
}

function sendObjectToResponse(objectKey, fileName, contentType, res) {
  assertConfigured();
  return new Promise((resolve, reject) => {
    client.getObject(minioConfig.bucket, objectKey, (err, stream) => {
      if (err) {
        reject(err);
        return;
      }

      const encodedName = encodeFileName(fileName || path.basename(objectKey));
      res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodedName);
      if (contentType) {
        res.setHeader('Content-Type', contentType);
      }

      stream.on('error', reject);
      stream.on('end', resolve);
      stream.pipe(res);
    });
  });
}

function removeObject(objectKey) {
  assertConfigured();
  return new Promise((resolve, reject) => {
    client.removeObject(minioConfig.bucket, objectKey, (err) => {
      if (err && err.code !== 'NoSuchKey') {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

function isLocalStaticPath() {
  return false;
}

function removeStoredFile(storedPath) {
  if (!storedPath) {
    return Promise.resolve();
  }

  if (isLocalStaticPath(storedPath)) {
    return new Promise((resolve, reject) => {
      fs.unlink(storedPath, (err) => {
        if (err && err.code !== 'ENOENT') {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }

  return removeObject(storedPath);
}

function sendStoredFileToResponse(storedPath, fileName, contentType, res) {
  if (!storedPath) {
    return Promise.reject(new Error('stored path is empty'));
  }

  if (isLocalStaticPath(storedPath)) {
    return new Promise((resolve, reject) => {
      const encodedName = encodeFileName(fileName || path.basename(storedPath));
      res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodedName);
      if (contentType) {
        res.setHeader('Content-Type', contentType);
      }

      const readStream = fs.createReadStream(storedPath);
      readStream.on('error', reject);
      readStream.on('end', resolve);
      readStream.pipe(res);
    });
  }

  return sendObjectToResponse(storedPath, fileName, contentType, res);
}

module.exports = {
  resolveMinioEndpoint,
  decodeFileName,
  normalizeUploadedFileName,
  makeObjectKey,
  uploadTempFile,
  discardTempFile,
  objectStats,
  removeStoredFile,
  sendStoredFileToResponse,
};
