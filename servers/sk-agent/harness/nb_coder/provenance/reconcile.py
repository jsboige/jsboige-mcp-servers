# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Reference piece for jsboige-mcp-servers #1927 (grain 2, `classify`). Frozen evidence:
# never imported, never executed by the harness. The text below the rule is the
# author's file, byte for byte (fingerprints in README.md next to it).
# Authored 2026-11-25 by myia-po-2028:claudish.
# The vllm copy of sibling tests stays frozen at 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
import os, json

BASE = os.path.dirname(os.path.abspath(__file__))

def load(name):
    p = os.path.join(BASE, name)
    if not os.path.exists(p):
        return set()
    return {l.strip() for l in open(p, encoding="utf-8") if l.strip()}

main_list = [l.rstrip("\n") for l in open(os.path.join(BASE, "main-ipynb.txt"), encoding="utf-8") if l.strip()]
allset = set(main_list)
ks_py = load("ks-python.paths.txt")
ks_cs = load("ks-csharp2.paths.txt")
ks_lean = load("ks-lean2.paths.txt")
ks_rust = load("ks-rust.paths.txt")

# registry
reg = os.path.join(BASE, "scripts", "notebook_tools", "twin_pairs.d")
reg_py, reg_cs = set(), set()
fiches = 0
for fn in sorted(os.listdir(reg)):
    p = os.path.join(reg, fn)
    if not os.path.isfile(p) or not fn.endswith(".yaml"):
        continue
    fiches += 1
    for line in open(p, encoding="utf-8", errors="replace").read().splitlines():
        s = line.strip()
        if s.startswith("python:"):
            reg_py.add(s.split(":", 1)[1].strip().strip('"\''))
        elif s.startswith("csharp:"):
            reg_cs.add(s.split(":", 1)[1].strip().strip('"\''))

# partition by kernelspec, exclusive in order py > cs > lean > rust > none, and overlaps counted
seen = {}
part = {"python": 0, "csharp": 0, "lean": 0, "rust": 0, "none": 0, "multi": 0}
for p in main_list:
    hits = [k for k, s in (("python", ks_py), ("csharp", ks_cs), ("lean", ks_lean), ("rust", ks_rust)) if p in s]
    if len(hits) > 1:
        part["multi"] += 1
        seen[p] = "multi"
    elif hits:
        part[hits[0]] += 1
        seen[p] = hits[0]
    else:
        part["none"] += 1
        seen[p] = "none"

py_suf = {p for p in main_list if p.endswith("-Python.ipynb")}
cs_suf = {p for p in main_list if p.endswith("-CSharp.ipynb")}
cs_stem = {p[: -len("-CSharp.ipynb")] for p in cs_suf}

def has_name_twin(p):
    if p.endswith("-Python.ipynb"):
        return p[: -len("-Python.ipynb")] in cs_stem
    # non-suffixed python: sibling <stem>-CSharp.ipynb
    root = p[: -len(".ipynb")]
    return (root + "-CSharp.ipynb") in allset

def twin_status(universe):
    name_only = {p for p in universe if has_name_twin(p) and p not in reg_py}
    reg_only = {p for p in universe if p in reg_py and not has_name_twin(p)}
    both = {p for p in universe if p in reg_py and has_name_twin(p)}
    none = {p for p in universe if p not in reg_py and not has_name_twin(p)}
    return dict(name_only=len(name_only), registry_only=len(reg_only), both=len(both), none=len(none))

u_suf = twin_status(py_suf)
u_ks = twin_status(ks_py)

# series = directory carrying >=1 C# notebook (kernelspec or suffix)
cs_any = {p for p in main_list if p in ks_cs or p.endswith("-CSharp.ipynb")}
cs_dirs = {os.path.dirname(p) for p in cs_any}

def in_cs_series(u):
    return {p for p in u if os.path.dirname(p) in cs_dirs}

def in_cs_series_no_twin(u):
    return {p for p in u if os.path.dirname(p) in cs_dirs and p not in reg_py and not has_name_twin(p)}

u_ks_series = len(in_cs_series(ks_py))
u_ks_series_no = in_cs_series_no_twin(ks_py)
u_suf_series_no = in_cs_series_no_twin(py_suf)

# lists for the peer
def dump(name, s):
    with open(os.path.join(BASE, name), "w", encoding="utf-8", newline="\n") as f:
        for p in sorted(s):
            f.write(p + "\n")

u0 = {p for p in ks_py if p not in reg_py and not has_name_twin(p)}
dump("u0-python-kernelspec-no-twin.txt", u0)
dump("u2-python-kernelspec-in-cs-series-no-own-twin.txt", u_ks_series_no)
dump("u1-python-suffix-no-twin.txt", {p for p in py_suf if p not in reg_py and not has_name_twin(p)})

summary = {
    "sha": "origin/main",
    "total_ipynb": len(main_list),
    "kernelspec_partition": part,
    "suffix": {"Python": len(py_suf), "CSharp": len(cs_suf), "Rust": sum(1 for p in main_list if p.endswith("-Rust.ipynb")), "other": len(allset - py_suf - cs_suf - {p for p in main_list if p.endswith('-Rust.ipynb')})},
    "registry": {"fiches": fiches, "pairs": len(reg_py), "csharp_exists": len(reg_cs & allset)},
    "registry_python_without_Python_suffix": len({p for p in reg_py if not p.endswith('-Python.ipynb')}),
    "U1_suffix_Python": {"universe": len(py_suf), **u_suf},
    "U0_kernelspec_python": {"universe": len(ks_py), **u_ks},
    "U2_series_with_csharp": {"universe_python_in_series": u_ks_series, "without_own_twin": len(u_ks_series_no), "same_for_suffix_universe": len(u_suf_series_no)},
    "dirs_with_csharp": len(cs_dirs),
    "kernelspec_python_not_Python_suffix": len(ks_py - py_suf),
    "Python_suffix_not_kernelspec_python": len(py_suf - ks_py),
}
print(json.dumps(summary, indent=2, ensure_ascii=False))
print("samples U0:", sorted(u0)[:3])