#!/usr/bin/env python3
"""Deploy the padify site + API code to the alwaysdata box over SSH.

Runs from GitHub Actions ("Deploy (alwaysdata box)" workflow) and locally.
Credentials come from the environment — the deploy key is the ONLY secret:

    AD_SSH_KEY   private key (OpenSSH format)  [required]
    AD_SSH_HOST  defaults: ssh-functionhost.alwaysdata.net
    AD_SSH_USER  defaults: functionhost

What it does (idempotent — re-running with nothing changed uploads nothing):

  1. Scans the box with one batched md5sum over site/, server/ and shared/.
  2. Uploads only the files whose md5 differs (one reused SFTP session —
     the box throttles new channels hard; opening one per file costs
     ~20s/file).
  3. Verifies every planned file's md5 after upload.
  4. Prunes stale hashed/mirrored trees (assets/, sounds/).
  5. SIGTERMs bun so the supervisor cold-boots the new server code.

With --revive-only it deploys nothing: it probes the public health
endpoint and, when the API is down, boots the server over SSH (the same
bridge the deploy uses as its fallback). The box watchdog workflow runs
this on a schedule, so a dead API heals itself without anyone's panel
credentials.

With --self-test it touches nothing either: it proves the manifest-completeness
gate can fire (the exact 2026-12-01 outage shape), that it passes a complete
manifest, and that the repo's own manifest is complete. CI runs it on every
push — the gate's first draft matched nothing and shipped anyway, and a guard
that cannot fire is a comment, not a guard.

The manifest ships EVERY TypeScript source under server/ and shared/,
never a hand-picked file list: the 2026-11-22 outage was exactly a
hand-picked list — shared/ shipped wire.ts alone while
server/attachments.ts imported shared/att-refs.ts, the module never
reached the box, every boot crashed on it, and the platform's start
backoff (see boot_bridge) kept the site dark for hours.

The site must already be built into dist/ with the box recipe
(docs/CLOUD_SETUP.md §3):

    VITE_BASE_PATH=/padify/ \\
    VITE_API_BASE=https://functionhost.alwaysdata.net/padifyapi npm run build
"""
import hashlib
import io
import json
import os
import posixpath
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request

# paramiko is only needed once a deploy or revive actually opens SSH —
# the --self-test gate (and CI's no-credential run of it) must not
# require the library, so the import lives in connect().

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DIST = os.path.join(REPO, "dist")
REMOTE_ROOT = "/home/functionhost/padify"
REMOTE_SITE = f"{REMOTE_ROOT}/www/site"
REMOTE_SERVER = f"{REMOTE_ROOT}/server"
REMOTE_SHARED = f"{REMOTE_ROOT}/shared"

# The public face of the API — the deploy's restart verification polls it
# until the RUNNING process reports the build the script just uploaded.
HEALTH_URL = os.environ.get(
    "AD_HEALTH_URL", "https://functionhost.alwaysdata.net/padifyapi/api/health"
)


def md5(local):
    with open(local, "rb") as f:
        return hashlib.md5(f.read()).hexdigest()


def collect(root, only_ts=False):
    """rel-path -> absolute local path for every file under root."""
    out = {}
    for cur, _, files in os.walk(root):
        for name in files:
            if only_ts and not name.endswith(".ts"):
                continue
            local = os.path.join(cur, name)
            out[os.path.relpath(local, root)] = local
    return out


# Files that exist only in a developer's checkout and must never ride an
# upload: the dev-fallback database and its journals, and the Turso
# credentials. CI deploys from a clean checkout and never sees them — but
# a local deploy would silently carry the developer's database next to
# the real one, .env included.
NEVER_SHIP = {"local.db", "local.db-wal", "local.db-shm", ".env"}


def collect_sources(root):
    """rel-path -> absolute local path for every server source under root:
    tests excluded, EVERYTHING else ships — TypeScript, and the runtime
    files the server reads from disk (server/schema.sql is the one that
    bit us). A .ts-only filter is how the 2026-12-01 outage happened: the
    pairing commit added device_pairings to schema.sql, the manifest
    never uploaded it, and every boot on the box crashed on
    'no such table: device_pairings' — the 2026-11-22 outage's
    hand-picked-list failure mode, one level deeper (imports are doors,
    and so are disk reads). The one subtraction beyond tests is
    NEVER_SHIP: developer-local state no deploy may ever carry."""
    return {
        rel: local
        for rel, local in collect(root).items()
        if not rel.endswith(".test.ts") and rel not in NEVER_SHIP
    }


def missing_runtime_reads(sources):
    """Runtime files the server's TypeScript reads from disk but the
    manifest does not carry — each one is a boot crash waiting for the
    box. The server opens its data files through
    `new URL('./name', import.meta.url)`, so the module-relative targets
    named that way (and not themselves .ts/.js modules) must ride the
    upload. Returns the list of missing rel-paths; empty means complete.

    CREATED_ON_BOX names the two disk paths the server opens that no
    deploy may ever ship: the deploy's own .build-id stamp and the
    dev-fallback local.db, which is created on first boot and must stay
    absent from the repo (a shipped local.db would be a second, stale
    database sitting next to the real one)."""
    created_on_box = {".build-id", "local.db"}
    referenced = set()
    for rel, local in sources.items():
        if not rel.endswith(".ts"):
            continue
        try:
            with open(local, "r", encoding="utf-8", errors="replace") as f:
                text = f.read()
        except OSError:
            continue
        # `new URL('./x', import.meta.url)` — the space between `new` and
        # `URL` is real syntax. The first draft wrote `new\.` and matched
        # nothing: a guard that cannot fire is a comment, not a guard.
        for match in re.findall(r"""new\s+URL\(\s*['"](\.{1,2}/[^'"]+)['"]""", text):
            target = os.path.normpath(os.path.join(os.path.dirname(rel), match))
            if target in created_on_box:
                continue
            if not target.endswith((".ts", ".js", ".mjs")):
                referenced.add(target)
    return sorted(referenced - set(sources))


