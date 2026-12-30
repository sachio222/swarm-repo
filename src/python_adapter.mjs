// v1.7.0 First-class zero-pip native Python stdlib AST indexer, RAM overlay checker, and pytest/unittest staging runner.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SWARM_ERROR_CODES, isDeleteTombstone, normalizeAndValidateOverlay } from './contracts.mjs';

const MAX_AST_BUFFER_BYTES = 32 * 1024 * 1024;
const MAX_TEST_BUFFER_BYTES = 64 * 1024 * 1024;

const PYTHON_SKIP_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
  '.venv',
  'venv',
  '__pycache__',
  'node_modules',
  'dist',
  'build',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.nox',
  '.eggs',
  '.swarm-repo',
  '.staging',
  'site-packages',
]);

const PY_TEST_EXCLUDED_BASENAMES = new Set([
  '__init__.py',
  'conftest.py',
  'helpers.py',
  'utils.py',
  'fixtures.py',
]);

const PY_DISCOVER_TEST_FILE_RE = /^(?:test_[^/]+|[^/]+_test)\.py$/;
const PY_IS_TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.py)$/;

const pythonExecCache = new Map();

function toPosix(p) {
  return String(p || '')
    .split(path.sep)
    .join('/')
    .replace(/\\/g, '/');
}

