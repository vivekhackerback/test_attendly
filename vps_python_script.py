#!/usr/bin/env python3

import argparse
import getpass
import ipaddress
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

# ==================================================
# CONFIGURATION
# ==================================================

PROJECT = Path(__file__).resolve().parent
PROJECT_SLUG = re.sub(r"[^a-zA-Z0-9_]+", "_", PROJECT.name).strip("_").lower() or "app"

BRANCH = os.getenv("GIT_BRANCH", "main")
KEYSTORE = PROJECT / "key/my-upload-key.keystore"

AAB_SOURCE = PROJECT / "android/app/build/outputs/bundle/release/app-release.aab"
APK_RELEASE_SOURCE = PROJECT / "android/app/build/outputs/apk/release/app-release.apk"
APK_DEBUG_SOURCE = PROJECT / "android/app/build/outputs/apk/debug/app-debug.apk"
APK_SOURCE = APK_RELEASE_SOURCE  # Kept for backward compatibility

NGINX_DIR = Path(os.getenv("NGINX_DIR", f"/var/www/{PROJECT_SLUG}_apk"))
AAB_DEST = NGINX_DIR / "app-release.aab"
APK_DEST = NGINX_DIR / "app-release.apk"
APK_DEBUG_DEST = NGINX_DIR / "app-debug.apk"

GCP_METADATA_IP_URL = (
    "http://metadata.google.internal/computeMetadata/v1/instance/"
    "network-interfaces/0/access-configs/0/external-ip"
)
IP_CONFIG_FILE = Path.home() / f".{PROJECT_SLUG}_ip_config.json"

SERVER_IP = os.getenv("SERVER_IP", "").strip() or None
AAB_DOWNLOAD_URL = f"http://{SERVER_IP}/app-release.aab" if SERVER_IP else None
APK_DOWNLOAD_URL = f"http://{SERVER_IP}/app-release.apk" if SERVER_IP else None
APK_DEBUG_DOWNLOAD_URL = f"http://{SERVER_IP}/app-debug.apk" if SERVER_IP else None
DOWNLOAD_URL = AAB_DOWNLOAD_URL  # Kept for backward compatibility

BACKUP_DIR = Path.home() / f"{PROJECT_SLUG}_backup"
MIN_FREE_DISK_GB = float(os.getenv("MIN_FREE_DISK_GB", "5.0"))


def get_git_repository():
    env_repo = os.getenv("GIT_REPOSITORY")
    if env_repo:
        return env_repo
    try:
        res = subprocess.run(
            ["git", "remote", "get-url", "origin"],
            cwd=PROJECT,
            capture_output=True,
            text=True,
            check=True,
        )
        if res.stdout.strip():
            return res.stdout.strip()
    except Exception:
        pass
    return "origin"


REPOSITORY = get_git_repository()


# ==================================================
# COMMAND EXECUTOR
# ==================================================

def run(command, cwd=None, env=None):
    cmd_list = list(command) if isinstance(command, (list, tuple)) else [command]

    if sys.platform == "win32" and cmd_list:
        first = str(cmd_list[0])
        if not Path(first).is_absolute():
            resolved = shutil.which(first)
            if resolved:
                cmd_list[0] = resolved

    cmd_str = " ".join(map(str, cmd_list))
    print(f"\n$ {cmd_str}", flush=True)

    try:
        subprocess.run(cmd_list, cwd=cwd, env=env, check=True)
    except subprocess.CalledProcessError as error:
        print("\n" + "!" * 60, file=sys.stderr)
        print("COMMAND EXECUTION FAILED", file=sys.stderr)
        print(f"Failed Command : {cmd_str}", file=sys.stderr)
        print(f"Exit Code      : {error.returncode}", file=sys.stderr)
        if cwd:
            print(f"Working Dir    : {cwd}", file=sys.stderr)
        print("!" * 60, file=sys.stderr)
        sys.exit(error.returncode if error.returncode != 0 else 1)
    except Exception as error:
        print("\n" + "!" * 60, file=sys.stderr)
        print("COMMAND EXECUTION ERROR", file=sys.stderr)
        print(f"Failed Command : {cmd_str}", file=sys.stderr)
        print(f"Error Details  : {error}", file=sys.stderr)
        print("!" * 60, file=sys.stderr)
        sys.exit(1)


# ==================================================
# CLI PARSING & BUILD TARGET SELECTION
# ==================================================

