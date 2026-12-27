#!/usr/bin/env python3
"""Replay recent commits of a Python repo and compare ways of choosing tests.

    python3 bench/selection/replay.py setup   narwhals
    python3 bench/selection/replay.py run     narwhals
    python3 bench/selection/replay.py confirm narwhals
    python3 bench/selection/replay.py cost    narwhals
    python3 bench/selection/report.py

Throwaway measurement code, not part of testfaf. Standard library only; needs
Linux, Python 3.11, git, uv and strace. For each commit, oldest first, it does:

  full     every test, in 16 fixed shards, untraced. This is the truth.
  shard    the same shards under strace. A shard runs only if the design in
           docs/explore/runtime-trace-selection.md picks it.
  file     one traced process per test file. A file runs only if its trace says so.
  testmon  the same shards with `pytest --testmon`, one data file per shard.

All four share one worker pool in random order, so a busy machine slows them
alike. State carries from commit to commit, as it would in real use. A commit
takes the lock (SELBENCH_LOCK) once and frees it before the next one.
"""

from __future__ import annotations

import contextlib
import fcntl
import gzip
import hashlib
import json
import os
import random
import re
import shutil
import signal
import subprocess
import sys
import time
import tomllib
import xml.etree.ElementTree as ET
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

ROOT = Path(os.environ.get("SELBENCH_DIR", Path.home() / "testfaf-selbench"))
LOCK = os.environ.get("SELBENCH_LOCK", "/tmp/testfaf-heavy.lock")
WORKERS = int(os.environ.get("SELBENCH_WORKERS", "32"))
SHARDS = 16
TIMEOUT = 420
MODES = ("full", "shard", "file", "testmon")
TESTMON = "pytest-testmon==2.4.2"

# `head` pins the newest commit; the replay covers the `commits` before and
# including it, in first-parent order. `sync` runs again when a dependency file changes.
REPOS: dict[str, dict] = {
    "narwhals": {
        "url": "https://github.com/narwhals-dev/narwhals",
        "head": "6959db51", "commits": 20,
        "sync": ["uv", "sync", "--frozen", "--group", "tests", "--group", "plugins", "--group", "core"],
        "args": ["-p", "no:randomly"],
        "ignore": [],
    },
    "strawberry": {
        "url": "https://github.com/strawberry-graphql/strawberry",
        "head": "9bb680d9", "commits": 20,
        "sync": ["uv", "sync", "--frozen"],
        "args": ["-p", "no:codspeed"],
        # Benchmarks, and tests that shell out to mypy, pyright and ty.
        "ignore": ["tests/benchmarks/", "tests/typecheckers/"],
        # Its own order bug: channels tests fail in a process that ran django tests first.
        "apart": (("tests/django/",), ("tests/websockets/", "tests/channels/")),
    },
    "marimo": {
        "url": "https://github.com/marimo-team/marimo",
        "head": "ac497c139", "commits": 20,
        # marimo commits no lockfile: one resolution, capped by date, for all commits.
        "sync": ["uv", "sync", "--group", "test-optional", "--exclude-newer", "2026-12-24"],
        "args": ["-k", "not test_cli", "-m", "not network", "-p", "no:sugar", "--inline-snapshot=disable"],
        # Its CI copies these before testing; some tests read them.
        "copy": {"frontend/index.html": "marimo/_static/index.html", "frontend/public/favicon.ico": "marimo/_static/favicon.ico"},
        "ignore": ["tests/_cli/fixtures/", "tests/_ast/codegen_data/", "tests/_ast/app_data/"],
    },
}

# ---------------------------------------------------------------- selection

