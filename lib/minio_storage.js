const fs = require('fs');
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

function normalizeUploadedFileName(originalName) {
  const input = String(originalName || 'file');
  // Normalize path separators so Windows-style paths (e.g. "C:\\fakepath\\foo.pdf")
  // are handled correctly on POSIX, and strip ASCII control characters.
  const normalizedInput = input.replace(/\\/g, '/').replace(/[\x00-\x1F\x7F]/g, '');
  let rawName = path.basename(normalizedInput) || 'file';

  // Avoid reserved or empty names.
  if (!rawName || rawName === '.' || rawName === '..') {
    rawName = 'file';
  }
  if (/[가-힣]/.test(rawName)) return rawName;

  try {
    const decodedName = Buffer.from(rawName, 'latin1').toString('utf8');
    if (decodedName && !decodedName.includes('\uFFFD') && /[가-힣]/.test(decodedName)) {
      return decodedName;
    }
  } catch (e) {}

  return rawName;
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

function uploadTempFile(tempPath, objectKey, contentType) {
  assertConfigured();
  return new Promise((resolve, reject) => {
    const metaData = contentType ? { 'Content-Type': contentType } : {};
    client.fPutObject(minioConfig.bucket, objectKey, tempPath, metaData, (err) => {
      try {
        fs.unlinkSync(tempPath);
      } catch (e) {}

      if (err) {
        reject(err);
        return;
      }
      resolve(objectKey);
    });
  });
}

function encodeFileName(name) {
  return encodeURIComponent(name || 'download').replace(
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
  normalizeUploadedFileName,
  makeObjectKey,
  uploadTempFile,
  removeStoredFile,
  sendStoredFileToResponse,
};
