#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (19/12, ms#2279): no jsboige/vllm original. This tree is the source of
# truth; the vllm copy of the sibling tests stays frozen at
# 7a09e1caec22441d9402ab25a222206c8905bfe1 — never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Rust build tranches redeclared the code of earlier cells (ms#2279).

Measured 19/12 on five delivered Rust twins: 56-85 % of the code lines already seen in an
earlier cell, 73 to 247 top-level items declared again. evcxr keeps definitions across cells.
The build prompt now says so and carries an inventory of the items the cells kept BEFORE the
tranche define; the run record keeps the ratio, so any gate is decided on a measured
distribution.

The review of ms#2284 (19/12) is fixed here:
- the inventory of a tranche is filtered by POSITION (the cells before its first cell),
  never by what the first answer kept: a later cell that redeclared `fn dfs` made the rule
  ask the repair of the cell that defines it to omit it;
- bisect, half re-ask and repair are driven end to end, and the inventory each call receives
  is asserted;
- the off-Rust prompt is compared with the BASE's own output, not with itself: the fixtures
  of `build_prompt_fixtures/creation_json_prompt_off_rust_*.txt` are what
  `creation_json_prompt` returned at 88793db, the PR's parent;
- the inventory's cut reserves the inherent-impl lines instead of dropping them first;
- `use` is out of the rule and out of the inventory;
- an `impl` header spread over several lines keeps its item and its methods.

What evcxr does with a redeclaration, measured 19/12 on ai-01's kernel (the CoursIA
coordinator's probe and ours): a fn, struct, enum, const, type alias or static declared
again COMPILES; a `use` of an earlier cell is visible in the next, and a second `use`
compiles; evcxr REFUSES a trait impl, or an inherent method, declared again for a type that
is not itself declared again (conflicting implementations, duplicate definitions). The rule
serves cleanliness and output size, never a compilation error.