# The full-run list from section 5 of the design.
FULL_RUN = re.compile(
    r"""(^|/)(bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock
    |go\.sum|poetry\.lock|uv\.lock|Pipfile\.lock|pdm\.lock|Gemfile\.lock|composer\.lock|packages\.lock\.json
    |[^/]*\.lockfile|flake\.lock|package\.json|pnpm-workspace\.yaml|Cargo\.toml|go\.(mod|work)|pyproject\.toml
    |setup\.(py|cfg)|requirements[^/]*\.txt|Pipfile|Gemfile|[^/]*\.gemspec|composer\.json|pom\.xml
    |(build|settings)\.gradle(\.kts)?|gradle\.properties|[^/]*\.[cf]sproj|Directory\.Build\.props|CMakeLists\.txt
    |[^/]*\.cmake|build\.zig(\.zon)?|tsconfig[^/]*\.json|jsconfig\.json|[^/]*\.config\.[^/]*|vitest\.workspace\.[^/]*
    |bunfig\.toml|\.[^/]*rc(\.[^/]*)?|pytest\.ini|tox\.ini|\.env[^/]*|Dockerfile[^/]*|(docker-)?compose[^/]*\.ya?ml
    |Makefile|\.tool-versions|\.nvmrc|rust-toolchain(\.toml)?|[^/]*\.sql|schema\.prisma)$
    |^conftest\.py$|(^|/)(migrations|migrate|drizzle|alembic)/""",
    re.X,
)
# What a trace cannot see: packages installed before the run.
PYTHON_DEPS = re.compile(r"(^|/)uv\.lock$")


class Diff:
    """Changed paths between two commits, and the entries that came or went."""

    def __init__(self, repo: Path, old: str, new: str):
        rows = git(repo, "diff", "--no-renames", "--name-status", old, new).splitlines()
        pairs = [r.split("\t", 1) for r in rows]
        self.all = [p for _, p in pairs]
        self.stale = {p for s, p in pairs if s != "A"}
        before, after = tree(repo, old), tree(repo, new)
        self.new = after - before
        self.stale |= before - after  # directories that vanished
        self.listed = {os.path.dirname(p) for p in before ^ after}
        self.full_run = [p for p in self.all if FULL_RUN.search(p)]
        self.deps = [p for p in self.all if PYTHON_DEPS.search(p)]

    def hits(self, trace: dict | None) -> str | None:
        """Why this trace is out of date, or None."""
        if trace is None:
            return "no trace"
        for kind, changed in (("read", self.stale), ("probed", self.new), ("listed", self.listed)):
            hit = changed.intersection(trace[kind])
            if hit:
                return f"{kind} {min(hit) or '.'}"
        return None


def tree(repo: Path, sha: str) -> set[str]:
    """Every tracked file and every directory that holds one."""
    out: set[str] = set()
    for path in git(repo, "ls-tree", "-r", "--name-only", sha).splitlines():
        while path and path not in out:
            out.add(path)
            path = os.path.dirname(path)
    return out


# ------------------------------------------------------------------ tracing

SYSCALLS = (
    "open,openat,openat2,creat,stat,lstat,newfstatat,statx,access,faccessat,faccessat2,"
    "readlink,readlinkat,execve,getdents64,chdir,fchdir,"
    # Not needed for selection, but without it strace 6.8 slows some shards as much as if
    # --seccomp-bpf were off (one narwhals sample: 50 s, against 21 s with it). Cause not known.
    "mmap"
)
CALL = re.compile(r'^(\w+)\((.*)\)\s+= (-?\d+)(?:<([^>]*)>)?(?: (E\w+))?')
AT = re.compile(r'^(?:AT_FDCWD|\d+)<([^>]*)>, "((?:[^"\\]|\\.)*)"(.*)')
PLAIN = re.compile(r'^"((?:[^"\\]|\\.)*)"(.*)')
FD = re.compile(r"^\d+<([^>]*)>")
PYC = re.compile(r"__pycache__/([^/.]+)\.[^/]*\.pyc$")
CACHES = re.compile(r"(^|/)(\.git|\.venv|\.testfaf|__pycache__|\.pytest_cache|\.hypothesis|\.mypy_cache|\.ruff_cache)(/|$)")