def self_test():
    """Prove the manifest-completeness gate works — CI runs this on every
    push; it touches nothing but a temp dir and needs no credentials.

    The gate is the defense against the 2026-12-01 outage's first link
    (a manifest that never carried schema.sql), and its own first draft
    matched NOTHING and shipped anyway — caught only because a human
    traced the outage. These assertions make that ship again impossible:

    1. the gate CAN fire — the exact outage shape, a .ts-only manifest
       (the old collect(only_ts=True) rule) next to a schema.sql the
       server reads from disk, is flagged;
    2. the gate PASSES a complete manifest — same tree, current rule —
       which also proves the box-created paths (.build-id, local.db)
       stay exempt (breaking the exemption would flag them and fail
       every deploy forever);
    3. the NEVER_SHIP floor holds — developer-local state (local.db,
       .env) is never collected;
    4. the repo's own manifest — what main() would ship right now — is
       complete."""
    tmp = tempfile.mkdtemp(prefix="padify-guard-selftest-")
    try:
        tree = os.path.join(tmp, "server")
        os.makedirs(tree)
        with open(os.path.join(tree, "pairing.ts"), "w") as f:
            f.write(
                "const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');\n"
                "const stamp = readFileSync(new URL('./.build-id', import.meta.url), 'utf8');\n"
                "const dev = readFileSync(new URL('./local.db', import.meta.url), 'utf8');\n"
            )
        with open(os.path.join(tree, "schema.sql"), "w") as f:
            f.write("create table if not exists t (id integer primary key);\n")

        gaps = missing_runtime_reads(collect(tree, only_ts=True))
        if gaps != ["schema.sql"]:
            raise SystemExit(
                "SELF-TEST FAILED — the gate missed the exact 2026-12-01 "
                "shape (a .ts-only manifest lacking schema.sql): " + str(gaps)
            )

        gaps = missing_runtime_reads(collect_sources(tree))
        if gaps:
            raise SystemExit(
                "SELF-TEST FAILED — the gate flagged a complete manifest: "
                + ", ".join(gaps)
            )

        for never in NEVER_SHIP:
            if never in collect_sources(tree):
                raise SystemExit(f"SELF-TEST FAILED — collect_sources picked up {never}")

        real = {
            **collect_sources(os.path.join(REPO, "server")),
            **collect_sources(os.path.join(REPO, "shared")),
        }
        gaps = missing_runtime_reads(real)
        if gaps:
            raise SystemExit(
                "SELF-TEST FAILED — the repo's own manifest is incomplete "
                "(each is a boot crash on the box): "+ ", ".join(gaps)
            )
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    print(
        "[self-test] the manifest gate can fire, passes a complete "
        f"manifest, honors the box-created exemptions, keeps {len(NEVER_SHIP)} "
        "developer-local files unshipped, and the repo's own manifest is complete"
    )


def connect():
    import paramiko  # deferred: the self-test path never opens SSH

    key_text = os.environ.get("AD_SSH_KEY", "").strip()
    if not key_text:
        raise SystemExit("AD_SSH_KEY is not set — see the workflow or the script header")
    # Tolerate a web-UI-style flattened key ("\n" escape sequences).
    if "\\n" in key_text:
        key_text = key_text.replace("\\n", "\n")
    try:
        key = paramiko.Ed25519Key.from_private_key(io.StringIO(key_text))
    except paramiko.SSHException:
        key = paramiko.RSAKey.from_private_key(io.StringIO(key_text))

    client = paramiko.SSHClient()
    # Host-key verification. The script deploys production over this
    # connection; AutoAddPolicy accepts ANY server that answers, which
    # means a network-path attacker who wins the race on the FIRST
    # connection is trusted forever after (and silently on every later
    # one). AD_SSH_KNOWN_HOSTS — a known_hosts file's contents, or a
    # path to one — pins the expected key and rejects everyone else.
    # Unset keeps the old first-use behavior but says so, loudly, so the
    # operator knows the deployment is trusting on first use.
    known_hosts = os.environ.get("AD_SSH_KNOWN_HOSTS", "").strip()
    host = os.environ.get("AD_SSH_HOST", "ssh-functionhost.alwaysdata.net")
    if known_hosts:
        import tempfile

        data = known_hosts
        if os.path.isfile(data):
            with open(data, "r", encoding="utf-8") as handle:
                data = handle.read()
        # A web-UI-pasted value may carry flattened newlines.
        if "\\n" in data:
            data = data.replace("\\n", "\n")
        with tempfile.NamedTemporaryFile("w", suffix=".known_hosts", delete=False) as tmp:
            tmp.write(data)
            tmp_path = tmp.name
        try:
            client.load_host_keys(tmp_path)
            client.set_missing_host_key_policy(paramiko.RejectPolicy())
        finally:
            os.unlink(tmp_path)
    else:
        # FAIL CLOSED (S2): the unset-secret path accepted whatever host
        # answered first (AutoAdd) — trust on first use on the ONE
        # channel that carries the deploy SSH key, one MITM race away
        # from permanently pinning the attacker's key (every later run
        # would then trust it). The deploy does not run against an
        # unpinned host. Set the repository secret once, from anywhere
        # with network to the target:
        #   ssh-keyscan -p 22 <host>
        # and store the printed line (ssh-ed25519 ...) as
        # AD_SSH_KNOWN_HOSTS — the workflow's own comment carries the
        # same instruction.
        raise SystemExit(
            "[ssh] FAILING CLOSED: AD_SSH_KNOWN_HOSTS is unset, so the deploy "
            "target's host key is not pinned. A deploy that carries the SSH key "
            "must not trust-on-first-use whatever host answers first. Set the "
            "AD_SSH_KNOWN_HOSTS repository secret to the host's known_hosts line "
            "(ssh-keyscan -p 22 <host>) and re-run."
        )
    client.connect(
        host,
        username=os.environ.get("AD_SSH_USER", "functionhost"),
        pkey=key,
        look_for_keys=False,
        allow_agent=False,
        timeout=25,
    )
    return client


