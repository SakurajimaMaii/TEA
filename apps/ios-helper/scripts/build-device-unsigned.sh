#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_HELPER_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
PROJECT_PATH="${IOS_HELPER_DIR}/TeaHelper.xcodeproj"
SCHEME="TeaHelperUITests"

if ! command -v xcodebuild >/dev/null 2>&1; then
  echo "error: xcodebuild is required (install Xcode on macOS)." >&2
  exit 1
fi

OUTPUT_DIR="${IOS_HELPER_DIR}/build/device"
FORCE_REBUILD=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --output)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "error: --output requires a directory path" >&2
        exit 2
      fi
      OUTPUT_DIR="$2"
      shift 2
      ;;
    --force)
      FORCE_REBUILD=1
      shift
      ;;
    -h|--help)
      echo "Usage: $(basename "$0") [--output <dir>] [--force]"
      echo "Builds unsigned arm64 iOS real-device TeaHelperUITests-Runner.app into:"
      echo "  <output>/TeaHelper-unsigned-arm64.ipa (+ .sha256)"
      echo "Default <output>: ${IOS_HELPER_DIR}/build/device"
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

mkdir -p "${OUTPUT_DIR}"
OUTPUT_DIR="$(cd "${OUTPUT_DIR}" && pwd)"
IPA_NAME="TeaHelper-unsigned-arm64.ipa"
IPA_PATH="${OUTPUT_DIR}/${IPA_NAME}"
SHA_PATH="${IPA_PATH}.sha256"

if [[ "${FORCE_REBUILD}" -eq 0 && -f "${IPA_PATH}" && -f "${SHA_PATH}" ]]; then
  newer_sources="$(find \
    "${IOS_HELPER_DIR}/Runner" \
    "${IOS_HELPER_DIR}/Packages/TeaIosCore/Sources" \
    "${IOS_HELPER_DIR}/Packages/TeaIosCore/Package.swift" \
    "${IOS_HELPER_DIR}/TeaHelper.xcodeproj/project.pbxproj" \
    "${IOS_HELPER_DIR}/TeaHelper.xcodeproj/xcshareddata/xcschemes/TeaHelperUITests.xcscheme" \
    "${IOS_HELPER_DIR}/scripts/ensure-wda.sh" \
    "${IOS_HELPER_DIR}/scripts/localize-runner.sh" \
    "${IOS_HELPER_DIR}/scripts/build-device-unsigned.sh" \
    -type f \( -name '*.swift' -o -name '*.h' -o -name '*.m' -o -name '*.plist' -o -name '*.pbxproj' -o -name '*.xcscheme' -o -name '*.sh' -o -name '*.strings' \) \
    -newer "${IPA_PATH}" -print -quit 2>/dev/null || true)"
  if [[ -z "${newer_sources}" ]] && (cd "${OUTPUT_DIR}" && shasum -a 256 -c "${SHA_PATH}" >/dev/null 2>&1); then
    echo "Using existing unsigned device IPA: ${IPA_PATH}"
    exit 0
  fi
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tea-ios-device-build.XXXXXX")"
cleanup() {
  rm -rf "${WORK_DIR}"
}
trap cleanup EXIT

DERIVED_DATA_DIR="${WORK_DIR}/DerivedData"
STAGE_DIR="${WORK_DIR}/stage"
PAYLOAD_DIR="${STAGE_DIR}/Payload"
mkdir -p "${PAYLOAD_DIR}"

"${SCRIPT_DIR}/ensure-wda.sh"

echo "Building unsigned arm64 Release TeaHelperUITests for iphoneos..."
xcodebuild build-for-testing \
  -project "${PROJECT_PATH}" \
  -scheme "${SCHEME}" \
  -configuration Release \
  -sdk iphoneos \
  -destination "generic/platform=iOS" \
  -derivedDataPath "${DERIVED_DATA_DIR}" \
  ARCHS=arm64 \
  ONLY_ACTIVE_ARCH=NO \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  RUN_CLANG_STATIC_ANALYZER=NO

RUNNER_APP_SRC="${DERIVED_DATA_DIR}/Build/Products/Release-iphoneos/TeaHelperUITests-Runner.app"
if [[ ! -d "${RUNNER_APP_SRC}" ]]; then
  echo "error: expected built runner app not found at ${RUNNER_APP_SRC}" >&2
  exit 1
fi

APP_STAGE="${PAYLOAD_DIR}/TeaHelperUITests-Runner.app"
cp -R "${RUNNER_APP_SRC}" "${APP_STAGE}"