def strace(out: Path) -> list[str]:
    return ["strace", "-f", "-ff", "--seccomp-bpf", "-qq", "-y", "-e", f"trace={SYSCALLS}", "-e", "signal=none", "-o", str(out)]


def design_strace(out: Path) -> list[str]:
    """The exact command in section 2 of the design. Only its cost is measured."""
    return ["strace", "-f", "--seccomp-bpf", "-qq", "-e", "trace=%file,%desc", "-e", "signal=none", "-o", str(out)]


def parse_trace(folder: Path, root: str) -> dict:
    """Read one process tree's strace logs into read, probed, listed and opened paths."""
    found: dict[str, set[str]] = {"read": set(), "probed": set(), "listed": set(), "opened": set()}
    for log in folder.iterdir():
        cwd = root
        with log.open(errors="replace") as lines:
            for line in lines:
                if root not in line and '("' not in line:
                    continue
                m = CALL.match(line)
                if not m:
                    continue
                name, args, ret, _, err = m.groups()
                if name in ("getdents64", "fchdir"):
                    fd = FD.match(args)
                    if fd and name == "fchdir":
                        cwd = fd[1]
                    elif fd:
                        add(found["listed"], fd[1], root)
                    continue
                at = AT.match(args)
                if at:
                    base, path, rest = at.groups()
                else:
                    plain = PLAIN.match(args)
                    if not plain:
                        continue
                    base, (path, rest) = cwd, plain.groups()
                path = os.path.normpath(os.path.join(base, path)) if path else base
                if err in ("ENOENT", "ENOTDIR"):
                    add(found["probed"], path, root)
                elif not err:
                    if name == "chdir":
                        cwd = path
                    # A pure write is an output. Read-write opens stay inputs, to be safe.
                    if "O_WRONLY" not in rest and name != "creat":
                        add(found["read"], path, root)
                        if name.startswith(("open", "exec")) and "O_DIRECTORY" not in rest:
                            # Importing from bytecode opens only the .pyc; count its source.
                            add(found["opened"], PYC.sub(r"\1.py", path), root)
    return {k: sorted(v) for k, v in found.items()}


def add(into: set[str], path: str, root: str) -> None:
    if path == root:
        into.add("")
    elif path.startswith(root + "/"):
        rel = path[len(root) + 1:]
        if not CACHES.search(rel):
            into.add(rel)


# ------------------------------------------------------------------ running


def git(repo: Path, *args: str) -> str:
    return subprocess.run(["git", "-C", str(repo), *args], check=True, capture_output=True, text=True, timeout=600).stdout


def is_test(repo: str, path: str) -> bool:
    name = path.rsplit("/", 1)[-1]
    return (
        path.startswith("tests/")
        and name.endswith(".py")
        and (name.startswith("test_") or name.endswith("_test.py"))
        and not any(path.startswith(i) for i in REPOS[repo]["ignore"])
    )


def env_for(repo: str, mode: str, tmp: Path) -> dict[str, str]:
    base = ROOT / repo
    home = base / f"home-{mode}"
    home.mkdir(exist_ok=True)
    env = {k: v for k, v in os.environ.items() if not k.startswith(("XDG_", "PYTHON", "PYTEST", "T3", "CLAUDE", "TESTFAF"))}
    return env | {
        "HOME": str(home), "TMPDIR": str(tmp), "CI": "true", "PYTHONHASHSEED": "0",
        "PATH": f"{base / f'venv-{mode}' / 'bin'}:{os.environ['PATH']}",
        "VIRTUAL_ENV": str(base / f"venv-{mode}"),
        "UV_CACHE_DIR": os.environ.get("UV_CACHE_DIR", str(Path.home() / ".cache/uv")),
        # One thread per process, so 32 processes do not become 32 x 56 threads.
        "POLARS_MAX_THREADS": "2", "OMP_NUM_THREADS": "1", "OPENBLAS_NUM_THREADS": "1", "RAYON_NUM_THREADS": "2",
    }