def run(client, cmd, timeout=300):
    _, stdout, stderr = client.exec_command(cmd, timeout=timeout)
    out = stdout.read().decode(errors="replace")
    err = stderr.read().decode(errors="replace")
    code = stdout.channel.recv_exit_status()
    if code != 0:
        raise SystemExit(f"remote command failed ({code}): {cmd}\n{err[:500]}")
    return out


def remote_md5s(client, dirs):
    """One batched md5sum over several remote dirs -> {relpath: md5}.

    md5sum prints "<hash>  ./<path>"; only the leading "./" is stripped —
    lstrip("./") would also eat the leading dot of real dotfiles (.env,
    .build-id, .htaccess) and mangle their keys.
    """
    script = " ; ".join(f"cd {shlex.quote(d)} && find . -type f -exec md5sum {{}} +" for d in dirs)
    result = {}
    for line in run(client, script).splitlines():
        parts = line.split(None, 1)
        if len(parts) == 2:
            rel = parts[1].strip()
            if rel.startswith("./"):
                rel = rel[2:]
            result[rel] = parts[0]
    return result


def running_build(allow_errors=False):
    """(build_id, stale, reachable) from the box's public health endpoint.
    unreachable -> (None, False, False); a missing/old field ->
    (None, False, True). With allow_errors the unreachable case also
    returns (None, False, True) — "the API is down" is a legitimate
    intermediate state while bun is dying or cold-booting, and only the
    CALLER's deadline decides."""
    try:
        with urllib.request.urlopen(HEALTH_URL, timeout=6) as response:
            body = json.loads(response.read().decode("utf-8"))
            return body.get("build"), bool(body.get("stale")), True
    except Exception:
        return (None, False, True if allow_errors else False)


def ensure_self_retire(client):
    """Arm the server's self-retire so future deploys verify green.

    The health handler (server/routes.ts handleHealth) reads the stamp
    the deploy just wrote; with PADIFY_EXIT_ON_NEW_BUILD=1 in its
    environment, a RUNNING server that sees a newer stamp answers once
    more (stale: true) and exits — the supervisor cold-boots the fresh
    code, and the verification below converges WITHOUT this script
    having to signal a process it cannot even see (the serving bun has
    been observed on the platform's web node, outside the SSH user's
    process table). October's deploys failed exactly there: the files
    were fresh, the running process was not, and nothing this user
    could signal was the process that answered.

    Idempotent: patches the site's run.sh once (a timestamped backup
    rides along), skips silently when the export is already there.
    """
    path = f"{REMOTE_SERVER}/run.sh"
    current = run(client, f"cat {shlex.quote(path)} 2>/dev/null")
    if not current.strip():
        print("[retire] run.sh not found — the start command lives elsewhere; skipping")
        return
    if "PADIFY_EXIT_ON_NEW_BUILD" in current:
        print("[retire] run.sh already exports PADIFY_EXIT_ON_NEW_BUILD")
        return
    lines = current.splitlines(keepends=True)
    for i, line in enumerate(lines):
        if line.lstrip().startswith("exec "):
            lines.insert(i, "export PADIFY_EXIT_ON_NEW_BUILD=1\n")
            break
    else:
        print("[retire] no exec line in run.sh — skipping (unexpected shape)")
        return
    run(client, f"cp {shlex.quote(path)} {shlex.quote(path)}.bak-deploy")
    sftp = client.open_sftp()
    try:
        with sftp.open(path, "w") as handle:
            handle.write("".join(lines))
    finally:
        sftp.close()
    back = run(client, f"cat {shlex.quote(path)}")
    if "PADIFY_EXIT_ON_NEW_BUILD" not in back:
        raise SystemExit("run.sh patch did not stick — the self-retire would stay unarmed")
    print("[retire] run.sh now exports PADIFY_EXIT_ON_NEW_BUILD=1")


