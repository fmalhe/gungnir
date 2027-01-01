#!/usr/bin/env python3
"""Validate this Factory tree against the Open Factory Spec v0.2.0 JSON Schemas,
plus the cross-file invariants from SPEC.md that JSON Schema cannot express.

Usage:
  python3 scripts/validate-factory.py [factory-root] [--schemas /path/to/open-factory-spec/schemas]

Needs: pyyaml, jsonschema (with referencing).
"""
import argparse
import json
import pathlib
import re
import sys

import yaml
from jsonschema import Draft202012Validator
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT202012

HERE = pathlib.Path(__file__).resolve().parent
_VENDORED = HERE.parent / "schemas" / "open-factory-spec"
_SIBLING = HERE.parent.parent / "open-factory-spec" / "schemas"
DEFAULT_SCHEMAS = _VENDORED if _VENDORED.is_dir() else _SIBLING


def load_registry(schema_dir):
    registry = Registry()
    schemas = {}
    for p in sorted(schema_dir.glob("*.schema.json")):
        doc = json.loads(p.read_text(encoding="utf-8"))
        schemas[p.name] = doc
        res = Resource.from_contents(doc, default_specification=DRAFT202012)
        registry = registry.with_resource(p.name, res)
        if "$id" in doc:
            registry = registry.with_resource(doc["$id"], res)
    return schemas, registry