def task(job: dict) -> dict:
    """Run pytest once; return time, results by test, and the trace if asked."""
    repo, mode, files = job["repo"], job["mode"], job["files"]
    cwd = ROOT / repo / f"src-{mode}"
    tmp = Path(ROOT / "tmp" / f"{os.getpid()}-{time.monotonic_ns()}")
    (tmp / "t").mkdir(parents=True)
    (tmp / "s").mkdir()
    xml = tmp / "junit.xml"
    env = env_for(repo, mode, tmp / "t")
    cmd = [str(ROOT / repo / f"venv-{mode}" / "bin/python"), "-m", "pytest", *files, *REPOS[repo]["args"],
           "-p", "no:cacheprovider", "-o", "junit_family=xunit1", f"--junitxml={xml}", *job.get("extra", [])]
    env |= job.get("env", {})
    if job.get("trace"):
        cmd = strace(tmp / "s" / "t") + cmd
    elif job.get("design"):
        cmd = design_strace(tmp / "s" / "t") + cmd
    start = time.monotonic()
    timed_out = False
    with (tmp / "out").open("wb") as out:
        proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=out, stderr=out, start_new_session=True)
        while True:
            pid, status = os.waitpid(proc.pid, os.WNOHANG)
            if pid:
                break
            if time.monotonic() - start > job.get("timeout", TIMEOUT):
                timed_out = True
                os.killpg(proc.pid, signal.SIGKILL)
                _, status = os.waitpid(proc.pid, 0)
                break
            time.sleep(0.02)
        proc.returncode = os.waitstatus_to_exitcode(status)
    wall = time.monotonic() - start
    with contextlib.suppress(ProcessLookupError):
        os.killpg(proc.pid, signal.SIGKILL)  # servers a test left behind
    result = {
        "id": job["id"], "mode": mode, "files": files, "wall": round(wall, 3),
        "exit": proc.returncode, "timed_out": timed_out, "tests": parse_junit(xml),
    }
    if proc.returncode not in (0, 1, 5):
        result["tail"] = (tmp / "out").read_text(errors="replace")[-1500:]
    if job.get("trace"):
        begin = time.monotonic()
        broken = timed_out or proc.returncode not in (0, 1, 5)
        result["trace"] = None if broken else parse_trace(tmp / "s", str(cwd))
        result["parse"] = round(time.monotonic() - begin, 3)
    subprocess.run(["chmod", "-R", "u+rwX", str(tmp)], check=False, capture_output=True)
    shutil.rmtree(tmp, ignore_errors=True)
    return result


def finished(run: dict) -> float:
    """Seconds this run took. Some marimo runs pass every test, then never exit: use pytest's own time."""
    done = re.search(r" in ([\d.]+)s[^\n]*=\s*$", run.get("tail", ""))
    run["hung"] = bool(run["timed_out"] and done)
    return float(done[1]) if run["hung"] else run["wall"]


def parse_junit(path: Path) -> dict[str, dict[str, str]]:
    """{file: {test: outcome}}"""
    out: dict[str, dict[str, str]] = {}
    if not path.exists():
        return out
    for case in ET.parse(path).iter("testcase"):
        kinds = {child.tag: child for child in case}
        outcome = next((k for k in ("error", "failure", "skipped") if k in kinds), "passed")
        if outcome == "skipped" and "xfail" in (kinds["skipped"].get("type") or ""):
            outcome = "xfailed"
        file = case.get("file") or (case.get("classname") or "").replace(".", "/") + ".py"
        out.setdefault(file, {})[f"{case.get('classname')}::{case.get('name')}"] = outcome
    return out


@contextlib.contextmanager
def lock():
    with open(LOCK, "a") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        try:
            yield
        finally:
            # Closing is not enough: pool workers forked meanwhile hold the same open file.
            fcntl.flock(handle, fcntl.LOCK_UN)


# ----------------------------------------------------------------- commands


def commits(repo: str) -> list[str]:
    """The base commit, then the commits to replay, oldest first."""
    cfg = REPOS[repo]
    out = git(ROOT / "repos" / repo, "log", "--first-parent", f"-{cfg['commits'] + 1}", "--format=%H", cfg["head"])
    return out.split()[::-1]