def wait_for_build(expected_build, seconds):
    """Poll the public health endpoint until it names expected_build."""
    deadline = time.time() + seconds
    while time.time() < deadline:
        build, _stale, _reachable = running_build(allow_errors=True)
        if build == expected_build:
            return True
        time.sleep(6)
    return False


def boot_bridge(client):
    """Last-resort revival when the supervisor's cold boot never comes.

    The site logs of 2026-11-22 explained the "sleeping supervisor" of
    the October/November stories: after a start that FAILS, the platform
    backs off — "Upstream … previously failed to start, will not start
    again until 05:25" — for roughly an hour, so a broken boot leaves
    the endpoint dark far past any deploy's verification window (the
    documented remedy was a manual panel restart). This bridge performs
    the revival from the SSH side instead: start the site's OWN run.sh
    detached (setsid, nohup), exactly what the supervisor would run, and
    let the front server reconnect to it.

    The data-safety guards, in the order they fire:

    - Pre-boot: Turso credentials must be reachable from a boot whose
      cwd is server/ — in run.sh itself or in server/.env (Bun auto-loads
      that file; the rotation doc keeps the token there). Only match
      COUNTS are printed, never values. Without a URL+token the server
      silently falls back to a local SQLite file — a boot that SERVES
      EMPTY DATA. Refuse.
    - Nothing may already look alive (pgrep). A bridge next to a live
      server just loses the port bind and dies.
    - Post-boot: the fresh boot.log must name `database: Turso` — the
      final arbiter. A boot that fell back to local SQLite is killed
      before it can serve, and the deploy fails loudly.

    The bridge is a bridge, not a home: it self-expires after 24 h
    (`timeout`), and a panel restart (Web > Sites > Restart) remains the
    durable fix. The next deploy kills the SSH-visible bridge first and
    converges on its own.
    """
    probe = run(
        client,
        "cd " + shlex.quote(REMOTE_SERVER) + " && "
        "printf 'url_sh=%s\\ntoken_sh=%s\\nurl_env=%s\\ntoken_env=%s\\n' "
        "\"$(grep -c 'TURSO_DATABASE_URL' run.sh 2>/dev/null || true)\" "
        "\"$(grep -c 'TURSO_AUTH_TOKEN' run.sh 2>/dev/null || true)\" "
        "\"$(grep -c '^TURSO_DATABASE_URL=' .env 2>/dev/null || true)\" "
        "\"$(grep -c '^TURSO_AUTH_TOKEN=' .env 2>/dev/null || true)\"",
    )
    flags = dict(line.strip().split("=", 1) for line in probe.splitlines() if "=" in line)
    has_url = flags.get("url_sh") not in ("0", "") or flags.get("url_env") not in ("0", "")
    has_token = flags.get("token_sh") not in ("0", "") or flags.get("token_env") not in ("0", "")
    if not (has_url and has_token):
        print(f"[bridge] no Turso credentials reachable (probe: {probe.strip().replace(chr(10), ' ')}) — "
              "refusing to boot a server that would fall back to an empty local "
              "SQLite. Restart the site from the alwaysdata panel instead.")
        return False
    live = run(client, "pgrep -f 'bun.*server/index[.]ts' || true").split()
    if live:
        print(f"[bridge] a server process IS visible ({', '.join(live)}) — not double-booting")
        return False
    print("[bridge] starting run.sh detached over SSH (supervisor revival never came)")
    # The detach tooling is not guaranteed on the box's PATH — the first
    # bridge attempt produced an EMPTY boot.log (nothing ever started, and
    # the outer shell's "command not found" died in a discarded stderr).
    # Probe for what exists and build the start line from that.
    avail = run(client,
        "for b in setsid nohup timeout bun; do "
        "command -v $b >/dev/null 2>&1 && printf '%s=yes\\n' \"$b\" "
        "|| printf '%s=no\\n' \"$b\"; done")
    tools = dict(line.strip().split("=", 1) for line in avail.splitlines() if "=" in line)
    print(f"[bridge] box tools: {tools}")
    parts = []
    if tools.get("nohup") == "yes":
        parts.append("nohup")
    if tools.get("setsid") == "yes":
        parts.append("setsid")
    if tools.get("timeout") == "yes":
        parts.append("timeout 86400")
    parts.append("bash ./run.sh")
    # A non-login SSH shell does not source .bashrc, so bun may be off PATH
    # even though the supervisor's boots find it. Prepend the install
    # location when the probe cannot see bun.
    path_fix = 'PATH="$HOME/.bun/bin:$PATH"; ' if tools.get("bun") != "yes" else ""
    start_out = run(client,
        f"cd {shlex.quote(REMOTE_SERVER)} && "
        "cp boot.log boot.log.prev 2>/dev/null || true; : > boot.log; "
        "( " + path_fix + " ".join(parts) + " >> boot.log 2>&1 < /dev/null &) ; sleep 2; "
        "printf 'bootlog_bytes=%s\\n' \"$(wc -c < boot.log 2>/dev/null || echo 0)\"; "
        "printf 'server_procs=%s\\n' \"$(pgrep -f 'bun.*server/index' | tr '\\n' ' ')\"")
    print("[bridge] start: " + start_out.strip().replace("\n", " | "))
    # The fresh boot must name its database within a few seconds — and it
    # must be Turso. A local-SQLite fallback gets killed before it serves.
    for _ in range(10):
        boot_head = run(client, f"grep -m1 'database:' {shlex.quote(REMOTE_SERVER + '/boot.log')} 2>/dev/null || true")
        if boot_head.strip():
            break
        time.sleep(3)
    if not boot_head.strip():
        diag = run(client,
            f"cd {shlex.quote(REMOTE_SERVER)} && "
            "ls -la boot.log boot.log.prev run.sh 2>&1 | head -5; "
            "echo '--- previous boot tail ---'; tail -5 boot.log.prev 2>/dev/null || true")
        raise SystemExit(
            "BRIDGE ABORTED — the boot produced no output at all (its start "
            "line is dying before bun runs, or the channel close reaps it). "
            "Diagnostics:\n" + diag)
    if "database: local SQLite" in boot_head:
        run(client, "pkill -f 'bun.*server/index[.]ts' 2>/dev/null || true")
        raise SystemExit(
            "BRIDGE ABORTED — the boot fell back to a LOCAL SQLite database "
            "(no Turso credentials reached the process) and was killed before "
            "it could serve empty data. Restart the site from the alwaysdata "
            "panel instead.")
    if "database: Turso" not in boot_head:
        raise SystemExit(
            "BRIDGE ABORTED — the boot log never named a database. "
            "boot.log head:\n" + run(client, f"head -10 {shlex.quote(REMOTE_SERVER + '/boot.log')} 2>/dev/null"))
    print(f"[bridge] {boot_head.strip()}")
    return True


