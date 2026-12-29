'use strict';
const { copyWhole, copyPart, verifySame } = require('./copy');

const RUN = {
  whole: copyWhole,
  part: copyPart,
  verify: (srcFs, src, dstFs, { part, st }, { signal }) => verifySame(srcFs, src, dstFs, part, st.size, signal),
};

/** 전송 요청 하나를 실행한다. 진행 상황은 100ms마다 progress(늘어난 바이트, 빈틈없이 쓴 위치)로 알린다. */
async function runOp(m, srcFs, dstFs, { signal, progress }) {
  let bytes = 0;
  let pos;
  const flush = () => { if (bytes) { progress(bytes, pos); bytes = 0; } };
  const timer = setInterval(flush, 100);
  try {
    await RUN[m.op](srcFs, m.src, dstFs, m, { signal, onBytes: (n) => { bytes += n; }, onPos: (p) => { pos = p; } });
  } catch (e) {
    flush();
    if (e.lostWrites && pos !== undefined) progress(0, m.start);
    throw e;
  } finally {
    clearInterval(timer);
    flush();
  }
}

module.exports = { runOp };