def sync(repo: str, mode: str) -> None:
    env = os.environ | {"UV_PROJECT_ENVIRONMENT": str(ROOT / repo / f"venv-{mode}")}
    cwd = ROOT / repo / f"src-{mode}"
    subprocess.run([*REPOS[repo]["sync"], "--python", "3.13", "-q"], cwd=cwd, env=env, check=True, timeout=1200)
    if mode == "testmon":
        python = str(ROOT / repo / f"venv-{mode}" / "bin/python")
        subprocess.run(["uv", "pip", "install", "-q", "--python", python, TESTMON], check=True, timeout=600)


def setup(repo: str) -> None:
    source = ROOT / "repos" / repo
    if not source.exists():
        source.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["git", "clone", "-q", "--filter=blob:none", REPOS[repo]["url"], str(source)], check=True, timeout=900)
    (ROOT / repo).mkdir(exist_ok=True)
    for mode in MODES:
        checkout = ROOT / repo / f"src-{mode}"
        if not checkout.exists():
            git(source, "worktree", "add", "--detach", str(checkout), commits(repo)[0])
        sync(repo, mode)
        copy_assets(repo, checkout)


def copy_assets(repo: str, checkout: Path) -> None:
    for source, target in REPOS[repo].get("copy", {}).items():
        (checkout / target).parent.mkdir(parents=True, exist_ok=True)
        if not (checkout / target).exists() or (checkout / source).read_bytes() != (checkout / target).read_bytes():
            shutil.copy(checkout / source, checkout / target)


def move(repo: str, sha: str, resync: bool) -> None:
    for mode in MODES:
        git(ROOT / repo / f"src-{mode}", "checkout", "-q", "--force", "--detach", sha)
        copy_assets(repo, ROOT / repo / f"src-{mode}")
        if resync:
            sync(repo, mode)


def packages(repo: str) -> str:
    """What is installed besides the project itself, which a trace cannot see."""
    python = str(ROOT / repo / "venv-full/bin/python")
    out = subprocess.run(["uv", "pip", "freeze", "--exclude-editable", "--python", python], check=True, capture_output=True, text=True, timeout=120)
    return hashlib.sha256(out.stdout.encode()).hexdigest()


def pytest_config(source: Path, sha: str) -> str:
    return json.dumps(tomllib.loads(git(source, "show", f"{sha}:pyproject.toml")).get("tool", {}).get("pytest"), sort_keys=True)


def balance(files: list[str], cost: dict[str, float], shards: list[list[str]], apart: tuple[tuple[str, ...], ...]) -> None:
    """Put each new file on the lightest shard; files already placed never move."""
    placed = {f for s in shards for f in s}
    load = [sum(cost.get(f, 1) for f in s) for s in shards]
    for f in sorted((f for f in files if f not in placed), key=lambda f: -cost.get(f, 1)):
        others = tuple(p for group in apart for p in group if not f.startswith(group)) if f.startswith(sum(apart, ())) else ()
        i = min((i for i, s in enumerate(shards) if not any(o.startswith(others) for o in s)), key=lambda i: load[i])
        shards[i].append(f)
        load[i] += cost.get(f, 1)


def save(path: Path, state: dict) -> None:
    """Replace the file in one step, so a kill cannot leave half of it."""
    part = path.with_suffix(".part")
    part.write_text(json.dumps(state))
    part.replace(path)