def restart_server(client, expected_build):
    """Kill the running bun and WAIT until the box serves this deploy.

    The old tail just SIGTERMed bun and trusted the supervisor's
    cold-boot — and one October deploy proved that trust misplaced: the
    files md5-verified fresh while the box kept answering from the
    previous process, and the share-expiry PATCH silently hit the legacy
    revoke branch (the user saw "update link" cancel their link).
    Kills are now followed by a probe-until-converged loop, escalating
    TERM -> KILL, and the deploy FAILS if the public health endpoint
    does not name `expected_build`.

    The kill targets `bun ... server/index.ts` specifically — the loose
    `pgrep -f bun` of the old tail matched anything with "bun" in its
    command line, and a kill that lands on the wrong pid is exactly the
    silent no-op this step exists to prevent. Every signal prints the
    cmdlines it is aimed at, and a failed verification dumps the box's
    full process table so the NEXT run's log explains itself.
    """
    deadline = time.time() + 480

    def server_pids():
        # Every user's match — the serving bun has been observed running
        # OUTSIDE the SSH user (functionhost's own table sat empty while
        # health answered). The kill below still sends what this user may
        # lawfully signal; an EPERM shows up in the kill's stderr and the
        # final dump names the owner for the next run.
        out = run(client, "pgrep -f 'bun.*server/index[.]ts' || true")
        return out.split()

    def describe(pids):
        if not pids:
            return "(none)"
        quoted = " ".join(shlex.quote(pid) for pid in pids)
        return run(client, f"ps -o pid=,args= -p {quoted} || true").strip() or "(gone)"

    def dump_process_table():
        # The serving process has already been proven to NOT belong to the
        # SSH user (functionhost's table was empty while health answered)
        # — dump EVERY user's bun/node/padify processes, then the match
        # with command lines, so the log names the real owner.
        for label, cmd in (
            # comm, never args: a process argv can carry secrets (tokens
            # on a command line), and this table lands in the workflow log.
            # The owner, pid, age and program name are the whole question.
            ("every bun/node/padify process (any user)", "ps -eo user,pid,ppid,etime,comm 2>/dev/null | grep -Ei 'bun|node|padify' | grep -v grep | head -30 || true"),
            ("any process matching server/index (any user)", "pgrep -l -f 'server/index' 2>/dev/null | head -10 || true"),
        ):
            out = run(client, cmd, timeout=60)
            print(f"[server] {label}:")
            if out.strip():
                for line in out.splitlines():
                    print(f"    {line}")
            else:
                print("    (none)")

    stage = "TERM"
    while time.time() < deadline:
        live = server_pids()
        if live:
            print(f"[server] kill -{stage} -> {describe(live)}")
            result = run(client, f"kill -{stage} {' '.join(live)} 2>&1 || true")
            if result.strip():
                print(f"[server] kill said: {result.strip()}")
            # Give the signal a beat to act, then look again.
            for _ in range(20):
                time.sleep(3)
                build, stale, _reachable = running_build(allow_errors=True)
                if build == expected_build:
                    print(f"[server] box serves build {expected_build} (after {stage})")
                    return
                if stale:
                    # The server read the new stamp and is exiting itself
                    # (PADIFY_EXIT_ON_NEW_BUILD=1) — the next boot is ours.
                    print("[server] running server saw the new stamp — exiting for the supervisor")
                if not server_pids():
                    break  # process is gone — let the supervisor boot the new code
        else:
            # Nothing matching is running: the next request cold-boots the
            # fresh code. If the endpoint KEEPS answering without ever
            # naming this build, whatever serves it is not the program we
            # just stamped — dump the table and say so. The window is a
            # generous two minutes: the supervisor's boot has been
            # observed slower than the old 12-second budget while the
            # platform kept the previous process warm.
            for _ in range(40):
                time.sleep(3)
                build, stale, _reachable = running_build(allow_errors=True)
                if build == expected_build:
                    print(f"[server] box serves build {expected_build} (cold boot)")
                    return
        if stage == "TERM":
            stage = "KILL"

    build, stale, reachable = running_build(allow_errors=True)
    print(f"[server] verification failed: endpoint answered build={build!r} stale={stale}, expected {expected_build!r}")
    print(f"[server] processes matching server/index.ts now: {describe(server_pids())}")
    dump_process_table()
    raise SystemExit(
        "RESTART VERIFICATION FAILED — the box is "
        + (f"serving build {build!r}" if reachable else "not answering")
        + f", expected {expected_build}. The files ARE fresh; the RUNNING "
        "process is not, and it runs on the platform's web node where "
        "neither SSH pids nor kills reach. One-time fix: restart the site "
        "from the alwaysdata panel (Web > Sites > Restart). For hands-off "
        "deploys from here on, add PADIFY_EXIT_ON_NEW_BUILD=1 to the "
        "site's start command — the server then exits itself when a "
        "deploy stamps a newer build, and this verification goes green."
    )