def parse_args():
    parser = argparse.ArgumentParser(
        description="Test Attendly - Automatic Expo Android Prebuild & Deployment"
    )
    parser.add_argument(
        "--target", "-t", "--build-type", "--type",
        dest="target",
        help="Build target: aab, apk, both, apk-unsigned, apk-debug",
    )
    parser.add_argument("--aab", "-aab", action="store_const", const="aab", dest="target_flag")
    parser.add_argument("--apk", "-apk", action="store_const", const="apk", dest="target_flag")
    parser.add_argument("--both", "-both", action="store_const", const="both", dest="target_flag")
    parser.add_argument(
        "--apk-no-key", "--no-key", "-nokey", "--unsigned-apk", "--apk-unsigned",
        action="store_const", const="apk-unsigned", dest="target_flag",
    )
    parser.add_argument(
        "--dev-apk", "--apk-debug", "--debug-apk",
        action="store_const", const="apk-debug", dest="target_flag",
    )
    parser.add_argument(
        "--version-code", "-vc",
        type=int,
        default=None,
        help="Override Android versionCode",
    )
    parser.add_argument(
        "--arch",
        default=os.getenv("ANDROID_ARCH"),
        help="Limit native build ABI (e.g. arm64-v8a) to save time and disk space",
    )
    parser.add_argument(
        "--skip-git",
        action="store_true",
        help="Skip git stash/fetch/pull (build current local working tree)",
    )
    parser.add_argument(
        "--skip-deploy",
        action="store_true",
        help="Skip Nginx deployment and HTTP verification",
    )
    parser.add_argument(
        "--clean-gradle-cache",
        action="store_true",
        help="Clear ~/.gradle/caches before building to reclaim disk space",
    )
    parser.add_argument(
        "positional",
        nargs="*",
        help="Optional positional target (aab/apk/both/apk-unsigned/apk-debug) or versionCode",
    )
    return parser.parse_args()


def normalize_target(raw):
    if not raw:
        return None
    val = raw.strip().lower()
    aliases = {
        "1": "aab",
        "aab": "aab",
        "2": "apk",
        "apk": "apk",
        "3": "both",
        "both": "both",
        "4": "apk-unsigned",
        "apk-unsigned": "apk-unsigned",
        "apk-no-key": "apk-unsigned",
        "no-key": "apk-unsigned",
        "nokey": "apk-unsigned",
        "unsigned": "apk-unsigned",
        "5": "apk-debug",
        "apk-debug": "apk-debug",
        "dev-apk": "apk-debug",
        "debug": "apk-debug",
    }
    return aliases.get(val)


def select_build_target(args=None):
    if args is not None:
        if args.target_flag:
            return args.target_flag
        if args.target:
            normalized = normalize_target(args.target)
            if normalized:
                return normalized
        for pos in args.positional:
            normalized = normalize_target(pos)
            if normalized and not pos.isdigit():
                return normalized

    env_target = os.getenv("BUILD_TARGET") or os.getenv("BUILD_TYPE")
    if env_target:
        normalized = normalize_target(env_target)
        if normalized:
            return normalized

    print("\n" + "=" * 56)
    print("SELECT BUILD TARGET:")
    print("  [1] AAB          - Signed Android App Bundle (Play Store)")
    print("  [2] APK          - Signed Release APK (Release keystore)")
    print("  [3] Both         - Build and deploy both signed AAB & APK")
    print("  [4] APK (No Key) - Release APK without release keystore")
    print("  [5] Dev APK      - Debug Dev-Client APK (BLE testing)")
    print("=" * 56)

    while True:
        try:
            choice = input("Select build target [1/2/3/4/5] (Default: 2 - APK): ").strip()
            if not choice:
                return "apk"
            normalized = normalize_target(choice)
            if normalized:
                return normalized
            print("Invalid choice. Please enter 1, 2, 3, 4, or 5.")
        except (KeyboardInterrupt, EOFError):
            print("\nOperation cancelled by user.")
            sys.exit(0)


# ==================================================
# GOOGLE CLOUD EXTERNAL IP DETECTION
# ==================================================

def is_valid_ipv4(value):
    if not value or not isinstance(value, str):
        return False
    candidate = value.strip()
    try:
        addr = ipaddress.IPv4Address(candidate)
        return not addr.is_unspecified and not addr.is_loopback
    except ipaddress.AddressValueError:
        return False


def load_saved_ip():
    if not IP_CONFIG_FILE.exists():
        return None
    try:
        data = json.loads(IP_CONFIG_FILE.read_text(encoding="utf-8"))
        saved = data.get("external_ip")
        return saved.strip() if is_valid_ipv4(saved) else None
    except Exception:
        return None


def save_ip_config(ip_address):
    if not is_valid_ipv4(ip_address):
        return
    try:
        payload = {"external_ip": ip_address.strip()}
        IP_CONFIG_FILE.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    except Exception as err:
        print(f"  [WARN] Could not save IP config to {IP_CONFIG_FILE}: {err}")


def fetch_gcp_external_ip():
    req = Request(
        GCP_METADATA_IP_URL,
        headers={"Metadata-Flavor": "Google"},
        method="GET",
    )
    try:
        with urlopen(req, timeout=5) as resp:
            raw_ip = resp.read().decode("utf-8").strip()
            if is_valid_ipv4(raw_ip):
                return raw_ip
            print(f"  [WARN] Metadata returned invalid IPv4 address: '{raw_ip}'")
            return None
    except (HTTPError, URLError, TimeoutError, OSError) as err:
        print(f"  [WARN] Google Cloud metadata lookup failed: {err}")
        return None