def run(repo: str) -> None:
    source, out = ROOT / "repos" / repo, ROOT / repo / "results"
    out.mkdir(exist_ok=True)
    state_file = ROOT / repo / "state.json"
    state = json.loads(state_file.read_text()) if state_file.exists() else {
        "done": [], "shards": [[] for _ in range(SHARDS)], "shard_trace": {}, "file_trace": {}, "cost": {}}
    if state.get("started") not in (None, *state["done"]):
        # testmon's data files may already know that commit, and the checkouts hold saved hypothesis examples.
        sys.exit(f"{repo}: {state['started'][:8]} was cut short. Set SELBENCH_DIR to a new folder, then run setup and start again.")
    if not state["done"]:
        for old in (ROOT / repo).glob("testmon-*.db*"):
            old.unlink()
    order = commits(repo)
    with ProcessPoolExecutor(WORKERS) as pool:
        for index, sha in enumerate(order):
            if sha in state["done"]:
                continue
            with lock():
                began = time.monotonic()
                save(state_file, state | {"started": sha})
                diff = Diff(source, order[index - 1], sha) if index else None
                resync = diff is None or any(re.search(r"(^|/)(pyproject\.toml|uv\.lock)$", p) for p in diff.all)
                move(repo, sha, resync)
                files = sorted(f for f in git(source, "ls-tree", "-r", "--name-only", sha).splitlines() if is_test(repo, f))
                record = step(repo, sha, files, diff, state, pool)
                record |= {"packages": packages(repo), "pytest_config": pytest_config(source, sha)}
                record |= {"sha": sha, "index": index, "resync": resync, "took": round(time.monotonic() - began)}
            with gzip.open(out / f"{index:02d}.json.gz", "wt", compresslevel=3) as handle:
                json.dump(record, handle)
            state["done"].append(sha)
            save(state_file, state)
            picked = {m: len(record["selected"][m]) for m in ("shard", "file")}
            print(f"{repo} {index}/{len(order) - 1} {sha[:8]} files={len(files)} ran={picked} {record['took']}s", flush=True)


def step(repo: str, sha: str, files: list[str], diff: Diff | None, state: dict, pool: ProcessPoolExecutor) -> dict:
    present = set(files)
    shards = [[f for f in s if f in present] for s in state["shards"]]

    # Per-file: trust the trace alone, plus the lockfile it cannot see.
    why_file: dict[str, str] = {}
    for f in files:
        why = "first run" if diff is None else "deps" if diff.deps else diff.hits(state["file_trace"].get(f))
        if why:
            why_file[f] = why
    file_jobs = [{"id": f"file:{f}", "repo": repo, "mode": "file", "files": [f], "trace": True} for f in why_file]

    results: list[dict] = []
    if diff is None:  # The first commit's file times decide the shards.
        random.Random(0).shuffle(file_jobs)
        results += pool.map(task, file_jobs)
        file_jobs = []
        state["cost"] = {r["files"][0]: r["wall"] for r in results}
    before = [set(s) for s in shards]
    balance(files, state["cost"], shards, REPOS[repo].get("apart", ()))
    state["shards"] = shards

    # Per-shard: the design as written, full-run list included.
    why_shard: dict[str, str] = {}
    for i, s in enumerate(shards):
        if diff is None:
            why = "first run"
        elif diff.full_run:
            why = f"full-run list: {diff.full_run[0]}"
        elif set(s) - before[i]:
            why = "new test file"
        else:
            why = diff.hits(state["shard_trace"].get(str(i)))
        if why:
            why_shard[str(i)] = why

    jobs = list(file_jobs)
    for i, s in enumerate(shards):
        if not s:
            continue
        common = {"repo": repo, "files": s}
        jobs.append({**common, "id": f"full:{i}", "mode": "full"})
        if str(i) in why_shard:
            jobs.append({**common, "id": f"shard:{i}", "mode": "shard", "trace": True})
        jobs.append({**common, "id": f"testmon:{i}", "mode": "testmon", "extra": ["--testmon", "--testmon-forceselect"],
                     "env": {"TESTMON_DATAFILE": str(ROOT / repo / f"testmon-{i}.db")}})
    random.Random(sha).shuffle(jobs)
    jobs.sort(key=lambda j: j["mode"] == "file")  # long shards first, so they do not trail
    results += pool.map(task, jobs)

    opened = {r["id"]: r["trace"]["opened"] for r in results if r.get("trace")}
    for r in results:
        trace = r.pop("trace", None)
        if r["mode"] == "file":
            state["file_trace"][r["files"][0]] = trace
        elif r["mode"] == "shard":
            state["shard_trace"][r["id"].split(":")[1]] = trace
    return {
        "files": files, "shards": shards, "runs": results,
        "changed": diff.all if diff else [], "stale": sorted(diff.stale) if diff else [], "opened": opened, "full_run": diff.full_run if diff else [],
        "selected": {"file": why_file, "shard": why_shard},
    }