function stripAnsi(s) {
  return String(s || '').replace(/\x1B\[[0-9;]*[A-Za-z]/g, '');
}

function shouldSkipDirName(name) {
  return (
    PYTHON_SKIP_DIRS.has(name) ||
    name.startsWith('.swarm-repo-stage-') ||
    name.endsWith('.egg-info')
  );
}

/**
 * Returns `true` for `.py` paths matching `(^|/)(test_[^/]+\.py|[^/]+_test\.py)$`
 * or inside `tests/` / `test/` (excluding `__init__.py`, `conftest.py`, `helpers.py`, `utils.py`, `fixtures.py`).
 */
export function isPythonTestPath(rel) {
  const norm = toPosix(rel).replace(/^\.\//, '');
  if (!norm.endsWith('.py')) return false;
  if (PY_IS_TEST_FILE_RE.test(norm)) return true;
  const base = path.posix.basename(norm);
  if (PY_TEST_EXCLUDED_BASENAMES.has(base)) return false;
  if (
    norm.startsWith('tests/') ||
    norm.startsWith('test/') ||
    norm.includes('/tests/') ||
    norm.includes('/test/')
  ) {
    return true;
  }
  return false;
}

/**
 * Checks repo/parent virtualenvs first (`.venv/bin/python`, `venv/bin/python`,
 * `.venv/Scripts/python.exe`, `venv/Scripts/python.exe`), then `'python3'`, then `'python'`,
 * verifying Python 3 (`sys.version_info.major == 3`). Caches per `repoRoot`.
 */
export function findPythonExecutable(repoRoot = process.cwd()) {
  const absRoot = path.resolve(repoRoot || process.cwd());
  const cached = pythonExecCache.get(absRoot);
  if (cached && cached.ok && (!path.isAbsolute(cached.bin) || fs.existsSync(cached.bin))) {
    return cached;
  }

  const searchBases = [
    absRoot,
    path.resolve(absRoot, '..'),
    path.resolve(absRoot, '../..'),
  ];
  const venvRelPaths = [
    path.join('.venv', 'bin', 'python'),
    path.join('venv', 'bin', 'python'),
    path.join('.venv', 'Scripts', 'python.exe'),
    path.join('venv', 'Scripts', 'python.exe'),
  ];

  const candidates = [];
  for (const base of searchBases) {
    for (const rel of venvRelPaths) {
      const full = path.join(base, rel);
      if (fs.existsSync(full) && !candidates.includes(full)) {
        candidates.push(full);
      }
    }
  }
  candidates.push('python3', 'python');

  const probeCode =
    'import sys; sys.stdout.write(f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}") if sys.version_info.major == 3 else sys.exit(1)';

  for (const cand of candidates) {
    try {
      const r = spawnSync(cand, ['-c', probeCode], {
        encoding: 'utf8',
        timeout: 5_000,
      });
      if (!r.error && r.status === 0) {
        const version = String(r.stdout || '').trim();
        if (version.startsWith('3.')) {
          const hit = { ok: true, bin: cand, version };
          pythonExecCache.set(absRoot, hit);
          return hit;
        }
      }
    } catch {}
  }

  return { ok: false, bin: null, version: null };
}

/**
 * Fast pure-Node directory walk skipping `.git`, `.venv`, `venv`, `__pycache__`,
 * `node_modules`, `dist`, `build`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`,
 * and JS subprojects containing `package.json`.
 */
export function scanPythonModuleGraph(dirPath, { maxDepth = 3, maxFiles = 50 } = {}) {
  const absDir = path.resolve(dirPath);
  if (!fs.existsSync(absDir)) return { hasPython: false, fileCount: 0, sampleFile: null };

  let count = 0;
  let sampleFile = null;
  function walk(curDir, depth) {
    if (count >= maxFiles || depth > maxDepth) return;
    if (depth > 0) {
      if (fs.existsSync(path.join(curDir, 'package.json'))) return;
      if (fs.existsSync(path.join(curDir, 'pyvenv.cfg'))) return;
    }
    let entries;
    try {
      entries = fs
        .readdirSync(curDir, { withFileTypes: true })
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (count >= maxFiles) return;
      if (shouldSkipDirName(entry.name)) continue;
      const fullPath = path.join(curDir, entry.name);
      if (entry.isFile() && entry.name.endsWith('.py')) {
        count += 1;
        if (!sampleFile) sampleFile = toPosix(path.relative(absDir, fullPath));
      } else if (entry.isDirectory() && depth < maxDepth) {
        walk(fullPath, depth + 1);
      }
    }
  }

  walk(absDir, 0);
  return { hasPython: count > 0, fileCount: count, sampleFile };
}

const PY_INDEX_SCRIPT = String.raw`
import ast
import json
import os
import sys

SKIP_DIRS = {
    ".git", ".hg", ".svn", ".venv", "venv", "__pycache__",
    "node_modules", "dist", "build", ".pytest_cache",
    ".mypy_cache", ".ruff_cache", ".tox", ".nox", ".eggs",
    ".swarm-repo", ".staging", "site-packages",
}

def walk_py_files(repo_root):
    sources = {}
    for dirpath, dirnames, filenames in os.walk(repo_root, topdown=True):
        kept = []
        for d in sorted(dirnames):
            if d in SKIP_DIRS or d.startswith(".swarm-repo-stage-") or d.endswith(".egg-info"):
                continue
            sub_abs = os.path.join(dirpath, d)
            if os.path.isfile(os.path.join(sub_abs, "pyvenv.cfg")):
                continue
            if os.path.isfile(os.path.join(sub_abs, "package.json")):
                continue
            kept.append(d)
        dirnames[:] = kept
        for fn in sorted(filenames):
            if not fn.endswith(".py"):
                continue
            full = os.path.join(dirpath, fn)
            rel = os.path.relpath(full, repo_root).replace("\\", "/")
            try:
                with open(full, "r", encoding="utf-8", errors="replace") as fh:
                    sources[rel] = fh.read()
            except OSError:
                continue
    return sources

def unparse_safe(node):
    if node is None:
        return ""
    try:
        return ast.unparse(node)
    except Exception:
        return "..."

def format_default(node):
    if isinstance(node, ast.Constant):
        txt = unparse_safe(node)
        if "\n" not in txt and len(txt) <= 28:
            return txt
    return "..."

def format_arg(arg_node, default_node=None):
    out = arg_node.arg
    if arg_node.annotation is not None:
        out += f": {unparse_safe(arg_node.annotation)}"
    if default_node is not None:
        out += f" = {format_default(default_node)}"
    return out

def format_arguments(args):
    parts = []
    posonly = list(getattr(args, "posonlyargs", []))
    regular = list(args.args)
    all_pos = posonly + regular
    defaults = list(args.defaults)
    pad = len(all_pos) - len(defaults)
    padded_defaults = [None] * pad + defaults

    for idx, a in enumerate(posonly):
        parts.append(format_arg(a, padded_defaults[idx]))
    if posonly:
        parts.append("/")

    for idx, a in enumerate(regular):
        parts.append(format_arg(a, padded_defaults[len(posonly) + idx]))

    if args.vararg is not None:
        va = f"*{args.vararg.arg}"
        if args.vararg.annotation is not None:
            va += f": {unparse_safe(args.vararg.annotation)}"
        parts.append(va)
    elif args.kwonlyargs:
        parts.append("*")

    for kw_arg, kw_def in zip(args.kwonlyargs, args.kw_defaults):
        parts.append(format_arg(kw_arg, kw_def))

    if args.kwarg is not None:
        ka = f"**{args.kwarg.arg}"
        if args.kwarg.annotation is not None:
            ka += f": {unparse_safe(args.kwarg.annotation)}"
        parts.append(ka)

    return ", ".join(parts)

def format_func_stub(fn_node, indent=""):
    lines = []
    for dec in fn_node.decorator_list:
        d_txt = unparse_safe(dec)
        base_dec = d_txt.split("(")[0].split(".")[-1]
        if base_dec in ("property", "classmethod", "staticmethod", "abstractmethod", "overload"):
            lines.append(f"{indent}@{d_txt}")
    prefix = "async def " if isinstance(fn_node, ast.AsyncFunctionDef) else "def "
    ret = f" -> {unparse_safe(fn_node.returns)}" if fn_node.returns is not None else ""
    lines.append(f"{indent}{prefix}{fn_node.name}({format_arguments(fn_node.args)}){ret}: ...")
    return "\n".join(lines)

def format_class_stub(cls_node):
    header_lines = []
    for dec in cls_node.decorator_list:
        d_txt = unparse_safe(dec)
        if "dataclass" in d_txt:
            header_lines.append(f"@{d_txt}")
    base_parts = [unparse_safe(b) for b in cls_node.bases]
    for kw in cls_node.keywords:
        if kw.arg:
            base_parts.append(f"{kw.arg}={unparse_safe(kw.value)}")
        else:
            base_parts.append(f"**{unparse_safe(kw.value)}")
    bases_str = f"({', '.join(base_parts)})" if base_parts else ""

    body_lines = []
    method_count = 0
    for item in cls_node.body:
        if isinstance(item, ast.AnnAssign) and isinstance(item.target, ast.Name):
            fname = item.target.id
            ann = unparse_safe(item.annotation)
            suffix = f" = {format_default(item.value)}" if item.value is not None else ""
            body_lines.append(f"    {fname}: {ann}{suffix}")
        elif isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
            mname = item.name
            is_dunder_keep = mname in (
                "__init__", "__new__", "__call__", "__enter__", "__exit__",
                "__aenter__", "__aexit__", "__len__", "__iter__", "__getitem__",
            )
            if not is_dunder_keep and mname.startswith("_"):
                continue
            if method_count < 20:
                body_lines.append(format_func_stub(item, indent="    "))
                method_count += 1

    if not body_lines:
        header_lines.append(f"class {cls_node.name}{bases_str}: ...")
        return "\n".join(header_lines)
    header_lines.append(f"class {cls_node.name}{bases_str}:")
    header_lines.extend(body_lines)
    return "\n".join(header_lines)

def build_pyi_stub(tree, is_init=False):
    lines = []
    type_alias_cls = getattr(ast, "TypeAlias", None)
    for stmt in tree.body:
        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            lines.append(format_func_stub(stmt))
        elif isinstance(stmt, ast.ClassDef):
            lines.append(format_class_stub(stmt))
        elif type_alias_cls is not None and isinstance(stmt, type_alias_cls):
            txt = unparse_safe(stmt)
            lines.append(txt if len(txt) <= 120 and "\n" not in txt else f"type {unparse_safe(stmt.name)} = ...")
        elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name):
            vname = stmt.target.id
            if vname.startswith("_") and vname != "__all__":
                continue
            ann = unparse_safe(stmt.annotation)
            suffix = f" = {format_default(stmt.value)}" if stmt.value is not None else ""
            lines.append(f"{vname}: {ann}{suffix}")
        elif isinstance(stmt, ast.Assign):
            for tgt in stmt.targets:
                if isinstance(tgt, ast.Name):
                    vname = tgt.id
                    if vname == "__all__":
                        txt = unparse_safe(stmt)
                        if "\n" not in txt and len(txt) <= 120:
                            lines.append(txt)
                        continue
                    if vname.startswith("_"):
                        continue
                    lines.append(f"{vname} = {format_default(stmt.value)}")
        elif is_init and isinstance(stmt, ast.ImportFrom):
            mod = "." * (stmt.level or 0) + (stmt.module or "")
            names = ", ".join(
                f"{a.name} as {a.asname}" if a.asname else a.name
                for a in stmt.names
            )
            lines.append(f"from {mod} import {names}")
    return "\n".join(lines)

def is_type_checking_guard(test_node):
    if isinstance(test_node, ast.Name) and test_node.id == "TYPE_CHECKING":
        return True
    if isinstance(test_node, ast.Attribute) and test_node.attr == "TYPE_CHECKING":
        return True
    return False

def main():
    repo_root = sys.argv[1]
    sources = walk_py_files(repo_root)
    py_set = set(sources.keys())
    has_src_dir = any(p.startswith("src/") for p in py_set)
    search_roots = ["", "src/"] if has_src_dir else [""]

    def resolve_abs_mod(mod_name):
        if not mod_name:
            return None
        rel_mod = mod_name.replace(".", "/")
        for pfx in search_roots:
            cand_py = f"{pfx}{rel_mod}.py"
            if cand_py in py_set:
                return cand_py
            cand_init = f"{pfx}{rel_mod}/__init__.py"
            if cand_init in py_set:
                return cand_init
        return None

    files_out = {}
    for rel in sorted(py_set):
        src = sources[rel]
        line_count = len(src.split("\n"))
        local_set = set()
        runtime_set = set()
        external_set = set()

        def add_local(target_rel, type_only):
            if target_rel and target_rel != rel:
                local_set.add(target_rel)
                if not type_only:
                    runtime_set.add(target_rel)

        try:
            tree = ast.parse(src, filename=rel)
            stub = build_pyi_stub(tree, is_init=rel.endswith("__init__.py"))

            def walk_import_node(node, type_only=False):
                if isinstance(node, ast.If):
                    tc = type_only or is_type_checking_guard(node.test)
                    for b_node in node.body:
                        walk_import_node(b_node, tc)
                    for e_node in node.orelse:
                        walk_import_node(e_node, type_only)
                    return
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        res = resolve_abs_mod(alias.name)
                        if res:
                            add_local(res, type_only)
                        else:
                            external_set.add(alias.name)
                    return
                if isinstance(node, ast.ImportFrom):
                    lvl = node.level or 0
                    if lvl > 0:
                        dir_parts = rel.split("/")[:-1]
                        up = lvl - 1
                        if up <= len(dir_parts):
                            base_parts = dir_parts[: len(dir_parts) - up]
                            mod_parts = base_parts + (node.module.split(".") if node.module else [])
                            mod_prefix = "/".join(mod_parts)
                            unmatched_aliases = 0
                            for alias in node.names:
                                if alias.name == "*":
                                    unmatched_aliases += 1
                                    continue
                                c_base = f"{mod_prefix}/{alias.name}" if mod_prefix else alias.name
                                matched_this = False
                                for cand in (f"{c_base}.py", f"{c_base}/__init__.py"):
                                    if cand in py_set:
                                        add_local(cand, type_only)
                                        matched_this = True
                                        break
                                if not matched_this:
                                    unmatched_aliases += 1
                            if unmatched_aliases > 0:
                                if mod_prefix:
                                    for cand in (f"{mod_prefix}.py", f"{mod_prefix}/__init__.py"):
                                        if cand in py_set:
                                            add_local(cand, type_only)
                                            break
                                elif "__init__.py" in py_set:
                                    add_local("__init__.py", type_only)
                    elif node.module:
                        mname = node.module
                        found_local = False
                        unmatched_aliases = 0
                        for alias in node.names:
                            if alias.name == "*":
                                unmatched_aliases += 1
                                continue
                            sub_res = resolve_abs_mod(f"{mname}.{alias.name}")
                            if sub_res:
                                add_local(sub_res, type_only)
                                found_local = True
                            else:
                                unmatched_aliases += 1
                        base_res = resolve_abs_mod(mname)
                        if base_res:
                            found_local = True
                            if unmatched_aliases > 0:
                                add_local(base_res, type_only)
                        if not found_local:
                            external_set.add(mname)
                    return
                for child in ast.iter_child_nodes(node):
                    walk_import_node(child, type_only)

            walk_import_node(tree, False)
        except (SyntaxError, ValueError) as err:
            stub = f"# SyntaxError: {getattr(err, 'msg', str(err))} (line {getattr(err, 'lineno', 1) or 1})"

        files_out[rel] = {
            "path": rel,
            "lines": line_count,
            "local_imports": sorted(local_set),
            "runtime_imports": sorted(runtime_set),
            "external_imports": sorted(external_set),
            "importers": [],
            "exports_dts": stub,
        }

    for caller, info in files_out.items():
        for dep in info["local_imports"]:
            if dep in files_out:
                files_out[dep]["importers"].append(caller)
    for info in files_out.values():
        info["importers"].sort()

    sys.stdout.write(json.dumps({"files": files_out}))

if __name__ == "__main__":
    main()
`;

/**
 * Indexes a Python repository with Python 3 stdlib `ast`, emitting `.pyi`-style export stubs,
 * resolved local/runtime/external imports, and reverse `importers`.
 */
export function indexPythonRepo(repoRoot) {
  const t0 = performance.now();
  const absRepo = path.resolve(repoRoot);
  const pyExec = findPythonExecutable(absRepo);
  if (!pyExec.ok) {
    return {
      ok: false,
      adapter: 'python',
      synthesized_js_mode: false,
      repo: absRepo,
      error: 'Python 3 executable not found.',
      elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      file_count: 0,
      files: {},
    };
  }

  const r = spawnSync(pyExec.bin, ['-c', PY_INDEX_SCRIPT, absRepo], {
    encoding: 'utf8',
    maxBuffer: MAX_AST_BUFFER_BYTES,
    timeout: 60_000,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
  });

  if (r.error || r.status !== 0) {
    return {
      ok: false,
      adapter: 'python',
      synthesized_js_mode: false,
      repo: absRepo,
      error: String(r.stderr || r.error?.message || 'Python AST indexer failed').trim(),
      elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      file_count: 0,
      files: {},
    };
  }

  const parsed = JSON.parse(r.stdout || '{"files":{}}');
  const files = parsed.files || {};
  return {
    ok: true,
    adapter: 'python',
    synthesized_js_mode: false,
    repo: absRepo,
    elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
    file_count: Object.keys(files).length,
    files,
  };
}

const PY_CHECK_SCRIPT = String.raw`
import ast
import json
import os
import sys

SKIP_DIRS = {
    ".git", ".hg", ".svn", ".venv", "venv", "__pycache__",
    "node_modules", "dist", "build", ".pytest_cache",
    ".mypy_cache", ".ruff_cache", ".tox", ".nox", ".eggs",
    ".swarm-repo", ".staging", "site-packages",
}

MODULE_DUNDERS = {
    "__name__", "__doc__", "__package__", "__loader__", "__spec__",
    "__path__", "__file__", "__cached__", "__builtins__", "__dict__", "__all__",
}

def walk_py_files(repo_root):
    sources = {}
    if not os.path.isdir(repo_root):
        return sources
    for dirpath, dirnames, filenames in os.walk(repo_root, topdown=True):
        kept = []
        for d in sorted(dirnames):
            if d in SKIP_DIRS or d.startswith(".swarm-repo-stage-") or d.endswith(".egg-info"):
                continue
            sub_abs = os.path.join(dirpath, d)
            if os.path.isfile(os.path.join(sub_abs, "pyvenv.cfg")):
                continue
            if os.path.isfile(os.path.join(sub_abs, "package.json")):
                continue
            kept.append(d)
        dirnames[:] = kept
        for fn in sorted(filenames):
            if not fn.endswith(".py"):
                continue
            full = os.path.join(dirpath, fn)
            rel = os.path.relpath(full, repo_root).replace("\\", "/")
            try:
                with open(full, "r", encoding="utf-8", errors="replace") as fh:
                    sources[rel] = fh.read()
            except OSError:
                continue
    return sources

def collect_target_names(target, out_set):
    if isinstance(target, ast.Name):
        out_set.add(target.id)
    elif isinstance(target, (ast.Tuple, ast.List)):
        for elt in target.elts:
            collect_target_names(elt, out_set)
    elif isinstance(target, ast.Starred):
        collect_target_names(target.value, out_set)

def extract_str_elements(val_node, out_set):
    if isinstance(val_node, (ast.List, ast.Tuple, ast.Set)):
        for elt in val_node.elts:
            if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
                out_set.add(elt.value)
    elif isinstance(val_node, ast.BinOp) and isinstance(val_node.op, ast.Add):
        extract_str_elements(val_node.left, out_set)
        extract_str_elements(val_node.right, out_set)

def is_overload_decorated(fn_node):
    for dec in fn_node.decorator_list:
        if isinstance(dec, ast.Name) and dec.id == "overload":
            return True
        if isinstance(dec, ast.Attribute) and dec.attr == "overload":
            return True
    return False

def make_func_sig(fn_node):
    args = fn_node.args
    posonly_names = [a.arg for a in getattr(args, "posonlyargs", [])]
    pos_or_kw_names = [a.arg for a in args.args]
    all_pos = posonly_names + pos_or_kw_names
    max_pos = len(all_pos)
    min_pos = max(0, max_pos - len(args.defaults))
    kwonly_all = {a.arg for a in args.kwonlyargs}
    kwonly_req = [a.arg for a, d in zip(args.kwonlyargs, args.kw_defaults) if d is None]
    return {
        "name": fn_node.name,
        "n_posonly": len(posonly_names),
        "all_pos_names": all_pos,
        "min_pos": min_pos,
        "max_pos": max_pos,
        "kwonly_all": kwonly_all,
        "kwonly_req": kwonly_req,
        "has_vararg": args.vararg is not None,
        "has_kwarg": args.kwarg is not None,
        "overloaded": is_overload_decorated(fn_node),
    }

def merge_func_sigs(existing, incoming):
    return {
        "name": existing["name"],
        "n_posonly": min(existing["n_posonly"], incoming["n_posonly"]),
        "all_pos_names": existing["all_pos_names"] if len(existing["all_pos_names"]) >= len(incoming["all_pos_names"]) else incoming["all_pos_names"],
        "min_pos": min(existing["min_pos"], incoming["min_pos"]),
        "max_pos": max(existing["max_pos"], incoming["max_pos"]),
        "kwonly_all": existing["kwonly_all"] | incoming["kwonly_all"],
        "kwonly_req": [k for k in existing["kwonly_req"] if k in incoming["kwonly_req"]],
        "has_vararg": existing["has_vararg"] or incoming["has_vararg"],
        "has_kwarg": existing["has_kwarg"] or incoming["has_kwarg"],
        "overloaded": True,
    }

def catches_import_error(try_node):
    for h in getattr(try_node, "handlers", ()):
        if h.type is None:
            return True
        names = set()
        if isinstance(h.type, ast.Name):
            names.add(h.type.id)
        elif isinstance(h.type, ast.Tuple):
            for elt in h.type.elts:
                if isinstance(elt, ast.Name):
                    names.add(elt.id)
        if names & {"ImportError", "ModuleNotFoundError", "Exception", "BaseException"}:
            return True
    return False

def register_local_roots(rel_paths, has_src_init):
    roots = set()
    for rel in rel_paths:
        if not rel.endswith(".py"):
            continue
        parts = rel.split("/")
        if len(parts) == 1:
            stem = parts[0][:-3]
            if stem and stem != "__init__":
                roots.add(stem)
        elif parts[0] == "src":
            if len(parts) == 2:
                stem = parts[1][:-3]
                if stem and stem != "__init__":
                    roots.add(stem)
                elif stem == "__init__":
                    roots.add("src")
            else:
                roots.add(parts[1])
                if has_src_init:
                    roots.add("src")
        else:
            roots.add(parts[0])
    return roots

def main():
    payload = json.loads(sys.stdin.read() or "{}")
    repo_root = payload.get("repo", "")
    overlay = payload.get("overlay") or {}

    overlay_errors = []
    downstream_errors = []
    seen_diags = set()

    def push_diag(rel_file, lineno, msg):
        line_num = int(lineno or 1)
        key = (rel_file, line_num, msg)
        if key in seen_diags:
            return
        seen_diags.add(key)
        item = {"file": rel_file, "line": line_num, "msg": msg}
        if rel_file in overlay:
            overlay_errors.append(item)
        else:
            downstream_errors.append(item)

    # Validate .json overlay syntax when present
    for rel in sorted(overlay.keys()):
        val = overlay[rel]
        if val is not None and rel.endswith(".json"):
            try:
                json.loads(val)
            except json.JSONDecodeError as exc:
                push_diag(rel, exc.lineno or 1, f"JsonSyntaxError: {exc.msg}")

    disk_py = walk_py_files(repo_root)
    all_historical_py = set(disk_py.keys()) | {k for k in overlay.keys() if k.endswith(".py")}
    has_src_init = ("src/__init__.py" in disk_py and overlay.get("src/__init__.py", True) is not None) or (
        isinstance(overlay.get("src/__init__.py"), str)
    )
    known_local_roots = register_local_roots(all_historical_py, has_src_init)

    vfs = dict(disk_py)
    deleted_py = set()
    for rel, content in overlay.items():
        if not rel.endswith(".py"):
            continue
        if content is None:
            vfs.pop(rel, None)
            deleted_py.add(rel)
        else:
            vfs[rel] = str(content)

    vfs_keys = set(vfs.keys())
    has_src_layout = any(p.startswith("src/") for p in all_historical_py)
    search_roots = ["", "src/"] if has_src_layout else [""]

    def resolve_abs_mod(mod_name):
        if not mod_name:
            return None
        rel_mod = mod_name.replace(".", "/")
        for pfx in search_roots:
            cand_py = f"{pfx}{rel_mod}.py"
            if cand_py in vfs_keys:
                return cand_py
            cand_init = f"{pfx}{rel_mod}/__init__.py"
            if cand_init in vfs_keys:
                return cand_init
        return None

    def is_namespace_pkg_dir(mod_name):
        if not mod_name:
            return False
        rel_dir = mod_name.replace(".", "/") + "/"
        for pfx in search_roots:
            full_pfx = f"{pfx}{rel_dir}"
            if any(p.startswith(full_pfx) for p in vfs_keys):
                return True
        return False

    def resolve_rel_base(caller_rel, level, module_str):
        dir_parts = caller_rel.split("/")[:-1]
        up = level - 1
        if up > len(dir_parts):
            return None
        base_parts = dir_parts[: len(dir_parts) - up]
        mod_parts = base_parts + (module_str.split(".") if module_str else [])
        return "/".join(mod_parts)

    trees = {}
    parse_failed = set()
    for rel in sorted(vfs_keys):
        try:
            trees[rel] = ast.parse(vfs[rel], filename=rel)
        except (SyntaxError, ValueError) as exc:
            parse_failed.add(rel)
            push_diag(rel, getattr(exc, "lineno", 1) or 1, f"PySyntaxError: {getattr(exc, 'msg', str(exc))}")

    raw_mod_table = {}
    type_alias_cls = getattr(ast, "TypeAlias", None)
    try_types = (ast.Try, getattr(ast, "TryStar", ast.Try))

    for rel in sorted(vfs_keys):
        if rel in parse_failed:
            raw_mod_table[rel] = {
                "names": set(),
                "funcs": {},
                "reexports": {},
                "wildcards": [],
                "dynamic": True,
            }
            continue

        names = set()
        funcs = {}
        reexports = {}
        wildcards = []
        dynamic = False

        def scan_top_stmts(stmts):
            nonlocal dynamic
            for st in stmts:
                if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    names.add(st.name)
                    if st.name == "__getattr__":
                        dynamic = True
                    sig = make_func_sig(st)
                    if st.name in funcs:
                        if funcs[st.name]["overloaded"] and not sig["overloaded"]:
                            funcs[st.name] = sig
                        else:
                            funcs[st.name] = merge_func_sigs(funcs[st.name], sig)
                    else:
                        funcs[st.name] = sig
                elif isinstance(st, ast.ClassDef):
                    names.add(st.name)
                    funcs.pop(st.name, None)
                elif type_alias_cls is not None and isinstance(st, type_alias_cls):
                    if isinstance(st.name, ast.Name):
                        names.add(st.name.id)
                elif isinstance(st, ast.Assign):
                    for tgt in st.targets:
                        collect_target_names(tgt, names)
                        if isinstance(tgt, ast.Name):
                            funcs.pop(tgt.id, None)
                            if tgt.id == "__all__":
                                extract_str_elements(st.value, names)
                elif isinstance(st, ast.AnnAssign):
                    collect_target_names(st.target, names)
                    if isinstance(st.target, ast.Name):
                        funcs.pop(st.target.id, None)
                        if st.target.id == "__all__" and st.value is not None:
                            extract_str_elements(st.value, names)
                elif isinstance(st, ast.AugAssign):
                    collect_target_names(st.target, names)
                    if isinstance(st.target, ast.Name) and st.target.id == "__all__":
                        extract_str_elements(st.value, names)
                elif isinstance(st, ast.Import):
                    for alias in st.names:
                        bname = alias.asname if alias.asname else alias.name.split(".")[0]
                        names.add(bname)
                        funcs.pop(bname, None)
                elif isinstance(st, ast.ImportFrom):
                    lvl = st.level or 0
                    src_mod_rel = None
                    mod_prefix = None
                    if lvl > 0:
                        mod_prefix = resolve_rel_base(rel, lvl, st.module)
                        if mod_prefix is not None:
                            if mod_prefix:
                                for cand in (f"{mod_prefix}.py", f"{mod_prefix}/__init__.py"):
                                    if cand in vfs_keys:
                                        src_mod_rel = cand
                                        break
                            elif "__init__.py" in vfs_keys:
                                src_mod_rel = "__init__.py"
                    elif st.module:
                        top = st.module.split(".")[0]
                        if top in known_local_roots:
                            src_mod_rel = resolve_abs_mod(st.module)

                    for alias in st.names:
                        if alias.name == "*":
                            if src_mod_rel and src_mod_rel != rel:
                                wildcards.append(src_mod_rel)
                            else:
                                dynamic = True
                        else:
                            bname = alias.asname or alias.name
                            names.add(bname)
                            funcs.pop(bname, None)
                            # Check if alias is a submodule first; otherwise record symbol re-export
                            is_submod = False
                            if lvl > 0 and mod_prefix is not None:
                                c_base = f"{mod_prefix}/{alias.name}" if mod_prefix else alias.name
                                if f"{c_base}.py" in vfs_keys or f"{c_base}/__init__.py" in vfs_keys:
                                    is_submod = True
                            elif lvl == 0 and st.module:
                                if resolve_abs_mod(f"{st.module}.{alias.name}") is not None:
                                    is_submod = True
                            if not is_submod and src_mod_rel and src_mod_rel != rel:
                                reexports[bname] = (src_mod_rel, alias.name)
                elif isinstance(st, ast.If):
                    scan_top_stmts(st.body)
                    scan_top_stmts(st.orelse)
                elif isinstance(st, try_types):
                    scan_top_stmts(st.body)
                    for h in st.handlers:
                        scan_top_stmts(h.body)
                    scan_top_stmts(st.orelse)
                    scan_top_stmts(st.finalbody)
                elif isinstance(st, (ast.With, ast.AsyncWith)):
                    scan_top_stmts(st.body)
                elif hasattr(ast, "Match") and isinstance(st, ast.Match):
                    for case in st.cases:
                        scan_top_stmts(case.body)
                elif isinstance(st, ast.Expr) and isinstance(st.value, ast.Call):
                    txt = ""
                    try:
                        txt = ast.unparse(st.value.func)
                    except Exception:
                        pass
                    if txt in ("globals().update", "locals().update", "exec"):
                        dynamic = True

        scan_top_stmts(trees[rel].body)
        raw_mod_table[rel] = {
            "names": names,
            "funcs": funcs,
            "reexports": reexports,
            "wildcards": wildcards,
            "dynamic": dynamic,
        }

    resolved_exports_cache = {}

    def get_mod_exports(target_rel, trail=frozenset()):
        if target_rel in resolved_exports_cache:
            return resolved_exports_cache[target_rel]
        raw = raw_mod_table.get(target_rel)
        if not raw:
            return {"names": set(), "funcs": {}, "dynamic": True}
        if target_rel in trail:
            return {"names": set(raw["names"]), "funcs": dict(raw["funcs"]), "dynamic": raw["dynamic"]}

        next_trail = trail | {target_rel}
        names = set(raw["names"])
        funcs = dict(raw["funcs"])
        dynamic = raw["dynamic"]

        for w_rel in raw["wildcards"]:
            w_exp = get_mod_exports(w_rel, next_trail)
            names |= w_exp["names"]
            for fn_k, fn_v in w_exp["funcs"].items():
                if fn_k not in funcs:
                    funcs[fn_k] = fn_v
            if w_exp["dynamic"]:
                dynamic = True

        for bname, (src_rel, orig_name) in raw["reexports"].items():
            if bname in raw["funcs"]:
                continue
            s_exp = get_mod_exports(src_rel, next_trail)
            if orig_name in s_exp["funcs"]:
                funcs[bname] = s_exp["funcs"][orig_name]

        out = {"names": names, "funcs": funcs, "dynamic": dynamic}
        if not trail:
            resolved_exports_cache[target_rel] = out
        return out

    def check_call_arity(rel_file, call_node, display_name, sig):
        if sig["has_vararg"] or sig["has_kwarg"]:
            return
        has_star = any(isinstance(a, ast.Starred) for a in call_node.args)
        has_kwstar = any(kw.arg is None for kw in call_node.keywords)
        n_pos = len(call_node.args)
        kw_names = {kw.arg for kw in call_node.keywords if kw.arg is not None}
        min_pos = sig["min_pos"]
        max_pos = sig["max_pos"]
        exp_str = str(min_pos) if min_pos == max_pos else f"{min_pos}..{max_pos}"

        if not has_star and n_pos > max_pos:
            push_diag(
                rel_file,
                call_node.lineno,
                f"PyTypeError: Call to '{display_name}()' passes {n_pos} positional arg(s), expected {exp_str}",
            )
            return

        if not has_star and not has_kwstar:
            if sig["overloaded"]:
                if n_pos + len(kw_names) < min_pos:
                    push_diag(
                        rel_file,
                        call_node.lineno,
                        f"PyTypeError: Call to '{display_name}()' passes {n_pos} positional arg(s), expected {exp_str}",
                    )
                return

            missing_pos = []
            for idx in range(min_pos):
                if idx < n_pos:
                    continue
                pname = sig["all_pos_names"][idx]
                if idx >= sig["n_posonly"] and pname in kw_names:
                    continue
                missing_pos.append(pname)

            if missing_pos:
                push_diag(
                    rel_file,
                    call_node.lineno,
                    f"PyTypeError: Call to '{display_name}()' passes {n_pos} positional arg(s), expected {exp_str}",
                )
                return

            for rk in sig["kwonly_req"]:
                if rk not in kw_names:
                    push_diag(
                        rel_file,
                        call_node.lineno,
                        f"PyTypeError: Call to '{display_name}()' missing required keyword-only argument '{rk}'",
                    )
                    return

    # Full AST linkage & function call arity check across all virtual .py files
    for rel in sorted(trees.keys()):
        tree = trees[rel]

        def check_expr(expr, env):
            if expr is None:
                return
            if isinstance(expr, ast.Call):
                check_expr(expr.func, env)
                for a in expr.args:
                    check_expr(a, env)
                for kw in expr.keywords:
                    check_expr(kw.value, env)

                if isinstance(expr.func, ast.Name) and expr.func.id in env:
                    b = env[expr.func.id]
                    if b[0] == "func":
                        check_call_arity(rel, expr, expr.func.id, b[1])
                elif isinstance(expr.func, ast.Attribute):
                    chain = []
                    cur = expr.func
                    while isinstance(cur, ast.Attribute):
                        chain.append(cur.attr)
                        cur = cur.value
                    if isinstance(cur, ast.Name) and cur.id in env:
                        chain.append(cur.id)
                        chain.reverse()
                        b = env[chain[0]]
                        target_mod = None
                        if len(chain) == 2 and b[0] == "mod":
                            target_mod = (b[1], b[2], chain[1])
                        elif len(chain) >= 3 and b[0] == "dotted_root":
                            prefix_mod = ".".join(chain[:-1])
                            if prefix_mod in b[1]:
                                m_rel, m_disp = b[1][prefix_mod]
                                target_mod = (m_rel, m_disp, chain[-1])
                        if target_mod is not None:
                            mod_rel, disp_mod, attr = target_mod
                            m_exp = get_mod_exports(mod_rel)
                            if attr in m_exp["funcs"]:
                                check_call_arity(rel, expr, attr, m_exp["funcs"][attr])
                            elif not m_exp["dynamic"] and attr not in m_exp["names"] and attr not in MODULE_DUNDERS:
                                mod_dir = os.path.dirname(mod_rel)
                                sub_base = f"{mod_dir}/{attr}" if mod_dir else attr
                                if f"{sub_base}.py" not in vfs_keys and f"{sub_base}/__init__.py" not in vfs_keys:
                                    push_diag(
                                        rel,
                                        expr.lineno,
                                        f"PyImportError: Module '{disp_mod}' has no exported member '{attr}'",
                                    )
                return

            if isinstance(expr, ast.Lambda):
                sub_env = dict(env)
                for a in getattr(expr.args, "posonlyargs", []) + expr.args.args + expr.args.kwonlyargs:
                    sub_env.pop(a.arg, None)
                if expr.args.vararg:
                    sub_env.pop(expr.args.vararg.arg, None)
                if expr.args.kwarg:
                    sub_env.pop(expr.args.kwarg.arg, None)
                check_expr(expr.body, sub_env)
                return

            if isinstance(expr, (ast.ListComp, ast.SetComp, ast.GeneratorExp, ast.DictComp)):
                sub_env = dict(env)
                for gen in expr.generators:
                    check_expr(gen.iter, sub_env)
                    bound = set()
                    collect_target_names(gen.target, bound)
                    for bn in bound:
                        sub_env.pop(bn, None)
                    for if_clause in gen.ifs:
                        check_expr(if_clause, sub_env)
                if isinstance(expr, ast.DictComp):
                    check_expr(expr.key, sub_env)
                    check_expr(expr.value, sub_env)
                else:
                    check_expr(expr.elt, sub_env)
                return

            if isinstance(expr, ast.NamedExpr):
                check_expr(expr.value, env)
                bound = set()
                collect_target_names(expr.target, bound)
                for bn in bound:
                    env.pop(bn, None)
                return

            for child in ast.iter_child_nodes(expr):
                if isinstance(child, ast.expr):
                    check_expr(child, env)

        def check_stmts(stmts, env, suppress_imp=False):
            for st in stmts:
                if isinstance(st, ast.Import):
                    for alias in st.names:
                        mname = alias.name
                        top = mname.split(".")[0]
                        bname = alias.asname if alias.asname else top
                        if top not in known_local_roots:
                            env.pop(bname, None)
                            continue
                        res = resolve_abs_mod(mname)
                        if res is not None:
                            if alias.asname or "." not in mname:
                                env[bname] = ("mod", res, mname)
                            else:
                                prev = env.get(bname)
                                dmap = dict(prev[1]) if prev and prev[0] == "dotted_root" else {}
                                dmap[mname] = (res, mname)
                                env[bname] = ("dotted_root", dmap)
                        elif is_namespace_pkg_dir(mname):
                            env.pop(bname, None)
                        else:
                            env.pop(bname, None)
                            if not suppress_imp:
                                push_diag(rel, st.lineno, f"PyImportError: Cannot find local Python module '{mname}'")

                elif isinstance(st, ast.ImportFrom):
                    lvl = st.level or 0
                    if lvl > 0:
                        disp_base = "." * lvl + (st.module or "")
                        mod_prefix = resolve_rel_base(rel, lvl, st.module)
                        if mod_prefix is None:
                            for alias in st.names:
                                if alias.name != "*":
                                    env.pop(alias.asname or alias.name, None)
                            if not suppress_imp:
                                push_diag(rel, st.lineno, f"PyImportError: Cannot find local Python module '{disp_base}'")
                            continue

                        if st.module:
                            base_target = None
                            for cand in (f"{mod_prefix}.py", f"{mod_prefix}/__init__.py"):
                                if cand in vfs_keys:
                                    base_target = cand
                                    break
                            ns_exists = any(p.startswith(f"{mod_prefix}/") for p in vfs_keys)
                            if base_target is None and not ns_exists:
                                for alias in st.names:
                                    if alias.name != "*":
                                        env.pop(alias.asname or alias.name, None)
                                if not suppress_imp:
                                    push_diag(rel, st.lineno, f"PyImportError: Cannot find local Python module '{disp_base}'")
                                continue

                            for alias in st.names:
                                y = alias.name
                                bname = alias.asname or y
                                if y == "*":
                                    if base_target is not None:
                                        m_exp = get_mod_exports(base_target)
                                        for fn_k, fn_v in m_exp["funcs"].items():
                                            env[fn_k] = ("func", fn_v)
                                    continue
                                c_base = f"{mod_prefix}/{y}"
                                child_rel = None
                                for cand in (f"{c_base}.py", f"{c_base}/__init__.py"):
                                    if cand in vfs_keys:
                                        child_rel = cand
                                        break
                                if child_rel is not None:
                                    env[bname] = ("mod", child_rel, f"{disp_base}.{y}")
                                    continue
                                if base_target is None:
                                    env.pop(bname, None)
                                    if not suppress_imp:
                                        push_diag(rel, st.lineno, f"PyImportError: Cannot find local Python module '{disp_base}.{y}'")
                                    continue
                                m_exp = get_mod_exports(base_target)
                                if not m_exp["dynamic"] and y not in m_exp["names"]:
                                    env.pop(bname, None)
                                    if not suppress_imp:
                                        if f"{c_base}.py" in deleted_py or f"{c_base}/__init__.py" in deleted_py:
                                            push_diag(rel, st.lineno, f"PyImportError: Cannot find local Python module '{disp_base}.{y}'")
                                        else:
                                            push_diag(rel, st.lineno, f"PyImportError: Module '{disp_base}' has no exported member '{y}'")
                                elif y in m_exp["funcs"]:
                                    env[bname] = ("func", m_exp["funcs"][y])
                                else:
                                    env.pop(bname, None)
                        else:
                            # Relative package import: from . import foo or from .. import shared
                            pkg_init = f"{mod_prefix}/__init__.py" if mod_prefix else "__init__.py"
                            has_pkg_init = pkg_init in vfs_keys
                            for alias in st.names:
                                y = alias.name
                                bname = alias.asname or y
                                if y == "*":
                                    if has_pkg_init:
                                        m_exp = get_mod_exports(pkg_init)
                                        for fn_k, fn_v in m_exp["funcs"].items():
                                            env[fn_k] = ("func", fn_v)
                                    elif not suppress_imp:
                                        push_diag(rel, st.lineno, f"PyImportError: Cannot find local Python module '{disp_base}'")
                                    continue
                                c_base = f"{mod_prefix}/{y}" if mod_prefix else y
                                child_rel = None
                                for cand in (f"{c_base}.py", f"{c_base}/__init__.py"):
                                    if cand in vfs_keys:
                                        child_rel = cand
                                        break
                                if child_rel is not None:
                                    env[bname] = ("mod", child_rel, f"{disp_base}{y}")
                                    continue
                                if has_pkg_init:
                                    m_exp = get_mod_exports(pkg_init)
                                    if f"{c_base}.py" in deleted_py or f"{c_base}/__init__.py" in deleted_py:
                                        env.pop(bname, None)
                                        if not suppress_imp:
                                            push_diag(rel, st.lineno, f"PyImportError: Cannot find local Python module '{disp_base}{y}'")
                                    elif not m_exp["dynamic"] and y not in m_exp["names"]:
                                        env.pop(bname, None)
                                        if not suppress_imp:
                                            push_diag(rel, st.lineno, f"PyImportError: Module '{disp_base}' has no exported member '{y}'")
                                    elif y in m_exp["funcs"]:
                                        env[bname] = ("func", m_exp["funcs"][y])
                                    else:
                                        env.pop(bname, None)
                                else:
                                    env.pop(bname, None)
                                    if not suppress_imp:
                                        push_diag(rel, st.lineno, f"PyImportError: Cannot find local Python module '{disp_base}{y}'")

                    elif st.module:
                        mname = st.module
                        top = mname.split(".")[0]
                        if top not in known_local_roots:
                            for alias in st.names:
                                if alias.name != "*":
                                    env.pop(alias.asname or alias.name, None)
                            continue

                        base_target = resolve_abs_mod(mname)
                        ns_exists = is_namespace_pkg_dir(mname)
                        if base_target is None and not ns_exists:
                            for alias in st.names:
                                if alias.name != "*":
                                    env.pop(alias.asname or alias.name, None)
                            if not suppress_imp:
                                push_diag(rel, st.lineno, f"PyImportError: Cannot find local Python module '{mname}'")
                            continue

                        for alias in st.names:
                            y = alias.name
                            bname = alias.asname or y
                            if y == "*":
                                if base_target is not None:
                                    m_exp = get_mod_exports(base_target)
                                    for fn_k, fn_v in m_exp["funcs"].items():
                                        env[fn_k] = ("func", fn_v)
                                continue
                            child_rel = resolve_abs_mod(f"{mname}.{y}")
                            if child_rel is not None:
                                env[bname] = ("mod", child_rel, f"{mname}.{y}")
                                continue
                            if base_target is None:
                                env.pop(bname, None)
                                if not suppress_imp:
                                    push_diag(rel, st.lineno, f"PyImportError: Cannot find local Python module '{mname}.{y}'")
                                continue
                            m_exp = get_mod_exports(base_target)
                            del_cands = [f"{pfx}{mname.replace('.', '/')}/{y}.py" for pfx in search_roots] + [
                                f"{pfx}{mname.replace('.', '/')}/{y}/__init__.py" for pfx in search_roots
                            ]
                            if not m_exp["dynamic"] and y not in m_exp["names"]:
                                env.pop(bname, None)
                                if not suppress_imp:
                                    if any(dc in deleted_py for dc in del_cands):
                                        push_diag(rel, st.lineno, f"PyImportError: Cannot find local Python module '{mname}.{y}'")
                                    else:
                                        push_diag(rel, st.lineno, f"PyImportError: Module '{mname}' has no exported member '{y}'")
                            elif y in m_exp["funcs"]:
                                env[bname] = ("func", m_exp["funcs"][y])
                            else:
                                env.pop(bname, None)

                elif isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    for dec in st.decorator_list:
                        check_expr(dec, env)
                    for d in st.args.defaults:
                        check_expr(d, env)
                    for kd in st.args.kw_defaults:
                        if kd is not None:
                            check_expr(kd, env)
                    for a in getattr(st.args, "posonlyargs", []) + st.args.args + st.args.kwonlyargs:
                        if a.annotation:
                            check_expr(a.annotation, env)
                    if st.returns:
                        check_expr(st.returns, env)

                    env.pop(st.name, None)
                    fn_env = dict(env)
                    for a in getattr(st.args, "posonlyargs", []) + st.args.args + st.args.kwonlyargs:
                        fn_env.pop(a.arg, None)
                    if st.args.vararg:
                        fn_env.pop(st.args.vararg.arg, None)
                    if st.args.kwarg:
                        fn_env.pop(st.args.kwarg.arg, None)
                    check_stmts(st.body, fn_env, suppress_imp)

                elif isinstance(st, ast.ClassDef):
                    for dec in st.decorator_list:
                        check_expr(dec, env)
                    for b in st.bases:
                        check_expr(b, env)
                    for kw in st.keywords:
                        check_expr(kw.value, env)
                    env.pop(st.name, None)
                    cls_env = dict(env)
                    check_stmts(st.body, cls_env, suppress_imp)

                elif isinstance(st, ast.Assign):
                    check_expr(st.value, env)
                    bound = set()
                    for t in st.targets:
                        check_expr(t, env)
                        collect_target_names(t, bound)
                    for bn in bound:
                        env.pop(bn, None)

                elif isinstance(st, ast.AnnAssign):
                    if st.value is not None:
                        check_expr(st.value, env)
                    if st.annotation is not None:
                        check_expr(st.annotation, env)
                    bound = set()
                    collect_target_names(st.target, bound)
                    for bn in bound:
                        env.pop(bn, None)

                elif isinstance(st, ast.AugAssign):
                    check_expr(st.value, env)
                    check_expr(st.target, env)

                elif isinstance(st, (ast.For, ast.AsyncFor)):
                    check_expr(st.iter, env)
                    bound = set()
                    collect_target_names(st.target, bound)
                    for bn in bound:
                        env.pop(bn, None)
                    check_stmts(st.body, env, suppress_imp)
                    check_stmts(st.orelse, env, suppress_imp)

                elif isinstance(st, (ast.With, ast.AsyncWith)):
                    for item in st.items:
                        check_expr(item.context_expr, env)
                        if item.optional_vars is not None:
                            bound = set()
                            collect_target_names(item.optional_vars, bound)
                            for bn in bound:
                                env.pop(bn, None)
                    check_stmts(st.body, env, suppress_imp)

                elif isinstance(st, ast.If):
                    check_expr(st.test, env)
                    orig_keys = set(env.keys())
                    env_body = dict(env)
                    env_else = dict(env)
                    check_stmts(st.body, env_body, suppress_imp)
                    check_stmts(st.orelse, env_else, suppress_imp)
                    merged_env = {}
                    for k in orig_keys:
                        if k in env_body and k in env_else and env_body[k] == env_else[k]:
                            merged_env[k] = env_body[k]
                    for k, v in env_body.items():
                        if k not in orig_keys:
                            merged_env[k] = v
                    for k, v in env_else.items():
                        if k not in orig_keys:
                            if k in merged_env and merged_env[k] != v:
                                merged_env.pop(k, None)
                            else:
                                merged_env[k] = v
                    env.clear()
                    env.update(merged_env)

                elif isinstance(st, ast.While):
                    check_expr(st.test, env)
                    check_stmts(st.body, env, suppress_imp)
                    check_stmts(st.orelse, env, suppress_imp)

                elif isinstance(st, try_types):
                    sup = suppress_imp or catches_import_error(st)
                    check_stmts(st.body, env, sup)
                    for h in st.handlers:
                        if h.type is not None:
                            check_expr(h.type, env)
                        if h.name:
                            env.pop(h.name, None)
                        check_stmts(h.body, env, suppress_imp)
                    check_stmts(st.orelse, env, suppress_imp)
                    check_stmts(st.finalbody, env, suppress_imp)

                elif hasattr(ast, "Match") and isinstance(st, ast.Match):
                    check_expr(st.subject, env)
                    for case in st.cases:
                        if case.guard is not None:
                            check_expr(case.guard, env)
                        check_stmts(case.body, dict(env), suppress_imp)

                else:
                    for child in ast.iter_child_nodes(st):
                        if isinstance(child, ast.expr):
                            check_expr(child, env)
                        elif isinstance(child, ast.stmt):
                            check_stmts([child], env, suppress_imp)

        check_stmts(tree.body, {}, False)

    sys.stdout.write(
        json.dumps(
            {
                "overlay_errors": overlay_errors,
                "downstream_errors": downstream_errors,
            }
        )
    )

if __name__ == "__main__":
    main()
`;

/**
 * Validates and type/link/arity-checks an in-memory Python overlay against `repoRoot` with 0 disk writes.
 */
export function checkPythonOverlay(repoRoot, overlay = {}) {
  const t0 = performance.now();
  const absRepo = path.resolve(repoRoot);
  const realRepo = fs.existsSync(absRepo) ? fs.realpathSync(absRepo) : absRepo;
  const val = normalizeAndValidateOverlay(realRepo, overlay);
  if (!val.ok) {
    return {
      ...val,
      adapter: 'python',
      elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      overlay_errors: [],
      downstream_errors: [],
    };
  }

  const pyExec = findPythonExecutable(realRepo);
  if (!pyExec.ok) {
    return {
      ok: false,
      adapter: 'python',
      error_code: SWARM_ERROR_CODES.TYPECHECK_FAILED,
      elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      overlay_errors: [{ file: '<python>', line: 1, msg: 'Python 3 executable not found.' }],
      downstream_errors: [],
    };
  }

  const payload = JSON.stringify({ repo: realRepo, overlay: val.normalized });
  const r = spawnSync(pyExec.bin, ['-c', PY_CHECK_SCRIPT], {
    input: payload,
    encoding: 'utf8',
    maxBuffer: MAX_AST_BUFFER_BYTES,
    timeout: 60_000,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
  });

  if (r.error || r.status !== 0) {
    return {
      ok: false,
      adapter: 'python',
      error_code: SWARM_ERROR_CODES.TYPECHECK_FAILED,
      elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
      overlay_errors: [
        {
          file: '<python>',
          line: 1,
          msg: `PyCheckError: ${String(r.stderr || r.error?.message || 'AST overlay checker failed').trim()}`,
        },
      ],
      downstream_errors: [],
    };
  }

  const parsed = JSON.parse(r.stdout || '{"overlay_errors":[],"downstream_errors":[]}');
  const overlayErrors = Array.isArray(parsed.overlay_errors) ? parsed.overlay_errors : [];
  const downstreamErrors = Array.isArray(parsed.downstream_errors) ? parsed.downstream_errors : [];
  const ok = overlayErrors.length === 0 && downstreamErrors.length === 0;

  return {
    ok,
    adapter: 'python',
    error_code: ok ? null : SWARM_ERROR_CODES.TYPECHECK_FAILED,
    elapsed_ms: Math.round((performance.now() - t0) * 10) / 10,
    overlay_errors: overlayErrors,
    downstream_errors: downstreamErrors,
  };
}

/**
 * Pure-JS synchronous helper resolving relative & intra-repo Python imports against `knownMap` (or disk).
 */
export function extractPythonImports(relFile, code, knownMap = null, options = {}) {
  const normSelf = toPosix(relFile).replace(/^\.\//, '');
  const diskRoot =
    typeof knownMap === 'string'
      ? path.resolve(knownMap)
      : options && options.repoRoot
        ? path.resolve(options.repoRoot)
        : null;
  const mapObj = typeof knownMap === 'string' ? null : knownMap;

  const hasFile = (candPosix) => {
    const clean = toPosix(candPosix).replace(/^\.\//, '');
    if (!clean || clean.startsWith('..')) return false;
    if (mapObj) {
      if (mapObj instanceof Map) {
        if (mapObj.has(clean)) return !isDeleteTombstone(mapObj.get(clean));
      } else if (mapObj instanceof Set) {
        if (mapObj.has(clean)) return true;
      } else if (Array.isArray(mapObj)) {
        if (mapObj.includes(clean)) return true;
      } else if (typeof mapObj === 'object') {
        if (Object.prototype.hasOwnProperty.call(mapObj, clean)) {
          return !isDeleteTombstone(mapObj[clean]);
        }
      }
    }
    if (diskRoot) {
      const diskP = path.join(diskRoot, clean);
      try {
        return fs.existsSync(diskP) && fs.statSync(diskP).isFile();
      } catch {
        return false;
      }
    }
    return false;
  };

  const resolveAbs = (modName) => {
    if (!modName) return null;
    const relMod = modName.replace(/\./g, '/');
    for (const pfx of ['', 'src/']) {
      const candPy = `${pfx}${relMod}.py`;
      if (hasFile(candPy)) return candPy;
      const candInit = `${pfx}${relMod}/__init__.py`;
      if (hasFile(candInit)) return candInit;
    }
    return null;
  };

  // Strip triple-quoted docstrings and line comments while preserving statement boundaries
  let cleaned = String(code || '')
    .replace(/"""[\s\S]*?"""|'''[\s\S]*?'''/g, '')
    .replace(/#[^\n]*/g, '')
    .replace(/\\\r?\n/g, ' ');

  // Collapse multi-line parenthesized `from ... import (\n ... \n)` blocks onto single lines
  cleaned = cleaned.replace(
    /(\bfrom\s+[.\w]+\s+import\s*)\(([^)]*)\)/g,
    (_full, head, inner) => `${head} ${inner.replace(/\r?\n/g, ' ')}`
  );

  const found = [];
  const addFound = (cand) => {
    if (cand && cand !== normSelf && !found.includes(cand)) {
      found.push(cand);
    }
  };

  const selfDirParts = normSelf.includes('/') ? normSelf.split('/').slice(0, -1) : [];

  for (const rawLine of cleaned.split(/\r?\n/)) {
    for (const stmt of rawLine.split(';')) {
      const line = stmt.trim();
      if (!line) continue;

      const mFrom = line.match(/^from\s+(\.*)((?:[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)?)\s+import\s+(.+)$/);
      if (mFrom) {
        const level = mFrom[1].length;
        const modStr = mFrom[2] || '';
        const names = mFrom[3]
          .split(',')
          .map((part) => part.trim().split(/\s+as\s+/)[0].trim())
          .filter(Boolean);

        if (level > 0) {
          const up = level - 1;
          if (up <= selfDirParts.length) {
            const baseParts = selfDirParts.slice(0, selfDirParts.length - up);
            const modParts = modStr ? [...baseParts, ...modStr.split('.')] : baseParts;
            const modPrefix = modParts.join('/');
            let unmatchedAliases = 0;
            for (const nm of names) {
              if (nm === '*') {
                unmatchedAliases += 1;
                continue;
              }
              const childBase = modPrefix ? `${modPrefix}/${nm}` : nm;
              if (hasFile(`${childBase}.py`)) {
                addFound(`${childBase}.py`);
              } else if (hasFile(`${childBase}/__init__.py`)) {
                addFound(`${childBase}/__init__.py`);
              } else {
                unmatchedAliases += 1;
              }
            }
            if (unmatchedAliases > 0) {
              if (modPrefix) {
                if (hasFile(`${modPrefix}.py`)) addFound(`${modPrefix}.py`);
                else if (hasFile(`${modPrefix}/__init__.py`)) addFound(`${modPrefix}/__init__.py`);
              } else if (hasFile('__init__.py')) {
                addFound('__init__.py');
              }
            }
          }
        } else if (modStr) {
          let unmatchedAliases = 0;
          for (const nm of names) {
            if (nm === '*') {
              unmatchedAliases += 1;
              continue;
            }
            const subRes = resolveAbs(`${modStr}.${nm}`);
            if (subRes) addFound(subRes);
            else unmatchedAliases += 1;
          }
          if (unmatchedAliases > 0) {
            const baseRes = resolveAbs(modStr);
            if (baseRes) addFound(baseRes);
          }
        }
        continue;
      }

      const mImp = line.match(/^import\s+(.+)$/);
      if (mImp) {
        const specs = mImp[1]
          .split(',')
          .map((part) => part.trim().split(/\s+as\s+/)[0].trim())
          .filter(Boolean);
        for (const sp of specs) {
          const res = resolveAbs(sp);
          if (res) addFound(res);
        }
      }
    }
  }

  return found;
}

/**
 * Returns sorted repo-relative POSIX Python test paths (`test_*.py`, `*_test.py`).
 */
export function discoverPythonTestFiles(rootDir) {
  const absRoot = path.resolve(rootDir);
  if (!fs.existsSync(absRoot)) return [];

  const out = [];
  function walk(curDir, depth) {
    if (depth > 0) {
      if (fs.existsSync(path.join(curDir, 'package.json'))) return;
      if (fs.existsSync(path.join(curDir, 'pyvenv.cfg'))) return;
    }
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (shouldSkipDirName(entry.name)) continue;
      const full = path.join(curDir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && PY_DISCOVER_TEST_FILE_RE.test(entry.name)) {
        out.push(toPosix(path.relative(absRoot, full)));
      }
    }
  }

  walk(absRoot, 0);
  return out.sort();
}

function repoMentionsPytest(dirs) {
  for (const dir of dirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    if (fs.existsSync(path.join(dir, '.pytest_cache'))) return true;
    for (const marker of ['pytest.ini', '.pytest.ini', 'conftest.py', path.join('tests', 'conftest.py')]) {
      if (fs.existsSync(path.join(dir, marker))) return true;
    }
    for (const cfgName of ['pyproject.toml', 'tox.ini', 'setup.cfg']) {
      const cfgPath = path.join(dir, cfgName);
      if (fs.existsSync(cfgPath)) {
        try {
          if (/\bpytest\b/i.test(fs.readFileSync(cfgPath, 'utf8'))) return true;
        } catch {}
      }
    }
    try {
      for (const entry of fs.readdirSync(dir)) {
        if (/^requirements.*\.txt$/i.test(entry)) {
          try {
            if (/\bpytest\b/i.test(fs.readFileSync(path.join(dir, entry), 'utf8'))) return true;
          } catch {}
        }
      }
    } catch {}
  }
  return false;
}

function buildPythonSearchBases(absRepo, absTarget = absRepo) {
  const rawTmp = os.tmpdir();
  let realTmp = rawTmp;
  try {
    realTmp = fs.realpathSync(rawTmp);
  } catch {}
  const stopAncestors = new Set(['/', rawTmp, realTmp, path.dirname(rawTmp), path.dirname(realTmp)]);
  const home = os.homedir();
  if (home) stopAncestors.add(home);

  const bases = [];
  const addBase = (p, isAncestor = false) => {
    if (!p) return;
    const resolved = path.resolve(p);
    if (isAncestor) {
      let realP = resolved;
      try {
        realP = fs.realpathSync(resolved);
      } catch {}
      if (stopAncestors.has(resolved) || stopAncestors.has(realP)) return;
    }
    if (!bases.includes(resolved)) bases.push(resolved);
  };

  addBase(absTarget, false);
  if (absTarget.startsWith(absRepo + path.sep)) {
    addBase(path.resolve(absTarget, '..'), true);
  }
  addBase(absRepo, false);
  addBase(path.resolve(absRepo, '..'), true);
  addBase(path.resolve(absRepo, '../..'), true);
  return bases;
}

function hasPytestStyleTests(absTarget) {
  const sample = discoverPythonTestFiles(absTarget).slice(0, 5);
  for (const rel of sample) {
    try {
      const raw = fs.readFileSync(path.join(absTarget, rel), 'utf8');
      if (/^\s*(?:import\s+pytest\b|from\s+pytest(?:\.[A-Za-z_]\w*)*\s+import\b)/m.test(raw)) {
        return true;
      }
      if (
        /^(?:async\s+)?def\s+test_[A-Za-z0-9_]*\s*\(/m.test(raw) &&
        !/\bunittest\s*\.\s*TestCase\b|\bfrom\s+unittest\b[^\n]*\bTestCase\b/.test(raw)
      ) {
        return true;
      }
    } catch {}
  }
  return false;
}

/**
 * Auto-detects `pytest` (virtualenv binary or `PATH` when configured) with zero-pip `unittest` fallback.
 */
export function detectPythonTestRunner(repoRoot, targetRoot = repoRoot) {
  const absRepo = path.resolve(repoRoot);
  const absTarget = path.resolve(targetRoot || repoRoot);
  const pyExec = findPythonExecutable(absRepo);
  const pythonBin = pyExec.ok ? pyExec.bin : 'python3';

  const explicit = (process.env.SWARM_REPO_TEST_RUNNER || '').trim().toLowerCase();
  if (explicit === 'unittest') {
    return { kind: 'unittest', bin: pythonBin, extraArgs: [], projects: [] };
  }

  const searchBases = buildPythonSearchBases(absRepo, absTarget);
  const pytestRelBins = [
    path.join('.venv', 'bin', 'pytest'),
    path.join('venv', 'bin', 'pytest'),
    path.join('.venv', 'Scripts', 'pytest.exe'),
    path.join('venv', 'Scripts', 'pytest.exe'),
  ];

  for (const base of searchBases) {
    for (const relBin of pytestRelBins) {
      const fullBin = path.join(base, relBin);
      if (fs.existsSync(fullBin)) {
        return { kind: 'pytest', bin: fullBin, extraArgs: [], projects: [] };
      }
    }
  }

  const usesPytestStyle = hasPytestStyleTests(absTarget);
  if (explicit === 'pytest' || repoMentionsPytest(searchBases) || usesPytestStyle) {
    const isVenvPython = /(?:^|[\\/])\.?venv[\\/]/i.test(pythonBin);
    if (isVenvPython) {
      try {
        const rVenvMod = spawnSync(pythonBin, ['-m', 'pytest', '--version'], { encoding: 'utf8', timeout: 5_000 });
        if (!rVenvMod.error && rVenvMod.status === 0) {
          return { kind: 'pytest', bin: pythonBin, extraArgs: ['-m', 'pytest'], projects: [] };
        }
      } catch {}
    }
    try {
      const rPath = spawnSync('pytest', ['--version'], { encoding: 'utf8', timeout: 5_000 });
      if (!rPath.error && rPath.status === 0) {
        return { kind: 'pytest', bin: 'pytest', extraArgs: [], projects: [] };
      }
    } catch {}
    if (!isVenvPython) {
      try {
        const rMod = spawnSync(pythonBin, ['-m', 'pytest', '--version'], { encoding: 'utf8', timeout: 5_000 });
        if (!rMod.error && rMod.status === 0) {
          return { kind: 'pytest', bin: pythonBin, extraArgs: ['-m', 'pytest'], projects: [] };
        }
      } catch {}
    }
  }

  return { kind: 'unittest', bin: pythonBin, extraArgs: [], projects: [] };
}

/**
 * Extracts failing Python test file paths from `pytest` (`FAILED`, `ERROR collecting`)
 * and `unittest` / Python tracebacks (`File ".../tests/test_foo.py"`) against `chosenTests`.
 */
export function extractFailedPythonTestFiles(rawOutput, chosenTests = []) {
  const clean = stripAnsi(rawOutput);
  const normChosen = (chosenTests || []).map((t) => toPosix(t).replace(/^\.\//, ''));
  const chosenSet = new Set(normChosen);
  const found = [];

  const addCandidate = (rawCand) => {
    if (!rawCand) return;
    const cand = toPosix(String(rawCand).trim()).replace(/^\.\//, '');
    if (!cand.endsWith('.py')) return;
    if (normChosen.length === 0) {
      if (isPythonTestPath(cand) && !found.includes(cand)) found.push(cand);
      return;
    }
    if (chosenSet.has(cand)) {
      if (!found.includes(cand)) found.push(cand);
      return;
    }
    for (const ct of normChosen) {
      if ((cand === ct || cand.endsWith('/' + ct)) && !found.includes(ct)) {
        found.push(ct);
      }
    }
  };

  // 1. Pytest summary & collection failure lines: `FAILED tests/test_foo.py::...`, `ERROR collecting tests/test_foo.py`
  for (const m of clean.matchAll(/^\s*(?:FAILED|ERROR)\s+(?:collecting\s+)?([^\s:]+\.py)(?:::\S+)?/gm)) {
    addCandidate(m[1]);
  }
  for (const m of clean.matchAll(/^\s*([^\s:]+\.py)::\S+\s+(?:FAILED|ERROR)\b/gm)) {
    addCandidate(m[1]);
  }

  // 2. Unittest failure/error headers: `FAIL: test_x (tests.test_foo.TestClass.test_x)`
  for (const m of clean.matchAll(/^\s*(?:FAIL|ERROR):\s+\S+\s+\(([A-Za-z0-9_.-]+)\)/gm)) {
    const dotted = m[1].replace(/^unittest\.loader\._FailedTest\./, '');
    const segs = dotted.split('.');
    for (let len = segs.length; len >= 1; len--) {
      addCandidate(segs.slice(0, len).join('/') + '.py');
    }
  }

  // 3. Python traceback frames: `File "/.../tests/test_foo.py", line 42`
  for (const m of clean.matchAll(/\bFile\s+"([^"]+\.py)"\s*,\s*line\s+\d+/g)) {
    addCandidate(m[1]);
  }

  return found;
}

/**
 * Runs `pytest` or `unittest` inside an isolated copy-on-write `stageDir`.
 */
export function runPythonTestsInStage(
  stageDir,
  {
    repoRoot,
    runner = null,
    testFiles = null,
    runFullSuite = true,
    timeoutMs = 180_000,
    env = process.env,
  } = {}
) {
  const absStage = path.resolve(stageDir);
  const absRepo = path.resolve(repoRoot || stageDir);

  // Symlink `.venv` or `venv` from `repoRoot` (or parent workspace) into `stageDir` if absent
  if (!fs.existsSync(path.join(absStage, '.venv')) && !fs.existsSync(path.join(absStage, 'venv'))) {
    const searchBases = [absRepo, path.resolve(absRepo, '..'), path.resolve(absRepo, '../..')];
    outer: for (const base of searchBases) {
      for (const venvName of ['.venv', 'venv']) {
        const candVenv = path.join(base, venvName);
        if (fs.existsSync(candVenv)) {
          try {
            fs.symlinkSync(
              fs.realpathSync(candVenv),
              path.join(absStage, venvName),
              process.platform === 'win32' ? 'junction' : 'dir'
            );
          } catch {}
          break outer;
        }
      }
    }
  }

  const activeRunner = runner || detectPythonTestRunner(absRepo, absStage);
  const childEnv = {
    ...(env || process.env),
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONIOENCODING: 'utf-8',
    NO_COLOR: '1',
  };

  const pyPathEntries = [absStage];
  const stageSrcDir = path.join(absStage, 'src');
  if (fs.existsSync(stageSrcDir)) {
    try {
      if (fs.statSync(stageSrcDir).isDirectory()) pyPathEntries.push(stageSrcDir);
    } catch {}
  }
  if (childEnv.PYTHONPATH) pyPathEntries.push(childEnv.PYTHONPATH);
  childEnv.PYTHONPATH = pyPathEntries.join(path.delimiter);

  const formatTimeoutSuffix = (r) => {
    if (!r || !r.error) return { timedOut: false, suffix: '' };
    const code = r.error.code || '';
    const msg = String(r.error.message || r.error);
    const timedOut = code === 'ETIMEDOUT' || /ETIMEDOUT/i.test(msg);
    if (timedOut) {
      return {
        timedOut: true,
        suffix: `\n[swarm-repo] Test runner '${activeRunner.kind}' timed out after ${(timeoutMs / 1000).toFixed(1)}s.\n`,
      };
    }
    return {
      timedOut: false,
      suffix: `\n[swarm-repo] Test runner '${activeRunner.kind}' process error (${code || 'ERR'}): ${msg}\n`,
    };
  };

  const extraArgs = Array.isArray(activeRunner.extraArgs) ? activeRunner.extraArgs : [];
  const selectiveFiles = !runFullSuite && Array.isArray(testFiles) && testFiles.length > 0 ? testFiles : [];

  if (activeRunner.kind === 'pytest') {
    const args = [...extraArgs, '-v', ...selectiveFiles];
    const r = spawnSync(activeRunner.bin, args, {
      cwd: absStage,
      env: childEnv,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: MAX_TEST_BUFFER_BYTES,
    });
    const { timedOut, suffix } = formatTimeoutSuffix(r);
    const out = stripAnsi(`${r.stdout || ''}\n${r.stderr || ''}${suffix}`);
    const banners = out.match(/=+[^\n]*?\bin\s+\d+(?:\.\d+)?s[^\n]*?=+/gi);
    const summarySrc = banners && banners.length > 0 ? banners[banners.length - 1] : out;
    const mPass = summarySrc.match(/\b(\d+)\s+passed\b/i);
    const mFail = summarySrc.match(/\b(\d+)\s+failed\b/i);
    const mErr = summarySrc.match(/\b(\d+)\s+errors?\b/i);
    const passed = mPass ? Number(mPass[1]) : 0;
    let failedCount = (mFail ? Number(mFail[1]) : 0) + (mErr ? Number(mErr[1]) : 0);
    const noTestsRan = r.status === 5 && /\bno tests ran\b/i.test(summarySrc) && failedCount === 0;
    const status = timedOut
      ? r.status || 124
      : r.error
        ? r.status || 1
        : noTestsRan
          ? 0
          : (r.status ?? 0);
    if (!timedOut && status !== 0 && failedCount === 0) failedCount = 1;
    return {
      status,
      out,
      passed,
      failed: timedOut ? Math.max(1, failedCount) : failedCount,
      timedOut,
    };
  }

  // `unittest` runner
  const pyExec = findPythonExecutable(absRepo);
  const pythonBin = activeRunner.bin || (pyExec.ok ? pyExec.bin : 'python3');

  const execUnittest = (uArgs) =>
    spawnSync(pythonBin, uArgs, {
      cwd: absStage,
      env: childEnv,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: MAX_TEST_BUFFER_BYTES,
    });

  let r;
  if (selectiveFiles.length > 0) {
    r = execUnittest(['-m', 'unittest', '-v', ...extraArgs, ...selectiveFiles]);
  } else {
    r = execUnittest(['-m', 'unittest', 'discover', '-v', ...extraArgs]);
    const prelimOut = `${r.stdout || ''}\n${r.stderr || ''}`;
    const ranZero = /\bRan 0 tests\b/i.test(prelimOut) || /\bNO TESTS RAN\b/i.test(prelimOut);
    const fallbackFiles =
      Array.isArray(testFiles) && testFiles.length > 0 ? testFiles : discoverPythonTestFiles(absStage);
    // `unittest discover` skips subdirectories lacking `__init__.py` and `*_test.py` filenames;
    // fall back to explicit file invocation when `discover` finds 0 tests or misses `*_test.py` files.
    if (
      !r.error &&
      fallbackFiles.length > 0 &&
      (ranZero || fallbackFiles.some((f) => f.endsWith('_test.py')))
    ) {
      r = execUnittest(['-m', 'unittest', '-v', ...extraArgs, ...fallbackFiles]);
    }
  }

  const { timedOut, suffix } = formatTimeoutSuffix(r);
  const out = stripAnsi(`${r.stdout || ''}\n${r.stderr || ''}${suffix}`);
  const mRan = out.match(/\bRan\s+(\d+)\s+tests?\b/i);
  const totalRan = mRan ? Number(mRan[1]) : 0;
  const mFailBlock = out.match(/^FAILED\s*\(([^)]*)\)/m);
  const mOkBlock = out.match(/^OK(?:\s*\(([^)]*)\))?/m);

  let failures = 0;
  let errors = 0;
  let skipped = 0;
  if (mFailBlock) {
    const mf = mFailBlock[1].match(/\bfailures=(\d+)/i);
    const me = mFailBlock[1].match(/\berrors=(\d+)/i);
    const ms = mFailBlock[1].match(/\bskipped=(\d+)/i);
    if (mf) failures = Number(mf[1]);
    if (me) errors = Number(me[1]);
    if (ms) skipped = Number(ms[1]);
  } else if (mOkBlock && mOkBlock[1]) {
    const ms = mOkBlock[1].match(/\bskipped=(\d+)/i);
    if (ms) skipped = Number(ms[1]);
  }

  let failedCount = failures + errors;
  const noTestsRan = r.status === 5 && totalRan === 0 && failedCount === 0 && /\bNO TESTS RAN\b/i.test(out);
  const status = timedOut
    ? r.status || 124
    : r.error
      ? r.status || 1
      : noTestsRan
        ? 0
        : (r.status ?? 0);
  if (!timedOut && status !== 0 && failedCount === 0) failedCount = 1;
  const passed = Math.max(0, totalRan - failures - errors - skipped);

  return {
    status,
    out,
    passed,
    failed: timedOut ? Math.max(1, failedCount) : failedCount,
    timedOut,
  };
}
