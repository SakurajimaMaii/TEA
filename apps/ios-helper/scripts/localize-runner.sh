#!/usr/bin/env bash
set -euo pipefail

# Injects localized InfoPlist.strings (en, zh-Hans, zh-Hant) and display-name keys
# into the outer XCTRunner wrapper bundle (TeaHelperUITests-Runner.app).
#
# Apple's USES_XCTRUNNER generates TeaHelperUITests-Runner.app from its XCTRunner
# template using only Runner/Info.plist inside PlugIns/TeaHelperUITests.xctest/.
# SpringBoard reads the outer Runner.app Info.plist and <lang>.lproj/InfoPlist.strings.

if [[ $# -ne 1 || -z "$1" ]]; then
  echo "Usage: $(basename "$0") <path/to/TeaHelperUITests-Runner.app>" >&2
  exit 2
fi

RUNNER_APP="$1"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_HELPER_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
LOC_SRC_DIR="${IOS_HELPER_DIR}/Runner/Localization"
RUNNER_PLIST="${RUNNER_APP}/Info.plist"

if [[ ! -d "${RUNNER_APP}" ]]; then
  echo "error: runner app bundle not found: ${RUNNER_APP}" >&2
  exit 1
fi
if [[ ! -f "${RUNNER_PLIST}" ]]; then
  echo "error: runner Info.plist not found: ${RUNNER_PLIST}" >&2
  exit 1
fi
if [[ ! -d "${LOC_SRC_DIR}" ]]; then
  echo "error: localization source directory not found: ${LOC_SRC_DIR}" >&2
  exit 1
fi

LOCALES=()
shopt -s nullglob
for lproj_dir in "${LOC_SRC_DIR}"/*.lproj; do
  [[ -d "${lproj_dir}" ]] || continue
  src_strings="${lproj_dir}/InfoPlist.strings"
  if [[ ! -f "${src_strings}" ]]; then
    continue
  fi
  plutil -lint "${src_strings}" >/dev/null
  lproj_name="$(basename "${lproj_dir}")"
  locale="${lproj_name%.lproj}"
  dest_dir="${RUNNER_APP}/${lproj_name}"
  mkdir -p "${dest_dir}"
  plutil -convert binary1 -o "${dest_dir}/InfoPlist.strings" "${src_strings}"
  plutil -lint "${dest_dir}/InfoPlist.strings" >/dev/null
  LOCALES+=("${locale}")
done
shopt -u nullglob

if [[ ${#LOCALES[@]} -eq 0 ]]; then
  echo "error: no *.lproj/InfoPlist.strings found under ${LOC_SRC_DIR}" >&2
  exit 1
fi

python3 - "${RUNNER_PLIST}" "${LOCALES[@]}" <<'PY'
import plistlib, sys

plist_path = sys.argv[1]
locales = sorted(set(sys.argv[2:]))

with open(plist_path, "rb") as fh:
    data = plistlib.load(fh)

data["CFBundleDevelopmentRegion"] = "en"
data["CFBundleDisplayName"] = "TEA Helper"
data["LSHasLocalizedDisplayName"] = True
data["CFBundleLocalizations"] = locales

with open(plist_path, "wb") as fh:
    plistlib.dump(data, fh, fmt=plistlib.FMT_BINARY)
PY

plutil -lint "${RUNNER_PLIST}" >/dev/null
