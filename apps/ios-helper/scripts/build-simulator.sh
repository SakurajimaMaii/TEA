#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_HELPER_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${IOS_HELPER_DIR}/../.." && pwd)"
PROJECT_PATH="${IOS_HELPER_DIR}/TeaHelper.xcodeproj"
RUNNER_PLIST="${IOS_HELPER_DIR}/Runner/Info.plist"
MCP_PACKAGE_JSON="${REPO_ROOT}/mcp_server/package.json"
SCHEME="TeaHelperUITests"

if ! command -v xcodebuild >/dev/null 2>&1; then
  echo "error: xcodebuild is required (install Xcode on macOS)." >&2
  exit 1
fi

read_default_package_version() {
  if [[ -f "${MCP_PACKAGE_JSON}" ]]; then
    local pkg_ver
    pkg_ver="$(python3 - "${MCP_PACKAGE_JSON}" <<'PY' 2>/dev/null || true
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    ver = json.load(fh).get("version")
if isinstance(ver, str) and ver.strip():
    print(ver.strip())
PY
)"
    if [[ -n "${pkg_ver}" ]]; then
      printf '%s\n' "${pkg_ver}"
      return 0
    fi
  fi
  /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "${RUNNER_PLIST}" 2>/dev/null || echo "0.1.2"
}

HELPER_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "${RUNNER_PLIST}" 2>/dev/null || echo "0.1.2")"
HOST_ARCH="$(uname -m)"
XCODE_RAW="$(xcodebuild -version | awk 'NR==1{ver=$2} NR==2{bld=$NF} END{printf "%s-%s", ver, bld}')"
XCODE_TAG="$(printf '%s' "${XCODE_RAW}" | tr -cs 'A-Za-z0-9._-' '-' | sed 's/^-//; s/-$//')"
XCODE_TAG="${XCODE_TAG:-unknown}"

compute_source_hash() {
  python3 - "${IOS_HELPER_DIR}" <<'PY'
import hashlib, os, sys

root = sys.argv[1]
tracked_dirs = [
    os.path.join(root, "Runner"),
    os.path.join(root, "Packages", "TeaIosCore", "Sources"),
]
tracked_files = [
    os.path.join(root, "Packages", "TeaIosCore", "Package.swift"),
    os.path.join(root, "TeaHelper.xcodeproj", "project.pbxproj"),
    os.path.join(root, "TeaHelper.xcodeproj", "xcshareddata", "xcschemes", "TeaHelperUITests.xcscheme"),
    os.path.join(root, "scripts", "ensure-wda.sh"),
    os.path.join(root, "scripts", "localize-runner.sh"),
]
exts = (".swift", ".h", ".m", ".plist", ".pbxproj", ".strings")

paths = []
for d in tracked_dirs:
    if os.path.isdir(d):
        for dirpath, dirnames, filenames in os.walk(d):
            dirnames.sort()
            for fn in sorted(filenames):
                if fn.endswith(exts):
                    paths.append(os.path.join(dirpath, fn))
for f in tracked_files:
    if os.path.isfile(f):
        paths.append(f)

unique_rel = sorted({os.path.relpath(p, root).replace(os.sep, "/") for p in paths})
h = hashlib.sha256()
for rel in unique_rel:
    h.update(rel.encode("utf-8"))
    h.update(b"\0")
    with open(os.path.join(root, rel), "rb") as fh:
        h.update(fh.read())
    h.update(b"\0")
print(h.hexdigest()[:12])
PY
}

