'use strict';
const { createHash } = require('node:crypto');
const { AppError } = require('./util');

const CHUNK = 32 * 1024; // 모든 SFTP 서버가 받아 주는 크기
const IN_FLIGHT = 64;    // 연결 하나에서 동시에 오가는 조각 수

/**
 * 열려 있는 두 파일 사이에서 [start, end) 구간을 복사한다.
 * onPos는 앞에서부터 빈틈없이 쓰인 위치를 알려 준다. 조각은 순서 없이 끝나므로 이어받기에는 이 값만 쓸 수 있다.
 */
async function copyRange(srcFs, input, dstFs, output, start, end, { signal, onBytes = () => {}, onPos = () => {} } = {}) {
  let next = start;
  let failed = null;
  let mark = start;
  const written = new Set();
  const worker = async () => {
    const buf = Buffer.allocUnsafe(CHUNK);
    while (!failed && next < end) {
      const pos = next;
      const len = Math.min(CHUNK, end - pos);
      next += len;
      try {
        signal?.throwIfAborted();
        let got = 0;
        while (got < len) {
          const n = await srcFs.read(input, buf, got, len - got, pos + got);
          if (!n) throw new AppError('CHANGED', '전송하는 동안 원본 파일이 짧아졌습니다');
          got += n;
        }
        await dstFs.write(output, buf, len, pos);
        onBytes(len);
        written.add(pos);
        while (written.delete(mark)) mark += Math.min(CHUNK, end - mark);
        onPos(mark);
      } catch (e) {
        failed ||= e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(IN_FLIGHT, Math.ceil((end - start) / CHUNK)) }, worker));
  if (failed) throw failed;
  signal?.throwIfAborted();
}

/** 두 파일을 열고 fn을 실행한 뒤 닫는다. 쓰기 파일을 닫을 때 나는 오류(용량 부족 등)는 무시하지 않는다. */
async function withFiles(srcFs, src, dstFs, openOutput, fn) {
  const input = await srcFs.openRead(src);
  try {
    const output = await openOutput();
    try {
      await fn(input, output);
    } catch (e) {
      await dstFs.close(output).catch(() => {});
      throw e;
    }
    try {
      await dstFs.close(output);
    } catch (e) {
      e.lostWrites = true; // 썼다고 답한 내용도 믿을 수 없다
      throw e;
    }
  } finally {
    await srcFs.close(input).catch(() => {});
  }
}

/** 다 받은 임시 파일을 확인하고 제자리로 옮긴다. */
async function finish(dstFs, part, dst, st, existingMode) {
  const got = await dstFs.stat(part);
  if (got.size !== st.size) throw new AppError('SIZE', `받은 크기가 원본과 다릅니다 (${got.size} / ${st.size})`);
  if (existingMode !== null) await dstFs.chmod(part, existingMode & 0o777).catch(() => {});
  await dstFs.utimes(part, st.mtime).catch(() => {});
  await dstFs.replace(part, dst);
}

/** 파일 하나를 통째로 복사한다. 임시 파일(part)에 쓴 뒤 이름을 바꾸므로 실패해도 기존 파일은 그대로다. */
async function copyWhole(srcFs, src, dstFs, { part, dst, st, existingMode, verify }, opts) {
  await withFiles(srcFs, src, dstFs, () => dstFs.openWrite(part, st.mode & 0o777),
    (input, output) => copyRange(srcFs, input, dstFs, output, 0, st.size, opts));
  if (verify) await verifySame(srcFs, src, dstFs, part, st.size, opts.signal);
  await finish(dstFs, part, dst, st, existingMode);
}

/** 이미 만들어 둔 임시 파일의 한 구간만 채운다. */
function copyPart(srcFs, src, dstFs, { part, start, end }, opts) {
  return withFiles(srcFs, src, dstFs, () => dstFs.openUpdate(part),
    (input, output) => copyRange(srcFs, input, dstFs, output, start, end, opts));
}

/** 내용을 직접 읽어 SHA-256을 구한다. 서버 파일이면 전부 내려받는 것과 같다. */
async function readHash(fs, p, size, signal) {
  const hash = createHash('sha256');
  const h = await fs.openRead(p);
  try {
    for (let pos = 0; pos < size;) {
      signal?.throwIfAborted();
      const chunks = Array.from({ length: Math.min(IN_FLIGHT, Math.ceil((size - pos) / CHUNK)) }, (_, i) => pos + i * CHUNK);
      const bufs = await Promise.all(chunks.map(async (start) => {
        const buf = Buffer.allocUnsafe(Math.min(CHUNK, size - start));
        for (let got = 0; got < buf.length;) {
          const n = await fs.read(h, buf, got, buf.length - got, start + got);
          if (!n) throw new AppError('CHECKSUM', '확인하는 동안 파일이 짧아졌습니다');
          got += n;
        }
        return buf;
      }));
      for (const b of bufs) { hash.update(b); pos += b.length; }
    }
  } finally {
    await fs.close(h).catch(() => {});
  }
  return hash.digest('hex');
}

/** 두 파일의 내용이 같은지 확인한다. 되도록 각 서버에서 계산하게 해 다시 내려받지 않는다. */
async function verifySame(srcFs, src, dstFs, dst, size, signal) {
  const sides = [[srcFs, src], [dstFs, dst]];
  const quick = await Promise.all(sides.map(([fs, p]) => (fs.isLocal ? null : fs.remoteHash(p, signal))));
  let [a, b] = await Promise.all(sides.map(([fs, p], i) => quick[i] || readHash(fs, p, size, signal)));
  if (a !== b && quick.some(Boolean)) {
    // 셸에서 보이는 경로와 SFTP 경로가 다른 서버가 있으므로, 다르다고 말하기 전에 직접 읽어 본다
    [a, b] = await Promise.all(sides.map(([fs, p]) => readHash(fs, p, size, signal)));
  }
  if (a !== b) throw new AppError('CHECKSUM', '보낸 내용이 원본과 다릅니다 (SHA-256 불일치). 받은 파일은 버렸습니다');
}

module.exports = { verifySame, copyWhole, copyPart, finish };