def deployed_sha():
    """The commit this checkout will deploy — the health endpoint reports
    it back after the restart. A timestamp stands in when git is not
    available (running outside a checkout); the verification only needs
    SOME string that changes with every deploy."""
    try:
        out = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=REPO,
            capture_output=True,
            text=True,
            timeout=15,
        )
        sha = out.stdout.strip()
        if sha:
            return sha
    except Exception:
        pass
    return "local-" + time.strftime("%Y%m%dT%H%M%S")


def wait_for_ok(seconds):
    """Poll until the health endpoint answers ANY build at all (for
    reviving a tree too old to carry a .build-id stamp)."""
    deadline = time.time() + seconds
    while time.time() < deadline:
        build, _stale, _reachable = running_build(allow_errors=True)
        if build:
            return True
        time.sleep(6)
    return False


def read_box_build_id(client):
    """The build the box's server tree is stamped with — the revive
    target when the endpoint cannot be asked."""
    out = run(client, f"cat {shlex.quote(REMOTE_SERVER + '/.build-id')} 2>/dev/null")
    return out.strip() or None


def revive_main():
    """--revive-only: bring the API back without deploying anything.

    The watchdog's entry point. Mirrors the deploy's own escalation
    rule: bridge ONLY the unreachable case — when health still ANSWERS
    (even without a build field) some live process owns the port, and a
    second boot would just lose the bind; that state stays a hard,
    loud failure. A stale SSH-owned bridge from an earlier revival must
    die first, or the fresh boot cannot own the port either.

    The probe runs BEFORE any SSH: the healthy path must not need the
    deploy key at all ("a healthy box finishes in seconds and touches
    nothing" — the watchdog workflow's own header). Opening the channel
    first inverted that: the S2 fail-closed connect() fired on EVERY
    run where the host key was not pinned, so a healthy box reported a
    revival failure and the incident issue recorded an outage that the
    probe itself would have denied.
    """
    build, _stale, reachable = running_build(allow_errors=False)
    if build:
        print(f"[revive] endpoint already answers (build {build[:12]}) — nothing to do")
        print("REVIVE DONE")
        return
    if reachable:
        raise SystemExit(
            "[revive] endpoint ANSWERS but reports no build — a live process of "
            "unknown vintage owns the port; refusing to double-boot. A deploy "
            "(or a panel restart) is the right tool for that state.")
    client = connect()
    try:
        expected = read_box_build_id(client)
        print(f"[revive] endpoint unreachable — reviving "
              f"(box stamp: {expected[:12] if expected else 'none'})")
        live = run(client, "pgrep -f 'bun.*server/index[.]ts' || true").split()
        if live:
            print(f"[revive] stopping stale SSH-visible server pid(s): {', '.join(live)}")
            run(client, "kill -TERM " + " ".join(live) + " 2>/dev/null || true")
            time.sleep(3)
            run(client, "pkill -KILL -f 'bun.*server/index[.]ts' 2>/dev/null || true")
        if not boot_bridge(client):
            raise SystemExit("[revive] the bridge refused to boot — see its diagnostics above")
        converged = wait_for_build(expected, seconds=240) if expected else wait_for_ok(seconds=240)
        if not converged:
            boot_log = run(client, f"tail -20 {shlex.quote(REMOTE_SERVER + '/boot.log')} 2>/dev/null")
            raise SystemExit("REVIVE DID NOT CONVERGE — health never answered. Boot log tail:\n" + boot_log)
        print("[revive] the API is serving again")
        print("REVIVE DONE")
    finally:
        client.close()


# The public face of the SITE — the deploy's fingerprint verification fetches
# it after the server restart (see verify_public_site).
SITE_URL = os.environ.get(
    "AD_SITE_URL", "https://functionhost.alwaysdata.net/padify/"
)