find_xctestrun() {
  local dir="$1"
  [[ -d "${dir}" ]] || return 0
  for entry in "${dir}"/*.xctestrun; do
    if [[ -e "${entry}" ]]; then
      printf '%s\n' "${entry}"
      return 0
    fi
  done
}

# Patches generated .xctestrun:
# - Always sets SystemAttachmentLifetime & UserAttachmentLifetime = keepNever.
# - When mode == "package", also removes standalone WebDriverAgentLib.framework from
#   DependentProductPaths (it is embedded in TeaHelperUITests.xctest/Frameworks/) and
#   adds iPhoneSimulator PrivateFrameworks to DYLD_FRAMEWORK_PATH & DYLD_LIBRARY_PATH
#   so stripped Xcode/XCTest/SwiftTesting runtime frameworks resolve from the host Xcode.
patch_xctestrun() {
  local xctestrun_path="$1"
  local mode="${2:-local}"
  python3 - "${xctestrun_path}" "${mode}" <<'PY'
import plistlib, sys

path = sys.argv[1]
mode = sys.argv[2]
with open(path, "rb") as fh:
    data = plistlib.load(fh)

PUBLIC_FW = "__PLATFORMS__/iPhoneSimulator.platform/Developer/Library/Frameworks"
PRIVATE_FW = "__PLATFORMS__/iPhoneSimulator.platform/Developer/Library/PrivateFrameworks"
USR_LIB = "__PLATFORMS__/iPhoneSimulator.platform/Developer/usr/lib"

def append_colon_path(current, addition):
    parts = [p for p in (current or "").split(":") if p]
    if addition not in parts:
        parts.append(addition)
    return ":".join(parts)

def patch_node(node):
    if isinstance(node, dict):
        if "SystemAttachmentLifetime" in node or "TestBundlePath" in node:
            node["SystemAttachmentLifetime"] = "keepNever"
            node["UserAttachmentLifetime"] = "keepNever"
        if mode == "package":
            dep_paths = node.get("DependentProductPaths")
            if isinstance(dep_paths, list):
                node["DependentProductPaths"] = [
                    p for p in dep_paths
                    if not (isinstance(p, str) and p.endswith("/WebDriverAgentLib.framework"))
                ]
            tev = node.get("TestingEnvironmentVariables")
            if isinstance(tev, dict):
                fw = tev.get("DYLD_FRAMEWORK_PATH", "")
                fw = append_colon_path(fw, PUBLIC_FW)
                fw = append_colon_path(fw, PRIVATE_FW)
                tev["DYLD_FRAMEWORK_PATH"] = fw

                lib = tev.get("DYLD_LIBRARY_PATH", "")
                lib = append_colon_path(lib, USR_LIB)
                lib = append_colon_path(lib, PRIVATE_FW)
                tev["DYLD_LIBRARY_PATH"] = lib
        for value in node.values():
            patch_node(value)
    elif isinstance(node, list):
        for item in node:
            patch_node(item)

patch_node(data)
with open(path, "wb") as fh:
    plistlib.dump(data, fh)
PY
}

print_usage() {
  cat <<EOF
Usage:
  $(basename "$0") [--force]
  $(basename "$0") --package <out-dir> [--version <ver>]

Modes:
  Default (local cache):
    Builds unsigned Release iOS Simulator TeaHelperUITests test products into:
      \${TEA_IOS_HELPER_CACHE_DIR:-~/.TEA/ios-helper/<version>-<arch>-<xcode>-<hash>}

  --package <out-dir> [--version <ver>]:
    Builds universal (arm64 + x86_64) Release iOS Simulator test products in a temporary
    DerivedData directory, strips signatures/dSYMs/headers and Xcode runtime frameworks,
    patches the .xctestrun to resolve simulator XCTest frameworks from the host Xcode, and
    writes:
      <out-dir>/tea-ios-helper-simulator-v<ver>.zip
      <out-dir>/tea-ios-helper-simulator-v<ver>.zip.sha256
    If --version is omitted, reads version from mcp_server/package.json (falling back to
    Runner/Info.plist).
EOF
}

FORCE_REBUILD=0
PACKAGE_OUT_DIR=""
PACKAGE_VERSION=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --force)
      FORCE_REBUILD=1
      shift
      ;;
    --package)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "error: --package requires an output directory path" >&2
        exit 2
      fi
      PACKAGE_OUT_DIR="$2"
      shift 2
      ;;
    --package=*)
      PACKAGE_OUT_DIR="${1#--package=}"
      if [[ -z "${PACKAGE_OUT_DIR}" ]]; then
        echo "error: --package requires an output directory path" >&2
        exit 2
      fi
      shift
      ;;
    --version)
      if [[ $# -lt 2 || -z "$2" ]]; then
        echo "error: --version requires a version string" >&2
        exit 2
      fi
      PACKAGE_VERSION="$2"
      shift 2
      ;;
    --version=*)
      PACKAGE_VERSION="${1#--version=}"
      if [[ -z "${PACKAGE_VERSION}" ]]; then
        echo "error: --version requires a version string" >&2
        exit 2
      fi
      shift
      ;;
    -h|--help)
      print_usage
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -n "${PACKAGE_OUT_DIR}" ]]; then
  if [[ -z "${PACKAGE_VERSION}" ]]; then
    PACKAGE_VERSION="$(read_default_package_version)"
  fi
  if [[ "${PACKAGE_VERSION}" == */* || "${PACKAGE_VERSION}" =~ [[:space:]] ]]; then
    echo "error: invalid --version value: ${PACKAGE_VERSION}" >&2
    exit 2
  fi

  mkdir -p "${PACKAGE_OUT_DIR}"
  PACKAGE_OUT_DIR="$(cd "${PACKAGE_OUT_DIR}" && pwd)"
  ZIP_NAME="tea-ios-helper-simulator-v${PACKAGE_VERSION}.zip"
  ZIP_PATH="${PACKAGE_OUT_DIR}/${ZIP_NAME}"
  SHA_PATH="${ZIP_PATH}.sha256"

  WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tea-ios-sim-package.XXXXXX")"
  cleanup() {
    rm -rf "${WORK_DIR}"
  }
  trap cleanup EXIT

  DERIVED_DATA_DIR="${WORK_DIR}/DerivedData"
  STAGE_DIR="${WORK_DIR}/stage"
  STAGE_PRODUCTS_DIR="${STAGE_DIR}/Build/Products"
  STAGE_SIM_DIR="${STAGE_PRODUCTS_DIR}/Release-iphonesimulator"
  mkdir -p "${STAGE_SIM_DIR}"

  "${SCRIPT_DIR}/ensure-wda.sh"

  echo "Building universal (arm64 x86_64) Release TeaHelperUITests for iOS Simulator package v${PACKAGE_VERSION}..."
  xcodebuild build-for-testing \
    -project "${PROJECT_PATH}" \
    -scheme "${SCHEME}" \
    -configuration Release \
    -sdk iphonesimulator \
    -destination "generic/platform=iOS Simulator" \
    -derivedDataPath "${DERIVED_DATA_DIR}" \
    ARCHS="arm64 x86_64" \
    ONLY_ACTIVE_ARCH=NO \
    CODE_SIGNING_ALLOWED=NO \
    CODE_SIGNING_REQUIRED=NO \
    CODE_SIGN_IDENTITY="" \
    RUN_CLANG_STATIC_ANALYZER=NO

  BUILT_PRODUCTS_DIR="${DERIVED_DATA_DIR}/Build/Products"
  BUILT_SIM_DIR="${BUILT_PRODUCTS_DIR}/Release-iphonesimulator"
  BUILT_XCTESTRUN="$(find_xctestrun "${BUILT_PRODUCTS_DIR}")"
  if [[ -z "${BUILT_XCTESTRUN}" ]]; then
    echo "error: build succeeded but no .xctestrun found under ${BUILT_PRODUCTS_DIR}" >&2
    exit 1
  fi
  if [[ ! -d "${BUILT_SIM_DIR}/TeaHelperUITests-Runner.app" ]]; then
    echo "error: missing TeaHelperUITests-Runner.app under ${BUILT_SIM_DIR}" >&2
    exit 1
  fi

  STAGED_XCTESTRUN="${STAGE_PRODUCTS_DIR}/TeaHelperUITests_iphonesimulator.xctestrun"
  cp "${BUILT_XCTESTRUN}" "${STAGED_XCTESTRUN}"
  cp -R "${BUILT_SIM_DIR}/TeaHelperUITests-Runner.app" "${STAGE_SIM_DIR}/TeaHelperUITests-Runner.app"

  RUNNER_APP="${STAGE_SIM_DIR}/TeaHelperUITests-Runner.app"
  XCTEST_DIR="${RUNNER_APP}/PlugIns/TeaHelperUITests.xctest"
  WDA_FW="${XCTEST_DIR}/Frameworks/WebDriverAgentLib.framework"

  # Strip Xcode/XCTest/SwiftTesting runtime frameworks so the user's host Xcode supplies
  # its matching simulator runtime frameworks via DYLD_FRAMEWORK_PATH / DYLD_LIBRARY_PATH.
  shopt -s nullglob
  rm -rf \
    "${RUNNER_APP}"/Frameworks/XC*.framework \
    "${RUNNER_APP}"/Frameworks/Testing.framework \
    "${RUNNER_APP}"/Frameworks/_Testing_Foundation.framework \
    "${RUNNER_APP}"/Frameworks/libXCTestSwiftSupport.dylib \
    "${XCTEST_DIR}"/Frameworks/XC*.framework \
    "${XCTEST_DIR}"/Frameworks/Testing.framework \
    "${XCTEST_DIR}"/Frameworks/_Testing_Foundation.framework \
    "${XCTEST_DIR}"/Frameworks/libXCTestSwiftSupport.dylib
  shopt -u nullglob

  # Strip signatures, dSYMs, and embedded WDA headers/modules.
  find "${STAGE_SIM_DIR}" -name "_CodeSignature" -exec rm -rf {} +
  find "${STAGE_SIM_DIR}" -name "*.dSYM" -exec rm -rf {} +
  rm -rf "${WDA_FW}/Headers" "${WDA_FW}/PrivateHeaders" "${WDA_FW}/Modules"

  # Strip local/debug symbols from embedded WebDriverAgentLib while preserving global/ObjC symbols.
  WDA_BIN="${WDA_FW}/WebDriverAgentLib"
  if [[ ! -f "${WDA_BIN}" ]]; then
    echo "error: missing embedded WebDriverAgentLib.framework binary at ${WDA_BIN}" >&2
    exit 1
  fi
  strip -x "${WDA_BIN}"

  "${SCRIPT_DIR}/localize-runner.sh" "${RUNNER_APP}"

  patch_xctestrun "${STAGED_XCTESTRUN}" "package"
  plutil -lint "${STAGED_XCTESTRUN}" >/dev/null

  # Integrity assertions
  RUNNER_BIN="${RUNNER_APP}/TeaHelperUITests-Runner"
  RUNNER_OUTER_PLIST="${RUNNER_APP}/Info.plist"
  XCTEST_BIN="${XCTEST_DIR}/TeaHelperUITests"
  XCTEST_PLIST="${XCTEST_DIR}/Info.plist"

  for req_file in \
    "${RUNNER_BIN}" \
    "${RUNNER_OUTER_PLIST}" \
    "${RUNNER_APP}/en.lproj/InfoPlist.strings" \
    "${RUNNER_APP}/zh-Hans.lproj/InfoPlist.strings" \
    "${RUNNER_APP}/zh-Hant.lproj/InfoPlist.strings" \
    "${XCTEST_BIN}" \
    "${XCTEST_PLIST}" \
    "${WDA_BIN}"; do
    if [[ ! -f "${req_file}" ]]; then
      echo "error: missing required packaged artifact: ${req_file}" >&2
      exit 1
    fi
  done

  for bin in "${RUNNER_BIN}" "${XCTEST_BIN}" "${WDA_BIN}"; do
    lipo_archs="$(lipo -archs "${bin}")"
    if [[ " ${lipo_archs} " != *" arm64 "* || " ${lipo_archs} " != *" x86_64 "* ]]; then
      echo "error: expected universal (arm64 + x86_64) binary for ${bin}, got: ${lipo_archs}" >&2
      exit 1
    fi
  done

  if ! otool -L "${XCTEST_BIN}" | grep -q "WebDriverAgentLib.framework/WebDriverAgentLib"; then
    echo "error: ${XCTEST_BIN} does not link WebDriverAgentLib.framework" >&2
    exit 1
  fi

  principal_class="$(/usr/libexec/PlistBuddy -c 'Print :NSPrincipalClass' "${XCTEST_PLIST}" 2>/dev/null || true)"
  if [[ "${principal_class}" != "TeaHelperUITests" ]]; then
    echo "error: expected NSPrincipalClass == TeaHelperUITests in ${XCTEST_PLIST}, got: '${principal_class}'" >&2
    exit 1
  fi

  leftovers="$(find "${STAGE_SIM_DIR}" \( \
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

  rm -f "${ZIP_PATH}" "${SHA_PATH}"
  (cd "${STAGE_DIR}" && zip -qr -y -9 "${ZIP_PATH}" Build)
  (cd "${PACKAGE_OUT_DIR}" && shasum -a 256 "${ZIP_NAME}" > "${SHA_PATH}")
  (cd "${PACKAGE_OUT_DIR}" && shasum -a 256 -c "${ZIP_NAME}.sha256" >/dev/null)

  echo "Packaged iOS Simulator helper: ${ZIP_PATH} ($(du -h "${ZIP_PATH}" | awk '{print $1}'))"
  cat "${SHA_PATH}"
  exit 0
