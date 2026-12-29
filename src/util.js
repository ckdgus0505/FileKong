'use strict';

function typeOf(mode) {
  switch (mode & 0o170000) {
    case 0o040000: return 'dir';
    case 0o100000: return 'file';
    case 0o120000: return 'link';
    default: return 'other';
  }
}

class AppError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}

/** 상대 서버가 보낸 이름이 대상 폴더 밖을 가리키지 못하게 막는다. */
function assertSafeName(name, targetPath) {
  const bad = !name || name === '.' || name === '..' || name.includes('/') || name.includes('\0')
    || (targetPath && targetPath.sep === '\\' && /[\\:]/.test(name));
  if (bad) throw new AppError('BAD_NAME', `사용할 수 없는 이름입니다: ${JSON.stringify(name)}`);
  return name;
}

/** items를 최대 n개씩 동시에 처리한다. */
async function eachLimit(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]);
  }));
}

module.exports = { typeOf, AppError, assertSafeName, eachLimit };