def confirm(repo: str) -> None:
    """Rerun each possible miss 3 times alone, on both sides of its commit."""
    from report import load, misses

    wanted: dict[tuple[int, str], None] = {}
    for m in misses(load(repo)):
        wanted[(m["index"], m["file"])] = None
    order, answers = commits(repo), {}
    with ProcessPoolExecutor(WORKERS) as pool, lock():
        for index in sorted({i for i, _ in wanted}):
            for side in (index - 1, index):
                move(repo, order[side], True)
                jobs = [{"id": f"{side}|{index}|{f}", "repo": repo, "mode": "full", "files": [f]}
                        for i, f in wanted if i == index for _ in range(3) if (ROOT / repo / "src-full" / f).exists()]
                for r in pool.map(task, jobs):
                    answers.setdefault(r["id"], []).append(r["tests"].get(r["files"][0], {}))
        # Leave the checkouts where the replay left them.
        move(repo, order[-1], True)
    (ROOT / repo / "confirm.json").write_text(json.dumps(answers))
    print(f"{repo}: reran {len(wanted)} files", flush=True)


def cost(repo: str) -> None:
    """Time every shard twice, untraced and traced, and every test file once, at the last commit."""
    shards = json.loads((ROOT / repo / "state.json").read_text())["shards"]
    files = [{"id": f, "repo": repo, "mode": "file", "files": [f], "trace": True} for s in shards for f in s]
    done: list[tuple[str, dict]] = []
    with ProcessPoolExecutor(WORKERS) as pool:
        for again in range(2):
            jobs = [] if again else list(files)
            for i, s in enumerate(shards):
                common = {"id": str(i), "repo": repo, "files": s}
                jobs += [{**common, "mode": "full"}, {**common, "mode": "shard", "trace": True},
                         {**common, "mode": "testmon", "design": True}]
            random.Random(again).shuffle(jobs)
            jobs.sort(key=lambda j: j["mode"] == "file")
            with lock():
                done += [("design" if j.get("design") else j["mode"], r)
                         for j, r in zip(jobs, pool.map(task, [{**j, "timeout": 900} for j in jobs]))]
    # A run that died early looks fast. Keep only runs that ended and ran every test the untraced run did.
    every: dict[str, set[str]] = {}
    for way, r in done:
        for f, tests in r["tests"].items() if way == "full" else ():
            every.setdefault(f, set()).update(tests)
    times: dict[str, dict[str, list[float]]] = {}
    for way, r in done:
        seconds = finished(r)
        short = sum(len(every.get(f, set()) - set(r["tests"].get(f, {}))) for f in r["files"])
        if short or not (r["hung"] or r["exit"] in (0, 1, 5)):
            print(f"{repo}: dropped {way} {r['id']}: exit {r['exit']}, {seconds:.0f} s, {short} tests missing {r.get('tail', '')[-300:]!r}", flush=True)
        else:
            times.setdefault(way, {}).setdefault(r["id"], []).append(seconds)
    (ROOT / repo / "cost.json").write_text(json.dumps(times))
    print(f"{repo}: " + ", ".join(f"{way} {sum(map(sum, t.values())):.0f} s" for way, t in times.items()), flush=True)


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] not in ("setup", "run", "confirm", "cost") or sys.argv[2] not in REPOS:
        sys.exit(__doc__)
    {"setup": setup, "run": run, "confirm": confirm, "cost": cost}[sys.argv[1]](sys.argv[2])