def check_ip_static_status(ip_address):
    """Checks via gcloud (read-only) whether the IP is a reserved static address."""
    if not is_valid_ipv4(ip_address):
        return "unknown"
    gcloud_bin = shutil.which("gcloud")
    if not gcloud_bin:
        return "unknown"
    try:
        res = subprocess.run(
            [
                gcloud_bin,
                "compute",
                "addresses",
                "list",
                f"--filter=address={ip_address}",
                "--format=value(addressType,status)",
            ],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        output = res.stdout.strip()
        if res.returncode == 0 and output:
            return "static"
        if res.returncode == 0 and not output:
            return "ephemeral"
    except Exception:
        pass
    return "unknown"


def update_download_urls(ip_address):
    global SERVER_IP, AAB_DOWNLOAD_URL, APK_DOWNLOAD_URL, APK_DEBUG_DOWNLOAD_URL, DOWNLOAD_URL
    if is_valid_ipv4(ip_address):
        SERVER_IP = ip_address.strip()
        AAB_DOWNLOAD_URL = f"http://{SERVER_IP}/app-release.aab"
        APK_DOWNLOAD_URL = f"http://{SERVER_IP}/app-release.apk"
        APK_DEBUG_DOWNLOAD_URL = f"http://{SERVER_IP}/app-debug.apk"
        DOWNLOAD_URL = AAB_DOWNLOAD_URL
    else:
        SERVER_IP = None
        AAB_DOWNLOAD_URL = None
        APK_DOWNLOAD_URL = None
        APK_DEBUG_DOWNLOAD_URL = None
        DOWNLOAD_URL = None


def sync_server_ip():
    print("\n" + "=" * 50)
    print("[STAGE: External IP Detection]")
    print("=" * 50)
    print("Detecting Google Cloud external IP...")

    previous_ip = load_saved_ip()
    print(f"Previous IP address       : {previous_ip or 'None (not saved)'}")

    env_ip = os.getenv("SERVER_IP", "").strip()
    detected_ip = None
    if env_ip:
        if is_valid_ipv4(env_ip):
            detected_ip = env_ip
            print("IP source                 : SERVER_IP environment variable")
        else:
            print(f"  [WARN] Ignoring invalid SERVER_IP env var: '{env_ip}'")

    if not detected_ip:
        detected_ip = fetch_gcp_external_ip()

    if detected_ip:
        current_ip = detected_ip
        if previous_ip is None:
            change_status = "Initialized (new IP saved)"
        elif previous_ip != current_ip:
            change_status = f"Changed ({previous_ip} -> {current_ip})"
        else:
            change_status = "Unchanged"
        save_ip_config(current_ip)
    elif previous_ip:
        current_ip = previous_ip
        change_status = "Metadata unavailable; keeping previous valid saved IP"
    else:
        current_ip = None
        change_status = "Unavailable (no valid external IP detected)"

    update_download_urls(current_ip)

    print(f"Current IP address        : {current_ip or 'Unavailable'}")
    print(f"IP change status          : {change_status}")
    print(f"Updated APK download URL  : {APK_DOWNLOAD_URL or 'Unavailable'}")
    print(f"Updated AAB download URL  : {AAB_DOWNLOAD_URL or 'Unavailable'}")

    if current_ip:
        ip_type = check_ip_static_status(current_ip)
        if ip_type == "static":
            print("External IP type          : Static (verified via gcloud)")
        elif ip_type == "ephemeral":
            print("External IP type          : Ephemeral")
            print(
                "  [RECOMMENDATION] This VM uses an ephemeral external IP that changes on VM stop/start.\n"
                "                   Reserve a static external IP in Google Cloud Console (VPC network -> IP addresses)."
            )
        else:
            print("External IP type          : Unverified (could not verify static vs ephemeral)")


# ==================================================
# PRE-FLIGHT DISK & TOOLCHAIN CHECKS
# ==================================================

def check_disk_space(clean_gradle_cache=False):
    print("\n[0/14] Checking available disk space")

    if clean_gradle_cache:
        gradle_cache = Path.home() / ".gradle/caches"
        if gradle_cache.exists():
            print(f"Clearing Gradle cache: {gradle_cache}")
            shutil.rmtree(gradle_cache, ignore_errors=True)

    usage = shutil.disk_usage(PROJECT)
    free_gb = usage.free / (1024 ** 3)
    total_gb = usage.total / (1024 ** 3)
    print(f"  Disk Free : {free_gb:.2f} GB / {total_gb:.2f} GB total")

    if free_gb < MIN_FREE_DISK_GB:
        # Attempt safe cleanup of stale build folders before failing
        for stale in [PROJECT / "android/app/.cxx", PROJECT / "android/app/build", PROJECT / "android/build"]:
            if stale.exists():
                print(f"  Low disk space -> removing stale folder: {stale}")
                shutil.rmtree(stale, ignore_errors=True)
        usage = shutil.disk_usage(PROJECT)
        free_gb = usage.free / (1024 ** 3)
        print(f"  Disk Free after cleanup: {free_gb:.2f} GB")

    if free_gb < MIN_FREE_DISK_GB:
        raise RuntimeError(
            f"Insufficient disk space ({free_gb:.2f} GB free, minimum {MIN_FREE_DISK_GB:.1f} GB required). "
            "Free up space or pass --clean-gradle-cache before running Android Gradle build."
        )


# ==================================================
# SIGNING CREDENTIALS
# ==================================================

def get_signing_credentials():
    print("\n[1/14] Checking signing credentials")

    if not KEYSTORE.exists():
        raise FileNotFoundError(f"Keystore not found: {KEYSTORE}")

    env = os.environ.copy()
    env["KEYSTORE_PATH"] = str(KEYSTORE.resolve().as_posix())
    env["RELEASE_STORE_FILE"] = str(KEYSTORE.resolve().as_posix())
    env["KEYSTORE_PASSWORD"] = os.getenv("KEYSTORE_PASSWORD") or getpass.getpass("Keystore password: ")
    env["KEY_ALIAS"] = os.getenv("KEY_ALIAS") or input("Key alias: ").strip()
    env["KEY_PASSWORD"] = os.getenv("KEY_PASSWORD") or getpass.getpass("Key password: ")

    for key in ["KEYSTORE_PASSWORD", "KEY_ALIAS", "KEY_PASSWORD"]:
        if not env[key]:
            raise ValueError(f"{key} is missing")

    return env


# ==================================================
# BACKUP LOCAL GIT CHANGES
# ==================================================

def backup_local_changes():
    print("\n[2/14] Checking local Git changes")

    result = subprocess.run(
        ["git", "status", "--porcelain"],
        cwd=PROJECT,
        capture_output=True,
        text=True,
        check=True,
    )

    if not result.stdout.strip():
        print("No local changes found.")
        return

    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    for filename in ["app.json", "package.json", "package-lock.json"]:
        source = PROJECT / filename
        if source.exists():
            destination = BACKUP_DIR / filename
            shutil.copy2(source, destination)
            print(f"Backup created: {destination}")

    run(["git", "stash", "push", "-u", "-m", "Automatic backup before Android deployment"], cwd=PROJECT)
    print("Local changes safely stashed.")


# ==================================================
# UPDATE GITHUB REPOSITORY (GIT PULL)
# ==================================================

def update_repository():
    print("\n" + "=" * 50)
    print("[STAGE: Git Pull] [3/14]")
    print("=" * 50)
    print(f"Fetching latest code from {REPOSITORY} (branch: {BRANCH})...")

    run(["git", "fetch", "origin"], cwd=PROJECT)
    run(["git", "pull", "--ff-only", "origin", BRANCH], cwd=PROJECT)
    run(["git", "log", "-1", "--oneline"], cwd=PROJECT)

    print("Git pull completed successfully.")


# ==================================================
# INSTALL DEPENDENCIES
# ==================================================

def install_dependencies():
    print("\n[4/14] Installing Node dependencies")
    run(["npm", "ci"], cwd=PROJECT)


# ==================================================
# CHECK PROJECT CONFIGURATION
# ==================================================

def check_project_config():
    print("\n" + "=" * 50)
    print("[STAGE: Project Configuration Check] [5/14]")
    print("=" * 50)

    app_json_file = PROJECT / "app.json"
    package_json_file = PROJECT / "package.json"

    if not app_json_file.exists():
        raise FileNotFoundError(f"Configuration file missing: {app_json_file}")
    if not package_json_file.exists():
        raise FileNotFoundError(f"Configuration file missing: {package_json_file}")

    with open(app_json_file, "r", encoding="utf-8") as f:
        app_data = json.load(f)
    with open(package_json_file, "r", encoding="utf-8") as f:
        pkg_data = json.load(f)

    expo_cfg = app_data.get("expo", {})
    app_name = expo_cfg.get("name", "Unknown")
    version_name = expo_cfg.get("version", pkg_data.get("version", "Unknown"))
    android_cfg = expo_cfg.get("android", {})
    package_name = android_cfg.get("package", "Unknown")
    version_code = android_cfg.get("versionCode", "Unknown")
    plugins = expo_cfg.get("plugins", [])

    print(f"  App Name     : {app_name}")
    print(f"  Package Name : {package_name}")
    print(f"  Version Name : {version_name}")
    print(f"  Version Code : {version_code}")
    print(f"  Plugins      : {len(plugins)} configured")

    deps = pkg_data.get("dependencies", {})
    for required_dep in ("expo-location", "react-native-ble-plx", "expo-dev-client"):
        if required_dep not in deps:
            print(f"  [WARN] Expected dependency missing in package.json: {required_dep}")
        else:
            print(f"  [OK] Dependency {required_dep}: {deps[required_dep]}")

    return app_name


# ==================================================
# VERIFY KEYSTORE & CERTIFICATE FINGERPRINTS
# ==================================================

def verify_keystore(env):
    print("\n[6/14] Verifying existing release keystore and fingerprints")

    keytool_bin = shutil.which("keytool") or "keytool"
    try:
        result = subprocess.run(
            [
                keytool_bin,
                "-list",
                "-v",
                "-keystore", str(KEYSTORE),
                "-alias", env["KEY_ALIAS"],
                "-storepass", env["KEYSTORE_PASSWORD"],
            ],
            capture_output=True,
            text=True,
            check=True,
        )
        print("\n--- Keystore Certificate Details ---")
        for line in result.stdout.splitlines():
            line_strip = line.strip()
            if any(line_strip.startswith(p) for p in ["Owner:", "Issuer:", "Valid from:", "SHA1:", "SHA256:"]):
                print(f"  {line_strip}")
        print("------------------------------------")
    except subprocess.CalledProcessError as e:
        print(f"[ERROR] Keystore verification failed with alias '{env['KEY_ALIAS']}':", file=sys.stderr)
        if e.stderr:
            print(e.stderr, file=sys.stderr)
        raise


# ==================================================
# SYNC ANDROID VERSION CODE & NAME
# ==================================================

def sync_android_version(forced_code=None):
    print("\n[7/14] Synchronizing Android versionCode and versionName")

    gradle_file = PROJECT / "android/app/build.gradle"
    app_json_file = PROJECT / "app.json"
    package_json_file = PROJECT / "package.json"

    target_code = None
    target_name = None

    if app_json_file.exists():
        with open(app_json_file, "r", encoding="utf-8") as f:
            app_data = json.load(f)
        expo_cfg = app_data.get("expo", {})
        target_name = expo_cfg.get("version")
        target_code = expo_cfg.get("android", {}).get("versionCode")

    if not target_name and package_json_file.exists():
        with open(package_json_file, "r", encoding="utf-8") as f:
            target_name = json.load(f).get("version")

    target_name = target_name or "1.0.0"

    current_gradle_code = None
    if gradle_file.exists():
        match = re.search(r"versionCode\s+(\d+)", gradle_file.read_text(encoding="utf-8"))
        if match:
            current_gradle_code = int(match.group(1))

    env_override = os.getenv("VERSION_CODE")
    if forced_code is None and env_override and env_override.strip().isdigit():
        forced_code = int(env_override.strip())

    if forced_code is not None:
        target_code = forced_code
    else:
        candidates = [c for c in [target_code, current_gradle_code] if c is not None]
        target_code = max(max(candidates) if candidates else 1, 1)

    print(f"Target versionCode : {target_code} (previous in Gradle: {current_gradle_code})")
    print(f"Target versionName : {target_name}")

    if app_json_file.exists():
        with open(app_json_file, "r", encoding="utf-8") as f:
            app_data = json.load(f)
        if "expo" in app_data:
            app_data["expo"]["version"] = target_name
            app_data["expo"].setdefault("android", {})["versionCode"] = target_code
            with open(app_json_file, "w", encoding="utf-8") as f:
                json.dump(app_data, f, indent=2)
                f.write("\n")

    if gradle_file.exists():
        content = gradle_file.read_text(encoding="utf-8")
        new_content = re.sub(r"versionCode\s+\d+", f"versionCode {target_code}", content, count=1)
        new_content = re.sub(r'versionName\s+["\'][^"\']+["\']', f'versionName "{target_name}"', new_content, count=1)
        gradle_file.write_text(new_content, encoding="utf-8")


# ==================================================
# RUN EXPO ANDROID PREBUILD
# ==================================================

def run_android_prebuild():
    print("\n" + "=" * 50)
    print("[STAGE: Android Prebuild] [8/14]")
    print("=" * 50)

    android_dir = PROJECT / "android"
    if android_dir.exists():
        print(f"Cleaning existing Android native folder: {android_dir}")
        shutil.rmtree(android_dir, ignore_errors=True)

    prebuild_env = os.environ.copy()
    prebuild_env["CI"] = "1"
    prebuild_env["EXPO_NO_TELEMETRY"] = "1"

    run(["npx", "expo", "prebuild", "--platform", "android", "--clean"], cwd=PROJECT, env=prebuild_env)
    print("Android prebuild completed successfully.")


# ==================================================
# VERIFY GENERATED ANDROID PROJECT & MANIFEST
# ==================================================

def verify_android_project():
    print("\n" + "=" * 50)
    print("[STAGE: Android Folder & Manifest Verification] [9/14]")
    print("=" * 50)

    android_dir = PROJECT / "android"
    if not android_dir.is_dir():
        raise FileNotFoundError(f"Android folder missing: {android_dir}")

    essential_files = [
        android_dir / "build.gradle",
        android_dir / "app" / "build.gradle",
        android_dir / "app" / "src" / "main" / "AndroidManifest.xml",
        android_dir / "settings.gradle",
        android_dir / "gradle.properties",
        android_dir / "gradlew",
    ]

    for file_path in essential_files:
        if not file_path.exists() or file_path.stat().st_size == 0:
            raise FileNotFoundError(f"Essential Android file missing or empty: {file_path}")
        print(f"  [OK] Verified: {file_path.relative_to(PROJECT)}")

    # Verify required BLE & GPS permissions in generated AndroidManifest.xml
    manifest_text = (android_dir / "app/src/main/AndroidManifest.xml").read_text(encoding="utf-8")
    for perm in [
        "android.permission.BLUETOOTH_SCAN",
        "android.permission.BLUETOOTH_CONNECT",
        "android.permission.ACCESS_FINE_LOCATION",
    ]:
        if perm not in manifest_text:
            raise RuntimeError(f"Required permission missing in AndroidManifest.xml: {perm}")
        print(f"  [OK] Manifest permission present: {perm}")

    if 'usesPermissionFlags="neverForLocation"' not in manifest_text:
        print("  [WARN] BLUETOOTH_SCAN does not have android:usesPermissionFlags=\"neverForLocation\"")
    else:
        print("  [OK] BLUETOOTH_SCAN usesPermissionFlags=\"neverForLocation\" verified")

    gradlew_path = android_dir / "gradlew"
    if gradlew_path.exists() and sys.platform != "win32":
        gradlew_path.chmod(gradlew_path.stat().st_mode | 0o755)
        print("  [OK] Ensured gradlew has executable permissions (+x)")


# ==================================================
# CONFIGURE GRADLE PROPERTIES
# ==================================================

def configure_gradle_properties():
    print("\nConfiguring Gradle performance properties in android/gradle.properties...")
    props_file = PROJECT / "android/gradle.properties"
    if not props_file.exists():
        raise FileNotFoundError(f"gradle.properties not found at {props_file}")

    desired_props = {
        "org.gradle.daemon": "true",
        "org.gradle.parallel": "true",
        "org.gradle.caching": "true",
        "org.gradle.workers.max": "6",
        "org.gradle.jvmargs": "-Xmx6g -XX:MaxMetaspaceSize=1g",
        "reactNativeArchitectures": "armeabi-v7a,arm64-v8a",
    }

    lines = props_file.read_text(encoding="utf-8").splitlines()
    updated_keys = set()
    new_lines = []

    for line in lines:
        stripped = line.strip()
        matched_key = None
        for key, value in desired_props.items():
            if re.match(rf"^[#\s]*{re.escape(key)}\s*=", stripped):
                matched_key = key
                break
        if matched_key:
            if matched_key not in updated_keys:
                new_lines.append(f"{matched_key}={desired_props[matched_key]}")
                updated_keys.add(matched_key)
        else:
            new_lines.append(line)

    for key, value in desired_props.items():
        if key not in updated_keys:
            new_lines.append(f"{key}={value}")

    props_file.write_text("\n".join(new_lines) + "\n", encoding="utf-8")
    for key, value in desired_props.items():
        print(f"  [OK] {key}={value}")


# ==================================================
# CONFIGURE RELEASE SIGNING IN GRADLE
# ==================================================

def configure_release_signing(env):
    print("\n" + "=" * 50)
    print("[STAGE: Configure Release Signing] [10/14]")
    print("=" * 50)

    gradle_file = PROJECT / "android/app/build.gradle"
    content = gradle_file.read_text(encoding="utf-8")

    keystore_posix = KEYSTORE.resolve().as_posix()
    env["RELEASE_STORE_FILE"] = keystore_posix

    release_signing_block = f"""        release {{
            def storeFilePath = System.getenv("RELEASE_STORE_FILE") ?: "{keystore_posix}"
            storeFile file(storeFilePath)
            storePassword System.getenv("KEYSTORE_PASSWORD")
            keyAlias System.getenv("KEY_ALIAS")
            keyPassword System.getenv("KEY_PASSWORD")
        }}
"""

    if "signingConfigs {" in content:
        signing_configs_section = content.split("signingConfigs {", 1)[1].split("buildTypes {", 1)[0]
        if "release {" not in signing_configs_section:
            content = content.replace("signingConfigs {", f"signingConfigs {{\n{release_signing_block}", 1)
            print("  [OK] Added 'release' signingConfig to android/app/build.gradle")

    release_pattern = r"(buildTypes\s*\{[\s\S]*?release\s*\{[\s\S]*?signingConfig\s+)signingConfigs\.debug"
    if re.search(release_pattern, content):
        content = re.sub(release_pattern, r"\g<1>signingConfigs.release", content, count=1)
        print("  [OK] Switched buildTypes.release signingConfig to 'release'")

    gradle_file.write_text(content, encoding="utf-8")


# ==================================================
# REMOVE OLD GRADLE BUILD FILES
# ==================================================

def clean_gradle():
    print("\n[11/14] Removing old Gradle build files")

    android = PROJECT / "android"
    for folder in [android / ".gradle", android / "build", android / "app" / "build"]:
        if folder.exists():
            print(f"Removing: {folder}")
            shutil.rmtree(folder, ignore_errors=True)

    outputs_base = android / "app/build/outputs"
    if outputs_base.exists():
        for old_art in outputs_base.glob("**/*"):
            if old_art.is_file() and old_art.suffix in (".apk", ".aab"):
                old_art.unlink(missing_ok=True)


# ==================================================
# BUILD ANDROID ARTIFACTS (AAB / APK)
# ==================================================

def build_artifacts(env, target, arch=None):
    android = PROJECT / "android"

    tasks = []
    if target in ("aab", "both"):
        tasks.append("bundleRelease")
    if target in ("apk", "both", "apk-unsigned"):
        tasks.append("assembleRelease")
    if target == "apk-debug":
        tasks.append("assembleDebug")

    target_display = " + ".join(tasks)
    print("\n" + "=" * 50)
    print("[STAGE: APK/AAB Build] [12/14]")
    print("=" * 50)
    print(f"Running Gradle [{target_display}] for target: {target.upper()}...")

    for old_file in [AAB_SOURCE, APK_RELEASE_SOURCE, APK_DEBUG_SOURCE]:
        if old_file.exists():
            old_file.unlink(missing_ok=True)

    gradle_cmd = "./gradlew" if sys.platform != "win32" else "gradlew.bat"
    cmd = [gradle_cmd, *tasks, "--build-cache"]
    if arch:
        cmd.append(f"-PreactNativeArchitectures={arch}")

    run(cmd, cwd=android, env=env)
    print(f"Build completed successfully [{target_display}].")


# ==================================================
# VERIFY BUILD ARTIFACTS
# ==================================================

def verify_artifacts(target):
    print("\n" + "=" * 50)
    print("[STAGE: Build Artifact Verification] [13/14]")
    print("=" * 50)

    artifacts = []

    if target in ("aab", "both"):
        if not AAB_SOURCE.exists() or AAB_SOURCE.stat().st_size == 0:
            raise FileNotFoundError(f"AAB was not generated or is empty: {AAB_SOURCE}")
        size_mb = AAB_SOURCE.stat().st_size / (1024 * 1024)
        print(f"  [OK] AAB verified: {AAB_SOURCE} ({size_mb:.2f} MB)")
        artifacts.append({
            "type": "AAB",
            "name": "Android App Bundle (.aab)",
            "source": AAB_SOURCE,
            "dest": AAB_DEST,
            "url": AAB_DOWNLOAD_URL,
        })

    if target in ("apk", "both", "apk-unsigned"):
        actual_apk = APK_RELEASE_SOURCE
        if not actual_apk.exists():
            apk_dir = PROJECT / "android/app/build/outputs/apk/release"
            candidates = sorted([f for f in apk_dir.glob("*.apk") if f.is_file()], key=lambda f: f.stat().st_mtime, reverse=True) if apk_dir.exists() else []
            if not candidates:
                raise FileNotFoundError(f"Release APK was not generated: {APK_RELEASE_SOURCE}")
            actual_apk = candidates[0]
        if actual_apk.stat().st_size == 0:
            raise ValueError(f"Generated APK is 0 bytes: {actual_apk}")
        size_mb = actual_apk.stat().st_size / (1024 * 1024)
        print(f"  [OK] Release APK verified: {actual_apk} ({size_mb:.2f} MB)")
        artifacts.append({
            "type": "APK",
            "name": "Android Package (.apk)",
            "source": actual_apk,
            "dest": APK_DEST,
            "url": APK_DOWNLOAD_URL,
        })

    if target == "apk-debug":
        if not APK_DEBUG_SOURCE.exists() or APK_DEBUG_SOURCE.stat().st_size == 0:
            raise FileNotFoundError(f"Debug APK was not generated or is empty: {APK_DEBUG_SOURCE}")
        size_mb = APK_DEBUG_SOURCE.stat().st_size / (1024 * 1024)
        print(f"  [OK] Debug APK verified: {APK_DEBUG_SOURCE} ({size_mb:.2f} MB)")
        artifacts.append({
            "type": "APK-DEBUG",
            "name": "Android Debug Dev-Client (.apk)",
            "source": APK_DEBUG_SOURCE,
            "dest": APK_DEBUG_DEST,
            "url": APK_DEBUG_DOWNLOAD_URL,
        })

    return artifacts


# ==================================================
# VERIFY ARTIFACT SIGNATURE & CERTIFICATE FINGERPRINTS
# ==================================================

def verify_signatures(artifacts):
    print("\nVerifying artifact signature(s) and certificate fingerprints...")
    keytool_bin = shutil.which("keytool") or "keytool"

    for item in artifacts:
        print(f"\nVerifying {item['type']} signature: {item['source'].name}")
        run(["jarsigner", "-verify", "-certs", str(item["source"])], cwd=PROJECT)

        try:
            result = subprocess.run(
                [keytool_bin, "-printcert", "-jarfile", str(item["source"])],
                capture_output=True,
                text=True,
                check=True,
            )
            print(f"\n--- {item['type']} Signing Certificate Fingerprint ---")
            for line in result.stdout.splitlines():
                line_strip = line.strip()
                if any(line_strip.startswith(p) for p in ["Owner:", "Issuer:", "Valid from:", "SHA1:", "SHA256:"]):
                    print(f"  {line_strip}")
            print("-----------------------------------------------------")
        except Exception as e:
            print(f"  [WARN] Could not read certificate fingerprint: {e}")


# ==================================================
# DEPLOY TO NGINX
# ==================================================

def deploy_to_nginx(artifacts):
    print("\n" + "=" * 50)
    print("[STAGE: File Deployment] [14/14]")
    print("=" * 50)
    print(f"Deploying artifact(s) to Nginx directory ({NGINX_DIR})...")

    run(["sudo", "mkdir", "-p", str(NGINX_DIR)])
    run(["sudo", "chmod", "755", "/var", "/var/www", str(NGINX_DIR)])

    for item in artifacts:
        run(["sudo", "install", "-m", "644", str(item["source"]), str(item["dest"])])
        print(f"  [OK] {item['type']} deployed to: {item['dest']}")

    # Serve APK/AAB files via a dedicated Nginx location snippet without modifying existing website roots
    snippet_path = f"/etc/nginx/snippets/{PROJECT_SLUG}_artifacts.conf"
    snippet_content = (
        f"location = /app-release.apk {{ alias {APK_DEST}; default_type application/vnd.android.package-archive; }}\n"
        f"location = /app-release.aab {{ alias {AAB_DEST}; default_type application/octet-stream; }}\n"
        f"location = /app-debug.apk {{ alias {APK_DEBUG_DEST}; default_type application/vnd.android.package-archive; }}\n"
    )
    run(["sudo", "mkdir", "-p", "/etc/nginx/snippets"])
    run(["sudo", "bash", "-c", f"cat <<'EOF' > {snippet_path}\n{snippet_content}EOF"])

    # Include the snippet inside existing enabled server blocks if not already included (preserves existing root)
    include_cmd = (
        f"for f in /etc/nginx/sites-enabled/*; do "
        f"[ -f \"$f\" ] && ! grep -qF '{snippet_path}' \"$f\" && grep -qE 'server\\s*\\{{' \"$f\" && "
        f"sed -i '0,/server\\s*{{/s//server {{\\n    include {snippet_path.replace('/', '\\/')};/' \"$f\" && "
        f"echo \"Added artifact snippet include to $f (existing root preserved)\"; "
        f"done; true"
    )
    run(["sudo", "bash", "-c", include_cmd])
    run(["sudo", "nginx", "-t"])
    run(["sudo", "systemctl", "reload", "nginx"])


# ==================================================
# VERIFY DOWNLOAD
# ==================================================

def verify_deployment(artifacts):
    print("\nTesting download URL(s)...")

    all_ok = True
    for item in artifacts:
        dest, url, src = item["dest"], item["url"], item["source"]
        if not dest.exists():
            print(f"  [WARN] {item['type']} missing from Nginx directory: {dest}")
            all_ok = False
            continue
        if src.stat().st_size != dest.stat().st_size:
            print(f"  [WARN] Deployed {item['type']} size mismatch.")
            all_ok = False
            continue

        if not url:
            print(f"  [WARN] Skipping HTTP check for {item['type']}: external IP is unavailable.")
            all_ok = False
            continue

        request = Request(url, method="HEAD")
        try:
            with urlopen(request, timeout=15) as response:
                if response.status == 200:
                    print(f"  [OK] Nginx deployment verification for {item['type']} ({url}): HTTP 200")
                else:
                    print(f"  [WARN] {item['type']} ({url}) returned HTTP {response.status}")
                    all_ok = False
        except (HTTPError, URLError, TimeoutError, OSError) as e:
            print(f"  [WARN] External HTTP check failed for {item['type']} ({url}): {e}")
            all_ok = False

    status_label = "PASSED" if all_ok else "COMPLETED WITH WARNINGS (artifacts built & placed in Nginx)"
    print(f"Nginx deployment verification status: {status_label}")


# ==================================================
# MAIN
# ==================================================

def main():
    args = parse_args()

    print("=" * 60)
    print(f"{PROJECT.name.upper()} - AUTOMATIC ANDROID PREBUILD & DEPLOYMENT")
    print("=" * 60)

    try:
        sync_server_ip()

        target = select_build_target(args)
        requires_release_key = target not in ("apk-unsigned", "apk-debug")
        print(f"\nTarget artifact selected: {target.upper()}")
        print(f"Nginx deployment folder : {NGINX_DIR}")

        check_disk_space(clean_gradle_cache=args.clean_gradle_cache)

        if requires_release_key:
            env = get_signing_credentials()
        else:
            print(f"\n[1/14] Skipping release keystore ({target} selected)")
            env = os.environ.copy()

        if not args.skip_git:
            if not (PROJECT / ".git").exists():
                raise RuntimeError("Git repository not found (use --skip-git to build without git).")
            backup_local_changes()
            update_repository()
        else:
            print("\n[2-3/14] Skipping git backup & pull (--skip-git)")

        install_dependencies()
        check_project_config()

        if requires_release_key:
            verify_keystore(env)
        else:
            print("\n[6/14] Skipping release keystore verification")

        forced_code = args.version_code
        if forced_code is None:
            for pos in args.positional:
                if pos.isdigit() and int(pos) > 0:
                    forced_code = int(pos)
                    break

        sync_android_version(forced_code=forced_code)
        run_android_prebuild()
        sync_android_version(forced_code=forced_code)
        verify_android_project()
        configure_gradle_properties()

        if requires_release_key:
            configure_release_signing(env)
        else:
            print(f"\n[10/14] Keeping default debug signingConfig for {target}")

        sync_android_version(forced_code=forced_code)
        clean_gradle()

        build_artifacts(env, target, arch=args.arch)
        artifacts = verify_artifacts(target)

        if requires_release_key:
            verify_signatures(artifacts)
        else:
            print(f"\nSkipping release signature verification ({target})")

        if not args.skip_deploy:
            deploy_to_nginx(artifacts)
            verify_deployment(artifacts)
        else:
            print("\n[14/14] Skipping Nginx deployment (--skip-deploy)")

        print("\n" + "=" * 60)
        print("SUCCESS: ANDROID ARTIFACT(S) PREBUILT & READY")
        print("=" * 60)
        print(f"Current External IP: {SERVER_IP or 'Unavailable'}")

        for item in artifacts:
            print(f"\n{item['type']} local path:")
            print(item["source"])
            if not args.skip_deploy:
                print(f"{item['type']} Download URL:")
                print(item["url"] or "Unavailable (no external IP)")

    except subprocess.CalledProcessError as error:
        print("\n" + "!" * 60, file=sys.stderr)
        print("DEPLOYMENT FAILED: Process returned non-zero exit code", file=sys.stderr)
        print(f"Command exit code: {error.returncode}", file=sys.stderr)
        print("!" * 60, file=sys.stderr)
        sys.exit(error.returncode if error.returncode != 0 else 1)

    except Exception as error:
        print("\n" + "!" * 60, file=sys.stderr)
        print("DEPLOYMENT FAILED", file=sys.stderr)
        print(f"Error: {error}", file=sys.stderr)
        print("!" * 60, file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