def frontmatter(path):
    text = path.read_text(encoding="utf-8").replace("\r\n", "\n").replace("\r", "\n")
    if not text.startswith("---\n"):
        raise ValueError("missing opening --- fence")
    end = text.find("\n---", 3)
    if end == -1:
        raise ValueError("missing closing --- fence")
    fm = yaml.safe_load(text[4:end]) or {}
    body = text[end + 4:]
    body = body.split("\n", 1)[1] if "\n" in body else ""
    return fm, body


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("root", nargs="?", default=str(HERE.parent))
    ap.add_argument("--schemas", default=str(DEFAULT_SCHEMAS))
    args = ap.parse_args()
    root = pathlib.Path(args.root).resolve()
    schema_dir = pathlib.Path(args.schemas).resolve()
    schemas, registry = load_registry(schema_dir)
    errors = []
    checked = 0

    def validate(schema_name, data, label):
        nonlocal checked
        checked += 1
        v = Draft202012Validator(schemas[schema_name], registry=registry)
        for e in sorted(v.iter_errors(data), key=lambda e: list(e.path)):
            loc = "/".join(str(x) for x in e.path)
            errors.append(f"{label}: {loc}: {e.message}")

    factory = yaml.safe_load((root / "factory.yaml").read_text(encoding="utf-8"))
    validate("factory.schema.json", factory, "factory.yaml")

    workers = {}
    for p in sorted((root / "workers").glob("*/worker.md")) if (root / "workers").is_dir() else []:
        name = p.parent.name
        try:
            fm, body = frontmatter(p)
        except ValueError as e:
            errors.append(f"{p.relative_to(root)}: {e}")
            continue
        workers[name] = fm
        validate("worker.schema.json", fm, str(p.relative_to(root)))
        if not fm.get("extends") and not body.strip():
            errors.append(f"{p.relative_to(root)}: worker prompt body is empty")

    automations = {}
    if (root / "automations").is_dir():
        for p in sorted((root / "automations").glob("*/automation.md")):
            try:
                fm, _ = frontmatter(p)
            except ValueError as e:
                errors.append(f"{p.relative_to(root)}: {e}")
                continue
            automations[p.parent.name] = fm
            validate("automation.schema.json", fm, str(p.relative_to(root)))

    scorers = {}
    scorer_names = set()
    if (root / "scorers").is_dir():
        for p in sorted((root / "scorers").glob("*/scorer.md")):
            try:
                fm, body = frontmatter(p)
            except ValueError as e:
                errors.append(f"{p.relative_to(root)}: {e}")
                continue
            scorers[p.parent.name] = fm
            validate("scorer.schema.json", fm, str(p.relative_to(root)))
            if not fm.get("extends") and not body.strip():
                errors.append(f"{p.relative_to(root)}: scorer rubric body is empty")
            if fm.get("name") in scorer_names:
                errors.append(f"{p.relative_to(root)}: duplicate scorer name {fm.get('name')}")
            scorer_names.add(fm.get("name"))

    runners = set()
    if (root / "runners").is_dir():
        for p in sorted((root / "runners").glob("*.y*ml")):
            runners.add(p.stem)
            validate("runner.schema.json", yaml.safe_load(p.read_text(encoding="utf-8")), str(p.relative_to(root)))

    # Cross-file invariants.
    foremen = [n for n, fm in workers.items() if fm.get("workerRole") == "foreman"]
    if len(foremen) != 1:
        errors.append(f"factory must have exactly one foreman, found {foremen}")

    bp = factory.get("blueprint")
    if bp:
        for n, fm in workers.items():
            if "spawnableBy" in fm:
                errors.append(f"workers/{n}/worker.md: spawnableBy is not allowed when a blueprint is declared")
        if bp.get("worker") not in foremen:
            errors.append(f"blueprint.worker {bp.get('worker')!r} must be the foreman")

        all_names = []
        scopes = []

        def collect(scope, owner, nested_workers):
            scopes.append((scope, owner, nested_workers))
            for sname, st in (scope.get("stages") or {}).items():
                all_names.append(sname)
                if "stages" in st:
                    collect(st, st.get("worker"), nested_workers | {st.get("worker")})

        collect(bp, bp.get("worker"), set())
        dup = {n for n in all_names if all_names.count(n) > 1}
        if dup:
            errors.append(f"stage names must be globally unique, duplicates: {sorted(dup)}")

        for scope, owner, nested_workers in scopes:
            siblings = set((scope.get("stages") or {}).keys())
            for t in _targets(scope.get("start", {}).get("to")):
                if t not in siblings:
                    errors.append(f"start.to target {t!r} is not a sibling stage in its scope")
            for sname, st in (scope.get("stages") or {}).items():
                w = st.get("worker")
                if w not in workers:
                    errors.append(f"stage {sname}: worker {w!r} does not exist")
                for t in _targets(st.get("to")):
                    if t != "end" and t not in siblings:
                        errors.append(f"stage {sname}: to target {t!r} is not a sibling stage or 'end'")
                pf = st.get("prompt")
                if isinstance(pf, dict) and "file" in pf and not (root / pf["file"]).is_file():
                    errors.append(f"stage {sname}: prompt file {pf['file']} does not exist")
            if owner in foremen and scope is not bp:
                errors.append("the foreman must not be staffed as the worker of a nested scope")
            if not _reaches_end(scope):
                errors.append(f"end is not reachable from start in scope driven by {owner}")

    for n, fm in list(automations.items()):
        if "stage" in fm:
            if not bp:
                errors.append(f"automations/{n}: targets a stage but there is no blueprint")
            elif fm["stage"] not in all_names:
                errors.append(f"automations/{n}: stage {fm['stage']!r} does not exist")
        if "worker" in fm and fm["worker"] not in workers:
            errors.append(f"automations/{n}: worker {fm['worker']!r} does not exist")

    for n, fm in scorers.items():
        for s in fm.get("stages", []) or []:
            if not bp or s not in all_names:
                errors.append(f"scorers/{n}: stage {s!r} does not exist")
        for w in fm.get("workers", []) or []:
            if w not in workers:
                errors.append(f"scorers/{n}: worker {w!r} does not exist")

    declared = {(r.get("owner"), r.get("name")) for r in factory.get("repositories", [])}
    refs = []
    for fm in [factory.get("workerDefaults", {})] + list(workers.values()):
        if fm.get("runner") and fm["runner"] not in runners and "/" not in fm["runner"]:
            errors.append(f"runner {fm['runner']!r} is not defined in runners/")
    if factory.get("scorerDefaults", {}).get("runner") not in (None, *runners):
        errors.append("scorerDefaults.runner is not defined in runners/")
    for h in factory.get("hooks", []) or []:
        refs.append(h)
        repo = h.get("repository")
        if repo:
            if (repo.get("owner"), repo.get("name")) not in declared:
                errors.append(f"hook repository {repo} is not attached in factory.yaml repositories")
            if h["path"].startswith("/") or ".." in h["path"].split("/"):
                errors.append(f"hook path {h['path']} must be relative without '..'")
            elif not (root / h["path"]).is_dir():
                errors.append(f"hook path {h['path']} does not exist")

    for e in errors:
        print("ERROR", e)
    print(f"Checked {checked} schema documents; {len(errors)} error(s).")
    return 1 if errors else 0


def _targets(to):
    if to is None:
        return []
    if isinstance(to, str):
        return [to]
    return [e.get("stage") for e in to]


def _reaches_end(scope):
    stages = scope.get("stages") or {}
    seen = set()
    stack = list(_targets(scope.get("start", {}).get("to")))
    while stack:
        cur = stack.pop()
        if cur == "end":
            return True
        if cur in seen or cur not in stages:
            continue
        seen.add(cur)
        st = stages[cur]
        if "stages" in st and not _reaches_end(st):
            continue
        stack.extend(_targets(st.get("to")))
    return False


if __name__ == "__main__":
    sys.exit(main())
