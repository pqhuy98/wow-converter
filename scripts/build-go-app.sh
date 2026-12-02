#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST="${ROOT}/dist-go"

cd "${ROOT}"
[[ -f webui/out/index.html ]] || {
  echo "webui/out is missing; run 'bun run build:linux' from the repository root" >&2
  exit 1
}

mkdir -p "${DIST}"
# Keep the remote CASC cache across releases. It can be several GB and is
# independent of the bundle artifacts rebuilt below.
shopt -s dotglob nullglob
for path in "${DIST}"/*; do
  [[ "${path}" == "${DIST}/.cache" ]] && continue
  rm -rf "${path}"
done

(
  cd golang
  go build -ldflags "-s -w -X github.com/pqhuy98/wow-converter/internal/server/api.buildSHA=$(git rev-parse HEAD)" -o "${DIST}/wow-converter" ./cmd/wow-converter
)

mkdir -p "${DIST}/webui" "${DIST}/bin"
cp -a webui/out "${DIST}/webui/out"
cp -a resources "${DIST}/resources"

[[ -f bin/azerothcore-world.sqlite ]] && cp bin/azerothcore-world.sqlite "${DIST}/bin/"
[[ -d bin/blp-native ]] && cp -a bin/blp-native "${DIST}/bin/"
if [[ -d bin/upscayl ]]; then
  cp -a bin/upscayl "${DIST}/bin/"
  chmod a+x "${DIST}/bin/upscayl/linux/upscayl-bin"
fi

ZIP="${ROOT}/wow-converter.zip"
echo "Creating wow-converter.zip..."
rm -f "${ZIP}"
(cd "${DIST}" && zip -qr "${ZIP}" . -x '.cache/*')

echo "Built ${DIST}/wow-converter"
echo "Built ${ZIP}"