fi

SOURCE_HASH="$(compute_source_hash)"
DEFAULT_CACHE_DIR="${HOME}/.TEA/ios-helper/${HELPER_VERSION}-${HOST_ARCH}-${XCODE_TAG}-${SOURCE_HASH}"
CACHE_DIR="${TEA_IOS_HELPER_CACHE_DIR:-${DEFAULT_CACHE_DIR}}"
PRODUCTS_DIR="${CACHE_DIR}/Build/Products"

existing_xctestrun="$(find_xctestrun "${PRODUCTS_DIR}")"
if [[ "${FORCE_REBUILD}" -eq 0 && -n "${existing_xctestrun}" ]]; then
  echo "Using cached iOS helper build: ${existing_xctestrun}"
  exit 0
fi

mkdir -p "${CACHE_DIR}"

if [[ "${FORCE_REBUILD}" -eq 1 && -d "${PRODUCTS_DIR}" ]]; then
  rm -f "${PRODUCTS_DIR}"/*.xctestrun
fi

"${SCRIPT_DIR}/ensure-wda.sh"

echo "Building Release TeaHelperUITests for iOS Simulator -> ${CACHE_DIR}"
xcodebuild build-for-testing \
  -project "${PROJECT_PATH}" \
  -scheme "${SCHEME}" \
  -configuration Release \
  -sdk iphonesimulator \
  -destination "generic/platform=iOS Simulator" \
  -derivedDataPath "${CACHE_DIR}" \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  RUN_CLANG_STATIC_ANALYZER=NO

built_xctestrun="$(find_xctestrun "${PRODUCTS_DIR}")"
if [[ -z "${built_xctestrun}" ]]; then
  echo "error: build succeeded but no .xctestrun found under ${PRODUCTS_DIR}" >&2
  exit 1
fi

patch_xctestrun "${built_xctestrun}" "local"

RUNNER_APP="${PRODUCTS_DIR}/Release-iphonesimulator/TeaHelperUITests-Runner.app"
"${SCRIPT_DIR}/localize-runner.sh" "${RUNNER_APP}"

WDA_FW="${RUNNER_APP}/PlugIns/TeaHelperUITests.xctest/Frameworks/WebDriverAgentLib.framework"
XCTEST_BIN="${RUNNER_APP}/PlugIns/TeaHelperUITests.xctest/TeaHelperUITests"
if [[ ! -f "${WDA_FW}/WebDriverAgentLib" ]]; then
  echo "error: missing embedded WebDriverAgentLib.framework at ${WDA_FW}" >&2
  exit 1
fi
if ! otool -L "${XCTEST_BIN}" | grep -q "WebDriverAgentLib.framework/WebDriverAgentLib"; then
  echo "error: TeaHelperUITests binary does not link WebDriverAgentLib.framework" >&2
  exit 1
fi

echo "Built iOS helper bundle: ${built_xctestrun}"