To regenerate a frozen prompt after a WANTED change of the prompt: from the repo root, load
the base driver (`git show <base>:servers/sk-agent/harness/nb_coder/nb_coder_driver.py`)
as a module `base`, then for each name, case in OFF_RUST_CASES write
`base.creation_json_prompt(**case)` to
`build_prompt_fixtures/creation_json_prompt_off_rust_<name>.txt` (UTF-8, LF, no final
newline added) and name the new base in `OFF_RUST_BASE`.
"""
import asyncio
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

pytest.importorskip("mcp")

HERE = Path(__file__).resolve().parent
_DRV = HERE / "nb_coder_driver.py"
_spec = importlib.util.spec_from_file_location("nbcd_rustredecl", _DRV)
D = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(D)

FIXTURES = HERE / "build_prompt_fixtures"
OFF_RUST_BASE = "88793db"       # the parent of ms#2284: main's prompt before ms#2279


def _code(idx: int, source: str) -> dict:
    return {"idx": idx, "cell_type": "code", "source": source}


def _kinds(source: str) -> list[tuple[str, str]]:
    return [(k, n) for k, n, _ in D.rust_items(source)]


# ---------------------------------------------------------------- the extractor
def test_items_read_the_qualified_forms():
    src = "\n".join([
        "pub fn bfs(g: &Graph, start: usize) -> Vec<usize> {",
        "pub(crate) struct Graph {",
        "async fn fetch() {}",
        "const fn square(x: u32) -> u32 { x * x }",
        "const MAX: usize = 10;",
        "static mut COUNTER: u32 = 0;",
        'extern "C" fn callback() {}',
        "unsafe fn raw() {}",
        "enum Color { Red, Green }",
        "pub trait Shape {",
        "type Weight = f64;",
        "mod util {",
        "macro_rules! square {",
    ])
    assert _kinds(src) == [
        ("fn", "bfs"), ("struct", "Graph"), ("fn", "fetch"), ("fn", "square"),
        ("const", "MAX"), ("static", "COUNTER"), ("fn", "callback"), ("fn", "raw"),
        ("enum", "Color"), ("trait", "Shape"), ("type", "Weight"), ("mod", "util"),
        ("macro", "square"),
    ]


def test_trait_impls_are_items_inherent_impls_are_not():
    src = "\n".join([
        "impl<T: Into<String>> From<T> for Name {",
        "impl<F: Fn() -> u32> Runner for Wrapper<F> where F: Copy {",
        "impl fmt::Display for Graph {",
        "impl Graph {",                 # inherent: may legally be split across cells
        "impl<T> Stack<T> {",
    ])
    assert _kinds(src) == [("impl", "From<T> for Name"), ("impl", "Runner for Wrapper<F>"),
                           ("impl", "fmt::Display for Graph")]


def test_nested_items_and_comments_are_not_top_level():
    src = "fn main() {\n    fn helper() {}\n    struct Local;\n}\n// fn commented() {}\n"
    assert _kinds(src) == [("fn", "main")]


def test_the_declaration_line_drops_its_brace_and_is_bounded():
    (row,) = D.rust_items("pub fn bfs(g: &Graph) -> Vec<usize> {")
    assert row[2] == "pub fn bfs(g: &Graph) -> Vec<usize>"
    long = "fn f(" + ", ".join(f"a{k}: u64" for k in range(60)) + ") {"
    assert len(D.rust_items(long)[0][2]) == D.RUST_DECL_CHARS


IMPL_GRAPH = "\n".join([
    "impl Graph {",
    "    pub fn new(n: usize) -> Self {",
    "        fn local_helper() {}",      # nested in a method body: not a method
    "        Graph { n }",
    "    }",
    "    fn degree(&self) -> usize { 0 }",
    "}",
    "impl fmt::Display for Graph {",    # a trait impl: the impl is the item, not its fns
    "    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result { Ok(()) }",
    "}",
    "fn free() {}",
])


def test_methods_of_inherent_impls_only_at_the_block_level():
    assert D.rust_methods(IMPL_GRAPH) == [("Graph", "new"), ("Graph", "degree")]
    assert D.rust_methods("impl<T: Clone> Stack<T> {\n    fn push(&mut self, v: T) {}\n}\n") == [
        ("Stack<T>", "push")]


# an `impl` header spread over several lines: the type or the generic list on the next
# line, a `where` clause on its own line, the brace on its own line, comments in between
IMPL_OVER_SEVERAL_LINES = "\n".join([
    "impl<T: Clone + PartialEq>",
    "    Matrix<T>",
    "{",
    "    pub fn new(rows: usize, cols: usize) -> Self {",
    "        fn local() {}",
    "        Matrix { rows, cols }",
    "    }",
    "}",
    "impl<T> Matrix<T>",
    "where",
    "    T: Clone,",
    "{",
    "    fn shape(&self) -> (usize, usize) { (1, 2) }",
    "}",
    "impl<",
    "    T: Copy,",
    "> Buffer<T> {",
    "    fn get(&self, k: usize) -> T { self.v[k] }",
    "}",
    "impl<T: Into<String>> From<T>",
    "    for Name",
    "{",
    "    fn from(v: T) -> Self { Name(v.into()) }",
    "}",
    "impl fmt::Display for Matrix<T>",
    "where T: Debug",
    "{",
    "    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result { Ok(()) }",
    "}",
    "impl Default for Name;",
    "fn after_a_braceless_impl() {}",
    "impl<T> Graph<T>   // the graph",
    "where",
    "    T: Clone,   // bound",
    "{",
    "    fn nodes(&self) -> usize { 0 }",
    "}",
])


def test_an_impl_header_over_several_lines_keeps_its_item_and_its_methods():
    """ms#2284 review (3c): on the reviewed head the first line alone was read -- `impl<T:
    Clone + PartialEq>` has no type, a `where` at column 0 ended the block --, and the
    trait impl, the inherent impl and their methods were lost."""
    assert D.rust_methods(IMPL_OVER_SEVERAL_LINES) == [
        ("Matrix<T>", "new"), ("Matrix<T>", "shape"), ("Buffer<T>", "get"),
        ("Graph<T>", "nodes")]
    assert _kinds(IMPL_OVER_SEVERAL_LINES) == [
        ("impl", "From<T> for Name"), ("impl", "fmt::Display for Matrix<T>"),
        ("impl", "Default for Name"), ("fn", "after_a_braceless_impl")]
    (decl,) = [d for k, n, d in D.rust_items(IMPL_OVER_SEVERAL_LINES)
               if n == "From<T> for Name"]
    assert decl == "impl<T: Into<String>> From<T> for Name"


def test_the_joined_header_is_bounded_and_stops_at_a_blank_line():
    many = "impl<T>\n" + "\n".join(f"    T: Bound{k}," for k in range(12)) + "\n{"
    assert D.rust_methods(many + "\n    fn m(&self) {}\n}") == []
    blank = "impl<T> Matrix<T>\n\n{\n    fn m(&self) {}\n}"
    assert D.rust_methods(blank) == [("Matrix<T>", "m")]   # as before the join
    assert D._rust_lines("fn f() {}\nimpl A {\n    fn a() {}\n}\n") == [
        "fn f() {}", "impl A {", "    fn a() {}", "}"]


# ---------------------------------------------------------------- the inventory
def test_inventory_keeps_the_first_declaration_and_its_cell():
    cells = [_code(1, "pub struct Graph {\n    n: usize,\n}\nfn bfs(g: &Graph) {\n}\n"),
             {"idx": 2, "cell_type": "markdown", "source": "fn not_code() {}"},
             _code(3, "pub struct Graph {\n    n: usize,\n}\nfn dfs(g: &Graph) {\n}\n")]
    inv = D.rust_inventory(cells)
    assert inv.splitlines() == ["- pub struct Graph (cellule 1)", "- fn bfs(g: &Graph) (cellule 1)",
                                "- fn dfs(g: &Graph) (cellule 3)"]


def test_inventory_lists_the_methods_of_each_inherent_impl():
    cells = [_code(2, "pub struct Graph {\n    n: usize,\n}\n" + IMPL_GRAPH),
             _code(5, "impl Graph {\n    fn new(n: usize) -> Self { Graph { n } }\n"
                      "    fn edges(&self) -> usize { 0 }\n}\n")]
    inv = D.rust_inventory(cells).splitlines()
    assert "- impl fmt::Display for Graph (cellule 2)" in inv
    assert inv[-1] == "- impl Graph : méthodes new, degree, edges (cellules 2, 5)"


def test_inventory_cut_is_declared():
    cells = [_code(0, "\n".join(f"fn f{k}() {{}}" for k in range(12)))]
    inv = D.rust_inventory(cells, max_lines=5).splitlines()
    assert len(inv) == 6 and inv[-1] == "- …[7 élément(s) de plus non listés]"


def test_the_inventory_cut_reserves_the_impl_lines():
    """ms#2284 review (3a): the impl lines came AFTER the items, so above the cap every one
    of them went first. The budget is shared the other way round: the impl lines are kept,
    the items are cut, the dropped count is declared."""
    cells = [_code(0, "\n".join(f"fn f{k}() {{}}" for k in range(12))
                   + "\nimpl Graph {\n    fn new() -> Self { Graph }\n}\n")]
    inv = D.rust_inventory(cells, max_lines=5).splitlines()
    assert inv == [f"- fn f{k}() {{}} (cellule 0)" for k in range(4)] + [
        "- impl Graph : méthodes new (cellule 0)", "- …[8 élément(s) de plus non listés]"]
    # impl lines alone over the budget: cut too, and declared
    seven = [_code(0, "\n".join(f"impl T{k} {{\n    fn m(&self) {{}}\n}}" for k in range(7)))]
    inv = D.rust_inventory(seven, max_lines=3).splitlines()
    assert len(inv) == 4 and inv[-1] == "- …[4 élément(s) de plus non listés]"
    assert [ln.split(" :")[0] for ln in inv[:3]] == ["- impl T0", "- impl T1", "- impl T2"]


# ---------------------------------------------------------------- the ratio
def test_ratio_counts_seen_lines_and_redeclared_items():
    first = "struct P {\n    x: f64,\n}\nfn norm(p: &P) -> f64 {\n    p.x.abs()\n}\n"
    again = first + "// commentaire\nprintln!(\"{}\", norm(&P { x: -2.0 }));\n"
    r = D.rust_redeclaration([_code(0, first), {"cell_type": "markdown", "source": first},
                              _code(2, again)])
    # bracket-only lines and comments are not code lines: 4 in each cell, plus the println
    assert r["code_lines"] == 4 + 5 and r["lines_seen"] == 4
    assert r["lines_seen_pct"] == round(100 * 4 / 9, 1)
    assert r["items_redeclared"] == 2 and r["items_redeclared_distinct"] == 2
    assert r["worst_cell"] == {"cell": 2, "lines": 5, "seen": 4, "seen_pct": 80.0}


def test_ratio_counts_repeated_methods_not_a_split_impl():
    split = "impl Graph {\n    fn edges(&self) -> usize { 0 }\n}\n"     # adds a method
    r = D.rust_redeclaration([_code(0, IMPL_GRAPH), _code(1, split)])
    assert r["methods_redeclared"] == 0
    r = D.rust_redeclaration([_code(0, IMPL_GRAPH), _code(1, IMPL_GRAPH)])
    assert r["methods_redeclared"] == 2 and r["methods_redeclared_distinct"] == 2
    assert r["items_redeclared"] == 2          # the Display impl and `free`


def test_ratio_of_a_clean_notebook_is_zero():
    r = D.rust_redeclaration([_code(0, "struct P;\n"), _code(1, "fn f(p: &P) {}\n")])
    assert r["lines_seen"] == 0 and r["items_redeclared"] == 0 and r["worst_cell"] is None


def test_ratio_reads_an_impl_header_over_several_lines():
    first = "impl Matrix {\n    fn rows(&self) -> usize { 0 }\n}\n"
    again = "impl Matrix\nwhere\n    Matrix: Sized,\n{\n    fn rows(&self) -> usize { 1 }\n}\n"
    r = D.rust_redeclaration([_code(0, first), _code(1, again)])
    assert r["methods_redeclared"] == 1 and r["methods_redeclared_distinct"] == 1


# ---------------------------------------------------------------- the build prompt
# the inputs of the three frozen prompts: no twin, the Python and C# twins, local modules
PY_TWIN = [
    {"cell_type": "markdown", "source": "# Graphes — parcours en largeur\n\nLe parcours "
                                        "explore le graphe par niveaux.\n\nPlace dans l'Epic "
                                        "#27100 (référence de coordination).\n"},
    {"cell_type": "code", "execution_count": 1,
     "source": "from collections import deque\n\n# file d'attente des sommets à visiter\n"
               "def bfs(g, start):\n    seen = {start}\n    q = deque([start])\n    while q:\n"
               "        u = q.popleft()\n        for v in g[u]:\n            if v not in seen:\n"
               "                seen.add(v)\n                q.append(v)\n    return seen\n",
     "outputs": [{"output_type": "stream", "name": "stdout", "text": "{'A', 'B', 'C'}\n"}]},
    {"cell_type": "markdown", "source": "## Complexité\n\nChaque sommet est visité une fois."},
    {"cell_type": "markdown", "source": "> Carnet issu de l'EPIC #27100."},
]
CS_TWIN = [
    {"cell_type": "markdown", "source": "# Graphes — parcours en largeur"},
    {"cell_type": "code", "execution_count": 1, "outputs": [],
     "source": "// file d'attente des sommets à visiter\nvar seen = new HashSet<int>();\n"},
    {"cell_type": "markdown", "source": "## Complexité"},
    {"cell_type": "markdown", "source": "> Carnet issu de l'EPIC #27100."},
]
MODULES = [
    {"name": "ict.limit_sets", "file": "ict/limit_sets.py",
     "defs": ["detect_regime(", "basin_family("],
     "source": "def detect_regime(xs):\n    return [x for x in xs if x]\n\n\n"
               "def basin_family(xs, tol=1e-9):\n    return detect_regime(xs)\n"},
    {"name": "ict.meta", "file": "ict/meta.py", "defs": ["meta_proxy("]},
]
OFF_RUST_CASES = {
    "bare": dict(segment_cells=[{"idx": 0, "cell_type": "markdown", "titre": "Titre"},
                                {"idx": 5, "cell_type": "code", "titre": "boucle"}],
                 n_src_cells=29, conventions="conv : pas de lien externe"),
    "twin": dict(segment_cells=[{"idx": 0, "cell_type": "markdown", "titre": "Titre"},
                                {"idx": 1, "cell_type": "code", "titre": "bfs"},
                                {"idx": 3, "cell_type": "markdown", "titre": "Complexité"}],
                 n_src_cells=4, conventions="", src_cells=PY_TWIN, cs_cells=CS_TWIN),
    "modules": dict(segment_cells=[{"idx": 2, "cell_type": "code", "titre": "detect"}],
                    n_src_cells=6, conventions="Conventions de livraison : garde les sorties.",
                    modules=MODULES),
}


def _first_diff(got: str, want: str) -> str:
    for k, (a, b) in enumerate(zip(got.splitlines(), want.splitlines())):
        if a != b:
            return f"first difference at line {k}: {a[:120]!r} != {b[:120]!r}"
    return f"{len(got)} chars against {len(want)}"


@pytest.mark.parametrize("name", sorted(OFF_RUST_CASES))
def test_the_prompt_off_rust_is_byte_for_byte_the_base_prompt(name):
    """ms#2284 review (2): the reviewed head compared the function with itself -- the same
    call twice. The fixtures are what `creation_json_prompt` returned at 88793db, the
    PR's parent (main's prompt before ms#2279): with no Rust argument, and with None."""
    frozen = (FIXTURES / f"creation_json_prompt_off_rust_{name}.txt").read_text(encoding="utf-8")
    assert frozen.startswith("TOUR 2 — CRÉATION, TRANCHE COURANTE") and len(frozen) > 1500
    got = D.creation_json_prompt(**OFF_RUST_CASES[name])
    assert got == frozen, (f"the off-Rust prompt '{name}' is no more the base prompt: "
                           f"{_first_diff(got, frozen)}. If the change is wanted, regenerate "
                           "the fixtures from the base driver (module docstring).")
    assert D.creation_json_prompt(**OFF_RUST_CASES[name], rust_inventory_text=None) == frozen
    assert "evcxr GARDE" not in frozen and "INVENTAIRE" not in frozen


def test_prompt_on_rust_carries_the_rule_then_the_inventory():
    seg = [{"idx": 4, "cell_type": "code", "titre": "T"}]
    first = D.creation_json_prompt(seg, 5, "conv", rust_inventory_text="")
    assert D.RUST_KEEP_DEFS_RULE in first and "Ne redéclare" in first
    assert "INVENTAIRE" not in first
    later = D.creation_json_prompt(seg, 5, "conv",
                                   rust_inventory_text="- pub struct Graph (cellule 1)")
    assert D.RUST_KEEP_DEFS_RULE in later
    assert "INVENTAIRE" in later and "- pub struct Graph (cellule 1)" in later
    assert D.rust_defs_block(None) == "" and D.rust_defs_block("") == "\n" + D.RUST_KEEP_DEFS_RULE


def test_the_rule_claims_cleanliness_not_a_compilation_error():
    """A fn, struct, enum, const, type alias or static declared again COMPILES on evcxr
    (measured 19/12 on ai-01's kernel). The rule asks for clean, shorter cells: it must not
    say, or imply, that a redeclaration breaks the build."""
    low = D.RUST_KEEP_DEFS_RULE.lower()
    for word in ("erreur", "compil", "refus", "échou", "casse", "interdit", "obligé"):
        assert word not in low, word
    assert "Ne redéclare AUCUN élément" in D.RUST_KEEP_DEFS_RULE   # an instruction, that is all


def test_use_is_out_of_the_rule_and_out_of_the_inventory():
    """ms#2284 review (3b): the rule named `use` among the kept kinds, the inventory never
    listed them -- an instruction with nothing behind it. Measured 19/12 on ai-01's evcxr:
    a `use` of an earlier cell is visible in the next, and a second `use` compiles; the
    repeated `use` lines are 0-1.7 % of the already-seen lines of the five notebooks (0 to
    15 lines). The rule leaves them to the model; the inventory lists definitions only."""
    assert "fn, struct, enum, trait, impl, const, type." in D.RUST_KEEP_DEFS_RULE
    assert "type, use" not in D.RUST_KEEP_DEFS_RULE
    assert "Les `use` ne sont pas dans l'inventaire" in D.RUST_KEEP_DEFS_RULE
    src = "use std::collections::HashMap;\nuse std::fmt::Display as Show;\nfn f() {}\n"
    assert _kinds(src) == [("fn", "f")]
    assert D.rust_methods("use std::fmt::Display;\n") == []
    assert D.rust_inventory([_code(0, src)]) == "- fn f() {} (cellule 0)"


# ---------------------------------------------------------------- the build loop
NOTEBOOK_RUST = "Series/Graphs-03-BFS-Rust.ipynb"
NOTEBOOK_CS = "Series/Graphs-03-BFS-CSharp.ipynb"


def _plan(n: int) -> list:
    return [{"idx": i, "cell_type": "code", "titre": f"c{i}"} for i in range(n)]


def _source(idx: int) -> str:
    """One distinct item per cell, so an inventory line names its cell -- and the
    redeclarations the delivered twins carry: cells 12 and 14 re-paste an item of an EARLIER
    cell (`fn dfs` of cell 9, `fn f13` of cell 13)."""
    if idx == 0:
        return "pub struct Graph {\n    n: usize,\n}\n"
    if idx in (9, 12):
        return "fn dfs(g: &Graph) -> usize {\n    g.n\n}\n"
    if idx == 14:
        return "fn f13() -> u32 {\n    14\n}\n"
    return f"fn f{idx}() -> u32 {{\n    {idx}\n}}\n"


def _cells(idxs) -> list:
    return [_code(i, _source(i)) for i in idxs]


def _answer(cells: list) -> str:
    return "```json\n" + json.dumps({"cells": cells, "notes": ""}) + "\n```"


_CUT = '```json\n{"cells": [{"idx": 8, "cell_type": "code", "source": "fn cut_here('
_REFUSAL = ('```json\n{"cells": [], "notes": "Impossible de livrer fidèlement cette tranche '
            'sans risquer de substituer un calcul non équivalent."}\n```')


def _run(monkeypatch, script, notebook: str = NOTEBOOK_RUST, n: int = 16):
    """Drive create_segments with a scripted model: script(stage, prompt) -> the answer."""
    calls: list[tuple[str, str]] = []

    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None):
        calls.append((stage, prompt))
        return {"response": script(stage, prompt), "conversation_id": "cx"}

    monkeypatch.setattr(D, "sk_call_retry", fake)
    rec: dict = {}
    args = SimpleNamespace(kernel_override=None, notebook=notebook)
    out = asyncio.run(D.create_segments(None, args, rec, None, _plan(n), n, ""))
    return out, rec, calls


def _prompt(calls, stage: str) -> str:
    got = [p for s, p in calls if s == stage]
    assert len(got) == 1, f"{stage} was asked {[s for s, _ in calls]}"
    return got[0]


def _inventory(prompt: str) -> list[str]:
    """The inventory lines a build prompt carries; [] when it carries none."""
    if "INVENTAIRE" not in prompt:
        return []
    return prompt.split("INVENTAIRE", 1)[1].split("\n", 1)[1].split("\n\n", 1)[0].splitlines()


def _complete(stage: str, prompt: str) -> str:
    """A model that answers every tranche in full."""
    if stage == "2-build+0":
        return _answer(_cells(range(8)))
    if stage == "2-build+8":
        return _answer(_cells(range(8, 16)))
    raise AssertionError(f"unexpected call {stage}")


def test_a_rust_build_sends_the_inventory_and_records_the_ratio(monkeypatch):
    out, rec, calls = _run(monkeypatch, _complete)
    assert [s for s, _ in calls] == ["2-build+0", "2-build+8"]
    assert D.RUST_KEEP_DEFS_RULE in calls[0][1] and "INVENTAIRE" not in calls[0][1]
    assert _inventory(calls[1][1]) == [
        "- pub struct Graph (cellule 0)", "- fn f1() -> u32 (cellule 1)",
        "- fn f2() -> u32 (cellule 2)", "- fn f3() -> u32 (cellule 3)",
        "- fn f4() -> u32 (cellule 4)", "- fn f5() -> u32 (cellule 5)",
        "- fn f6() -> u32 (cellule 6)", "- fn f7() -> u32 (cellule 7)"]
    assert [c["idx"] for c in out["cells"]] == list(range(16))
    red = rec["rust_redeclaration"]
    # cell 12 re-pastes `fn dfs` (2 lines), cell 14 `fn f13` (its first line): 2 items, 3 lines
    assert red["at"] == "build" and red["items_redeclared"] == 2 and red["lines_seen"] == 3


def test_a_non_rust_build_is_untouched(monkeypatch):
    out, rec, calls = _run(monkeypatch, _complete, notebook=NOTEBOOK_CS)
    assert all("evcxr GARDE" not in p and "INVENTAIRE" not in p for _, p in calls)
    assert "rust_redeclaration" not in rec
    assert [c["idx"] for c in out["cells"]] == list(range(16))


def test_a_repair_gets_the_inventory_of_the_cells_before_the_missing_one(monkeypatch):
    """ms#2284 review (1). The first answer of segment 1 omits cell 9 and keeps cell 12,
    which redeclares `fn dfs`. On the reviewed head the repair of cell 9 received every
    kept cell: its inventory said `fn dfs … (cellule 12)`, and the rule asks not to
    redeclare what the inventory lists -- cell 9 would have lost a definition that no cell
    before it holds. The inventory is filtered by position: cells 0..8, nothing after."""
    def script(stage, prompt):
        if stage == "2-build+8":
            return _answer(_cells([8, 10, 11, 12, 13, 14, 15]))      # 9 omitted
        if stage == "2-build+8+repair":
            return _answer(_cells([9]))
        return _complete(stage, prompt)

    out, rec, calls = _run(monkeypatch, script)
    assert [s for s, _ in calls] == ["2-build+0", "2-build+8", "2-build+8+repair"]
    first = _inventory(_prompt(calls, "2-build+8"))            # the first ask: segment 0
    assert first == D.rust_inventory(_cells(range(8))).splitlines()
    repair = _inventory(_prompt(calls, "2-build+8+repair"))
    assert repair == D.rust_inventory(_cells(range(9))).splitlines()
    assert "- pub struct Graph (cellule 0)" in repair and "- fn f8() -> u32 (cellule 8)" in repair
    assert not any("dfs" in ln for ln in repair)
    assert not any(f"cellule {i}" in ln for i in (10, 11, 12, 13, 14, 15) for ln in repair)
    assert D.RUST_KEEP_DEFS_RULE in _prompt(calls, "2-build+8+repair")
    assert rec["segments"][1]["repair"] == {"filled": [9], "chars": len(_answer(_cells([9])))}
    assert [c["idx"] for c in out["cells"]] == list(range(16)) and "verdict" not in rec


def test_a_bisect_hands_each_half_the_cells_before_it(monkeypatch):
    """The tranche comes back cut: the two halves are asked in turn, the second receives
    what the first kept."""
    def script(stage, prompt):
        if stage == "2-build+8":
            return _CUT
        if stage == "2-build+8+h0":
            return _answer(_cells(range(8, 12)))
        if stage == "2-build+8+h1":
            return _answer(_cells(range(12, 16)))
        return _complete(stage, prompt)

    out, rec, calls = _run(monkeypatch, script)
    assert [s for s, _ in calls] == ["2-build+0", "2-build+8", "2-build+8+h0", "2-build+8+h1"]
    assert rec["bisected"] == [8] and rec["bisect_cause"] == {"8": "truncated"}
    before_8 = D.rust_inventory(_cells(range(8))).splitlines()
    before_12 = D.rust_inventory(_cells(range(12))).splitlines()
    assert _inventory(_prompt(calls, "2-build+8")) == before_8
    assert _inventory(_prompt(calls, "2-build+8+h0")) == before_8
    assert _inventory(_prompt(calls, "2-build+8+h1")) == before_12
    assert all(D.RUST_KEEP_DEFS_RULE in p for _, p in calls[1:])
    assert [c["idx"] for c in out["cells"]] == list(range(16))


def test_a_reask_gets_the_inventory_of_the_cells_before_the_tranche(monkeypatch):
    """The tranche parses with no cell (a declared refusal): ONE corrective re-ask, on the
    same conversation, with the rule and the inventory of the cells before the tranche."""
    def script(stage, prompt):
        if stage == "2-build+8":
            return _REFUSAL
        if stage == "2-build+8+recover":
            return _answer(_cells(range(8, 16)))
        return _complete(stage, prompt)

    out, rec, calls = _run(monkeypatch, script)
    assert [s for s, _ in calls] == ["2-build+0", "2-build+8", "2-build+8+recover"]
    want = D.rust_inventory(_cells(range(8))).splitlines()
    assert _inventory(_prompt(calls, "2-build+8")) == want
    reask = _prompt(calls, "2-build+8+recover")
    assert "TA RÉPONSE PRÉCÉDENTE NE LIVRE AUCUNE CELLULE" in reask
    assert D.RUST_KEEP_DEFS_RULE in reask and _inventory(reask) == want
    assert rec["stage2_empty_recover"] == [
        {"stage": "2-build+8+recover", "class": "declared-refusal", "ok": True, "kept": 8,
         "chars": len(_answer(_cells(range(8, 16))))}]
    assert [c["idx"] for c in out["cells"]] == list(range(16)) and "verdict" not in rec


def test_a_bisect_half_reask_and_its_repair_get_the_cells_before_them(monkeypatch):
    """Cut tranche; the first half answers in full; the second half is a refusal, then its
    re-ask keeps three of its four cells (13 omitted; 14 kept, and it redeclares `fn f13`,
    the item cell 13 defines). The half's re-ask receives cells 0..11; the repair of cell 13
    receives cells 0..12 and never 14 -- on the reviewed head it said `fn f13 (cellule 14)`."""
    def script(stage, prompt):
        if stage == "2-build+8":
            return _CUT
        if stage == "2-build+8+h0":
            return _answer(_cells(range(8, 12)))
        if stage == "2-build+8+h1":
            return _REFUSAL
        if stage == "2-build+8+h1+recover":
            return _answer(_cells([12, 14, 15]))
        if stage == "2-build+8+repair":
            return _answer(_cells([13]))
        return _complete(stage, prompt)

    out, rec, calls = _run(monkeypatch, script)
    assert [s for s, _ in calls] == ["2-build+0", "2-build+8", "2-build+8+h0", "2-build+8+h1",
                                     "2-build+8+h1+recover", "2-build+8+repair"]
    before_12 = D.rust_inventory(_cells(range(12))).splitlines()
    assert _inventory(_prompt(calls, "2-build+8+h1")) == before_12
    assert _inventory(_prompt(calls, "2-build+8+h1+recover")) == before_12
    repair = _inventory(_prompt(calls, "2-build+8+repair"))
    assert repair == D.rust_inventory(_cells(range(13))).splitlines()
    assert not any("f13" in ln for ln in repair)
    assert not any(f"cellule {i}" in ln for i in (14, 15) for ln in repair)
    assert rec["bisected"] == [8] and rec["segments"][1]["repair"]["filled"] == [13]
    assert [c["idx"] for c in out["cells"]] == list(range(16)) and "verdict" not in rec


def test_a_non_rust_walk_carries_no_rule_and_no_inventory(monkeypatch):
    """The same cut, refusal and repair off Rust: the prompts of every walk carry no Rust
    block, and no record key is added."""
    def script(stage, prompt):
        if stage == "2-build+8":
            return _CUT
        if stage == "2-build+8+h0":
            return _answer(_cells(range(8, 12)))
        if stage == "2-build+8+h1":
            return _REFUSAL
        if stage == "2-build+8+h1+recover":
            return _answer(_cells([12, 14, 15]))
        if stage == "2-build+8+repair":
            return _answer(_cells([13]))
        return _complete(stage, prompt)

    out, rec, calls = _run(monkeypatch, script, notebook=NOTEBOOK_CS)
    assert len(calls) == 6
    assert all("evcxr GARDE" not in p and "INVENTAIRE" not in p for _, p in calls)
    assert "rust_redeclaration" not in rec and rec["bisected"] == [8]
    assert [c["idx"] for c in out["cells"]] == list(range(16))