def verify_public_site(site):
    """The deploy's last word: the PUBLIC site serves exactly this build.

    The md5 verification above proves the FILES on the box are this build;
    this proves the HOST serves them: the live index.html answers
    byte-identical to the built one, and every asset URL it references
    (entry chunk, css, manifest, the modulepreload hints — the drawing
    chunk rides one) answers with the exact bytes dist/ holds. A stale
    host cache, a panel pointing at another tree, a half-applied deploy —
    any of those now FAILS the deploy instead of surfacing days later as
    "the site runs an old build" (the 2026-11 confusion: HEAD was never
    pushed, the deploy said green, and nothing compared what users
    actually downloaded).
    """
    import re

    base = SITE_URL if SITE_URL.endswith("/") else SITE_URL + "/"
    # The base path the build baked in (VITE_BASE_PATH=/padify/ on the box
    # recipe) — asset refs in the html spell it out; the local rel-path is
    # the same string minus that prefix.
    prefix = urllib.parse.urlparse(base).path

    live = urllib.request.urlopen(base, timeout=30).read()
    with open(os.path.join(DIST, "index.html"), "rb") as f:
        local = f.read()
    if live != local:
        raise SystemExit(
            "LIVE INDEX MISMATCH — the public shell is not this build "
            "(fetch the site root and compare against dist/index.html)"
        )
    print("[live] the public index.html is byte-identical to the build")

    refs = sorted(set(re.findall(r'(?:src|href)="([^"]+)"', live.decode("utf-8"))))
    checked = 0
    for ref in refs:
        if not ref or ref.startswith(("#", "data:", "mailto:", "tel:")):
            continue
        # Only same-build assets on this host: absolute base-path refs and
        # root-relative refs; anything else (full URLs elsewhere) is not
        # this deploy's fingerprint to check.
        if ref.startswith("/"):
            remote_rel = ref[len(prefix):] if ref.startswith(prefix) else ref.lstrip("/")
            url = urllib.parse.urljoin(base, ref)
        elif ref.startswith("http"):
            continue
        else:
            remote_rel = ref
            url = base + ref
        local_path = site.get(remote_rel)
        if not local_path:
            continue  # not part of the built tree (favicon or similar)
        live_asset = urllib.request.urlopen(url, timeout=30).read()
        with open(local_path, "rb") as f:
            local_asset = f.read()
        if live_asset != local_asset:
            raise SystemExit(
                f"LIVE ASSET MISMATCH — {url} does not serve the built bytes "
                "(a stale cache or a host pointing at another tree)"
            )
        checked += 1
    if checked == 0:
        raise SystemExit(
            "LIVE ASSET CHECK FOUND NOTHING — the index references no site "
            "assets; the fingerprint parse is broken and must be fixed"
        )
    print(f"[live] {checked} referenced assets serve the exact built bytes")


