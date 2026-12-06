const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { finished } = require('stream/promises');
const multer = require('multer');
const timeout = require('connect-timeout');
const storage = require('./minio_storage');

const normalTimeout = timeout('30s');
const recoveryTimeout = timeout('3m', { respond: false });
const pendingText = '처리 결과를 확정할 수 없습니다. 새로고침하여 파일 상태를 확인해 주세요.';

function requestTimeout(req, res, next) {
  if (req.method !== 'POST' || !/^\/cssys\/work\/student\/recovery\/[^/]+\/[^/]+\/?$/i.test(req.path)) {
    return normalTimeout(req, res, next);
  }
  const controller = new AbortController();
  req.recoverySignal = controller.signal;
  req.once('aborted', () => controller.abort());
  res.once('close', () => {
    if (!res.writableFinished) controller.abort();
  });
  req.once('timeout', () => {
    controller.abort();
    if (res.headersSent) return;
    const pending = !!req.recoveryWriting;
    res.status(pending ? 202 : 504).send({
      result: false,
      pending,
      text: pending ? pendingText : '요청 시간이 초과되었습니다. 다시 시도해 주세요.',
    });
  });
  recoveryTimeout(req, res, next);
}

// Only recovery uploads need cancellation while the multipart body is still arriving.
const upload = multer({
  limits: { fileSize: 1024 * 1024 * 100 },
  storage: {
    async _handleFile(req, file, callback) {
      const tempPath = path.join('webdata_tmp', randomUUID());
      const output = fs.createWriteStream(tempPath);
      const abort = () => {
        file.stream.unpipe(output);
        file.stream.resume();
        output.destroy(req.recoverySignal.reason);
      };
      const fail = (err) => output.destroy(err);
      file.stream.once('error', fail);
      file.stream.pipe(output);
      req.recoverySignal.addEventListener('abort', abort, { once: true });
      if (req.recoverySignal.aborted) abort();
      try {
        await finished(output);
        callback(null, { path: tempPath, size: output.bytesWritten });
      } catch (err) {
        await storage.discardTempFile(tempPath);
        callback(err);
      } finally {
        file.stream.removeListener('error', fail);
        req.recoverySignal.removeEventListener('abort', abort);
      }
    },
    _removeFile(_req, file, callback) {
      storage.discardTempFile(file.path).then(() => callback(null), callback);
    },
  },
}).single('upload');

module.exports = { requestTimeout, upload, pendingText };