# Strip Xcode/XCTest/SwiftTesting runtime frameworks so the device dynamically links its
# matching Developer Disk Image (DDI) frameworks across iOS 17–26+, plus strip signatures/dSYMs.
rm -rf \
  "${APP_STAGE}"/Frameworks/XC*.framework \
  "${APP_STAGE}"/Frameworks/Testing.framework \
  "${APP_STAGE}"/Frameworks/_Testing_Foundation.framework \
  "${APP_STAGE}"/Frameworks/libXCTestSwiftSupport.dylib \
  "${APP_STAGE}"/PlugIns/TeaHelperUITests.xctest/Frameworks/XC*.framework \
  "${APP_STAGE}"/PlugIns/TeaHelperUITests.xctest/Frameworks/Testing.framework \
  "${APP_STAGE}"/PlugIns/TeaHelperUITests.xctest/Frameworks/_Testing_Foundation.framework \
  "${APP_STAGE}"/PlugIns/TeaHelperUITests.xctest/Frameworks/libXCTestSwiftSupport.dylib

find "${APP_STAGE}" -name "_CodeSignature" -exec rm -rf {} +
find "${APP_STAGE}" -name "*.dSYM" -exec rm -rf {} +

"${SCRIPT_DIR}/localize-runner.sh" "${APP_STAGE}"

# Integrity assertions
RUNNER_BIN="${APP_STAGE}/TeaHelperUITests-Runner"
XCTEST_DIR="${APP_STAGE}/PlugIns/TeaHelperUITests.xctest"
XCTEST_BIN="${XCTEST_DIR}/TeaHelperUITests"
XCTEST_PLIST="${XCTEST_DIR}/Info.plist"
WDA_FW="${XCTEST_DIR}/Frameworks/WebDriverAgentLib.framework"
WDA_BIN="${WDA_FW}/WebDriverAgentLib"

for req_file in \
  "${RUNNER_BIN}" \
  "${APP_STAGE}/Info.plist" \
  "${APP_STAGE}/en.lproj/InfoPlist.strings" \
  "${APP_STAGE}/zh-Hans.lproj/InfoPlist.strings" \
  "${APP_STAGE}/zh-Hant.lproj/InfoPlist.strings" \
  "${XCTEST_BIN}" \
  "${XCTEST_PLIST}" \
  "${WDA_BIN}"; do
  if [[ ! -f "${req_file}" ]]; then
    echo "error: missing required artifact at ${req_file}" >&2
    exit 1
  fi
done

for bin in "${RUNNER_BIN}" "${XCTEST_BIN}" "${WDA_BIN}"; do
  lipo_info="$(lipo -info "${bin}")"
  lipo_archs="$(lipo -archs "${bin}" | tr -s ' ' | sed 's/^ //; s/ $//')"
  if [[ "${lipo_archs}" != "arm64" ]]; then
    echo "error: expected pure arm64 architecture for ${bin}, got: ${lipo_info}" >&2
    exit 1
  fi
done

if ! otool -L "${XCTEST_BIN}" | grep -q "WebDriverAgentLib.framework/WebDriverAgentLib"; then
  echo "error: ${XCTEST_BIN} does not link WebDriverAgentLib.framework" >&2
  exit 1
fi

# Ensure headers were stripped from embedded WebDriverAgentLib.framework
rm -rf "${WDA_FW}/Headers" "${WDA_FW}/PrivateHeaders" "${WDA_FW}/Modules"

principal_class="$(/usr/libexec/PlistBuddy -c 'Print :NSPrincipalClass' "${XCTEST_PLIST}" 2>/dev/null || true)"
if [[ "${principal_class}" != "TeaHelperUITests" ]]; then
  echo "error: expected NSPrincipalClass == TeaHelperUITests in ${XCTEST_PLIST}, got: '${principal_class}'" >&2
  exit 1
fi

leftovers="$(find "${APP_STAGE}" \( \
  -name 'XC*.framework' -o \
  -name 'Testing.framework' -o \
  -name '_Testing_Foundation.framework' -o \
  -name 'libXCTestSwiftSupport.dylib' -o \
  -name '_CodeSignature' -o \
  -name '*.dSYM' \
\) -print)"
if [[ -n "${leftovers}" ]]; then
  echo "error: unexpected leftover stripped artifacts found:" >&2
  echo "${leftovers}" >&2
  exit 1
fi

rm -f "${IPA_PATH}" "${SHA_PATH}"
(cd "${STAGE_DIR}" && zip -qr -y "${IPA_PATH}" Payload)
(cd "${OUTPUT_DIR}" && shasum -a 256 "${IPA_NAME}" > "${SHA_PATH}")

echo "Built unsigned device IPA: ${IPA_PATH}"
cat "${SHA_PATH}"