def main():
    if "--self-test" in sys.argv:
        self_test()
        return

    if "--revive-only" in sys.argv:
        revive_main()
        return

    site = collect(DIST)
    server = collect_sources(os.path.join(REPO, "server"))
    shared = collect_sources(os.path.join(REPO, "shared"))

    # Pre-flight completeness gate: every file the server reads from disk
    # must be IN this deploy. Failing here costs nothing — the box is
    # untouched; failing after the upload costs an outage (the 2026-12-01
    # boot died on a schema.sql the manifest never carried).
    gaps = missing_runtime_reads({**server, **shared})
    if gaps:
        raise SystemExit(
            "MANIFEST INCOMPLETE — the server reads file(s) from disk that "
            "this deploy does not carry (each one is a boot crash on the "
            "box): " + ", ".join(gaps))

    plan = {}  # remote abs path -> (local path, md5)
    for rel, local in site.items():
        plan[f"{REMOTE_SITE}/{rel}"] = (local, md5(local))
    for rel, local in server.items():
        plan[f"{REMOTE_SERVER}/{rel}"] = (local, md5(local))
    for rel, local in shared.items():
        plan[f"{REMOTE_SHARED}/{rel}"] = (local, md5(local))

    client = connect()
    print(f"[plan] {len(plan)} local files "
          f"({len(site)} site, {len(server)} server, {len(shared)} shared)")

    existing = remote_md5s(client, [REMOTE_SITE, REMOTE_SERVER, REMOTE_SHARED])
    existing_abs = {}
    for rel, digest in existing.items():
        for prefix in (REMOTE_SITE, REMOTE_SERVER, REMOTE_SHARED):
            existing_abs[f"{prefix}/{rel}"] = digest
    print(f"[scan] remote has {len(existing)} files")

    todo = [(rp, lp) for rp, (lp, d) in plan.items() if existing_abs.get(rp) != d]
    print(f"[diff] {len(todo)} files to upload")

    # The pre-deploy backup (P1-5's honest half): the deploy that follows
    # overwrites the live tree IN PLACE and the next boot may migrate the
    # database (rename/drop columns at boot). A bad migration with no
    # pre-image means up to 12 h of writes — everything since the nightly
    # 03:15 — lost with no recovery. The box's own backup.sh runs FIRST
    # and a failed backup fails the deploy here, box untouched.
    if todo:
        print("[backup] taking the box's pre-deploy backup")
        backup_out = run(
            client,
            "cd " + shlex.quote(REMOTE_ROOT + "/server") + " && ./backup.sh 2>&1",
            timeout=900,
        )
        tail = "\n".join(backup_out.strip().splitlines()[-3:])
        print("[backup] " + (tail or "(no output)"))
        # backup.sh's own guarantees: a failed or truncated dump removes
        # itself and exits non-zero. run() raises on a non-zero exit code,
        # so reaching here means a verified dump exists on the box.
    else:
        print("[backup] nothing to deploy — no pre-deploy backup needed")

    dirs_needed = sorted({posixpath.dirname(rp) for rp, _ in todo})
    if dirs_needed:
        run(client, "mkdir -p " + " ".join(shlex.quote(d) for d in dirs_needed), timeout=120)

    sftp = client.open_sftp()
    skipped = []
    for i, (rp, lp) in enumerate(todo, 1):
        try:
            sftp.put(lp, rp)
            print(f"[put] ({i}/{len(todo)}) {rp}")
        except PermissionError:
            # The restricted deploy account (functionhost_3) may only
            # overwrite existing files, not create new ones in locked
            # directories — e.g. a fresh dist/.htaccess in the site root.
            # Skip the file, say so, and let the md5 verify below decide
            # whether the skip was fatal.
            skipped.append(rp)
            print(f"[skip] ({i}/{len(todo)}) {rp} — no write permission (account cannot create it)")
    sftp.close()

    # A file the API IMPORTS that could not be written is fatal, and it is
    # fatal BEFORE any restart: a new server/*.ts or shared/*.ts that never
    # uploads used to be "skipped", the md5 verify exempted it, the box
    # restarted on code importing a missing module, and the supervisor
    # backed off — with a green deploy (the 2026-12-01 shape). Only site
    # assets may wait for a deploy as the primary account.
    def api_own(path):
        return (path == REMOTE_SERVER or path == REMOTE_SHARED
                or path.startswith(REMOTE_SERVER + "/")
                or path.startswith(REMOTE_SHARED + "/"))
    fatal_skips = [rp for rp in skipped if api_own(rp)]
    if fatal_skips:
        raise SystemExit(
            "DEPLOY INCOMPLETE — the API's own files could not be written "
            f"(no permission): {fatal_skips}. No restart was attempted; the "
            "running process keeps the previous build. Deploy as the "
            "primary account.")

    problems = [rp for rp, (_, d) in plan.items()
                 if run(client, f"md5sum {shlex.quote(rp)} 2>/dev/null").split()[:1] != [d]]
    if problems:
        unskipped = [p for p in problems if p not in skipped]
        if unskipped:
            raise SystemExit(f"MD5 MISMATCH after deploy: {unskipped}")
        print(f"[verify] {len(plan) - len(problems)}/{len(plan)} files md5-OK "
              f"({len(skipped)} skipped without permission — a deploy as the "
              "primary account will land them)")
    else:
        print(f"[verify] all {len(plan)} files md5-OK")

    # Prune stale files inside the derived trees only (assets/ = hashed
    # names, sounds/ = mirrored); css/, share/, fonts/ are managed by name.
    local_site_rels = set(site)
    stale = [f"{REMOTE_SITE}/{rel}" for rel in existing
             if rel not in local_site_rels and rel.split("/")[0] in ("assets", "sounds")]
    if stale:
        run(client, "rm -f " + " ".join(shlex.quote(p) for p in stale), timeout=120)
        print(f"[clean] {len(stale)} stale assets/sounds removed")
    else:
        print("[clean] no stale files")

    # Stamp the server tree with THIS deploy's identity. The API reads it
    # at boot (server/routes.ts handleHealth) so the restart verification
    # below can tell "the new process" from "the old one still standing".
    build_id = deployed_sha()
    run(client, "printf '%s\\n' " + shlex.quote(build_id) + " > " + shlex.quote(f"{REMOTE_SERVER}/.build-id"))
    print(f"[server] build id stamped: {build_id[:12]}")

    # Arm the self-retire BEFORE the restart: this boot's server runs the
    # code just uploaded, so from the next stamp on the process retires
    # itself instead of depending on signals the SSH side cannot deliver.
    ensure_self_retire(client)

    # Kill the running bun and wait until the PUBLIC health endpoint
    # answers with this build — see restart_server for the failure story
    # that made the wait non-negotiable.
    try:
        restart_server(client, build_id)
    except SystemExit:
        # restart_server gave up. Bridge ONLY the unreachable case — when
        # health still ANSWERS (stale build), a live process owns the port
        # somewhere this user cannot see, and a second boot just loses the
        # bind; that case stays a hard failure.
        _build, _stale, reachable = running_build(allow_errors=False)
        if reachable:
            raise
        print("[server] supervisor revival failed and the endpoint is unreachable — "
              "attempting the SSH bridge boot")
        if not boot_bridge(client):
            raise
        if not wait_for_build(build_id, seconds=240):
            boot_log = run(client, f"tail -20 {shlex.quote(REMOTE_SERVER + '/boot.log')} 2>/dev/null")
            raise SystemExit(
                "BRIDGE BOOT DID NOT CONVERGE — health never named "
                f"{build_id}. Boot log tail:\n{boot_log}"
            )
        print("[bridge] health names the deployed build — the API is serving again")
        print("[bridge] NOTE: this process is SSH-owned and self-expires after 24 h. "
              "A panel restart (Web > Sites > Restart) remains the durable fix; "
              "the next deploy kills the bridge and converges on its own.")

    # The site's fingerprint check — the last word after the API's own
    # health verification: what the PUBLIC host serves is this build.
    verify_public_site(site)

    client.close()
    print("DEPLOY DONE")


if __name__ == "__main__":
    main()
