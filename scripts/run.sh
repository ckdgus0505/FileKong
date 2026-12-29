#!/bin/bash
# 사용법: scripts/run.sh start | test | dist
# 이 폴더는 클라우드 동기화 폴더라서 node_modules와 빌드 작업은 캐시 폴더에서 한다.
set -euo pipefail
SRC="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${FILEKONG_WORK:-$HOME/Library/Caches/filekong-build}"
mkdir -p "$WORK"
rsync -a --delete --exclude node_modules --exclude dist --exclude .git --exclude .install-stamp "$SRC/" "$WORK/"
cd "$WORK"
if [ ! -d node_modules ] || ! cmp -s package.json .install-stamp; then
  npm install --no-audit --no-fund
  cp package.json .install-stamp
  cp package-lock.json "$SRC/package-lock.json"
fi
npm run "${1:-start}"
if [ "${1:-start}" = dist ]; then
  mkdir -p "$SRC/dist"
  # 예전 버전 dmg는 마운트되어 있을 수 있으므로 이번 버전만 복사한다
  cp dist/*-"$(node -p "require('./package.json').version")"-*.dmg "$SRC/dist/"
  echo "설치 파일: $SRC/dist"
fi
