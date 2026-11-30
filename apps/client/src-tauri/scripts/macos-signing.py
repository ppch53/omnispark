#!/usr/bin/env python3
"""Import a CI signing identity without Tauri's Apple-only P12 name filter."""

import base64
import json
import os
from pathlib import Path
import secrets
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile


def command(args, *, check=True, timeout=60):
    process = subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               text=True, start_new_session=True)
    try:
        stdout, stderr = process.communicate(timeout=timeout)
        result = subprocess.CompletedProcess(args, process.returncode, stdout, stderr)
    except subprocess.TimeoutExpired:
        # Kill sudo and its security child together, so inherited pipes cannot
        # keep communicate() blocked after a trust-settings operation stalls.
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except PermissionError:
            try:
                subprocess.run(["sudo", "-n", "/bin/kill", "-KILL", f"-{process.pid}"],
                               capture_output=True, timeout=5)
            except subprocess.TimeoutExpired:
                pass
        try:
            stdout, stderr = process.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            # Never propagate TimeoutExpired: its text includes the complete
            # command line, which can contain certificate passwords.
            stdout, stderr = "", ""
            process.stdout.close()
            process.stderr.close()
        result = subprocess.CompletedProcess(args, 124, stdout, stderr)
    if check and result.returncode:
        # security arguments contain passwords; never include the command or
        # captured output in exceptions or CI logs.
        raise RuntimeError(f"{args[0]} {args[1]} failed (exit {result.returncode})")
    if not check and result.returncode:
        print(f"::warning::{args[0]} {args[1]} did not complete (exit {result.returncode})")
    return result


def state_path():
    return Path(os.environ["RUNNER_TEMP"]) / "omnispark-codesign-state.json"


def save_state(state):
    state_path().write_text(json.dumps(state))


def setup():
    os.umask(0o077)
    if state_path().exists():
        raise RuntimeError("macOS signing is already initialized")
    identity = os.environ["APPLE_SIGNING_IDENTITY"]
    directory = Path(tempfile.mkdtemp(prefix="omnispark-signing-", dir=os.environ["RUNNER_TEMP"]))
    keychain = directory / "build.keychain-db"
    certificate = directory / "certificate.pem"
    p12 = directory / "certificate.p12"
    original = shlex.split(command(["security", "list-keychains", "-d", "user"]).stdout)
    state = {"directory": str(directory), "keychain": str(keychain),
             "certificate": str(certificate), "original": original, "trusted": False}
    save_state(state)
    encoded = "".join(os.environ["APPLE_CERTIFICATE"].split())
    p12.write_bytes(base64.b64decode(encoded, validate=True))
    password = secrets.token_urlsafe(32)
    command(["security", "create-keychain", "-p", password, str(keychain)])
    command(["security", "unlock-keychain", "-p", password, str(keychain)])
    command(["security", "set-keychain-settings", "-lut", "7200", str(keychain)])
    command(["security", "import", str(p12), "-k", str(keychain),
             "-P", os.environ.get("APPLE_CERTIFICATE_PASSWORD", ""), "-T", "/usr/bin/codesign"])
    command(["security", "set-key-partition-list", "-S", "apple-tool:,apple:,codesign:",
             "-s", "-k", password, str(keychain)])
    command(["security", "list-keychains", "-d", "user", "-s", str(keychain), *original])

    extract = ["openssl", "pkcs12", "-in", str(p12), "-clcerts", "-nokeys",
               "-out", str(certificate), "-passin", "env:APPLE_CERTIFICATE_PASSWORD"]
    if command(extract, check=False).returncode:
        # OpenSSL 3 requires its legacy provider for P12 exports from some
        # Apple/LibreSSL versions; Apple's LibreSSL accepts the first form.
        command([extract[0], extract[1], "-legacy", *extract[2:]])
    subject = command(["openssl", "x509", "-in", str(certificate), "-noout",
                       "-subject", "-nameopt", "RFC2253"]).stdout.partition("=")[2].strip()
    issuer = command(["openssl", "x509", "-in", str(certificate), "-noout",
                      "-issuer", "-nameopt", "RFC2253"]).stdout.partition("=")[2].strip()
    if subject == issuer:
        # The trust setting is limited to code signing on this disposable
        # runner and is removed together with the temporary keychain.
        command(["sudo", "-n", "security", "add-trusted-cert", "-d", "-r", "trustRoot",
                 "-p", "codeSign", "-k", str(keychain), str(certificate)])
        state["trusted"] = True
        save_state(state)
    identities = command(["security", "find-identity", "-v", "-p", "codesigning", str(keychain)]).stdout
    if identity.lower() not in identities.lower():
        raise RuntimeError("Configured certificate is not a valid code-signing identity")
    p12.unlink()
    print("Configured temporary macOS signing keychain.")


def cleanup():
    if not state_path().exists():
        return
    state = json.loads(state_path().read_text())
    try:
        if state["trusted"]:
            command(["sudo", "-n", "security", "remove-trusted-cert", "-d", state["certificate"]],
                    check=False, timeout=20)
        command(["security", "list-keychains", "-d", "user", "-s", *state["original"]],
                check=False, timeout=20)
        command(["security", "delete-keychain", state["keychain"]], check=False, timeout=20)
    finally:
        shutil.rmtree(state["directory"], ignore_errors=True)
        state_path().unlink(missing_ok=True)


if __name__ == "__main__":
    try:
        if len(sys.argv) != 2 or sys.argv[1] not in {"setup", "cleanup"}:
            raise RuntimeError("Expected setup or cleanup")
        setup() if sys.argv[1] == "setup" else cleanup()
    except Exception as error:
        print(f"::error::{error}", file=sys.stderr)
        sys.exit(1)
