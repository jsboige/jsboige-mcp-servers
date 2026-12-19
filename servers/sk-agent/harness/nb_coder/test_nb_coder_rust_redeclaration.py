"""Rust build tranches redeclared the code of earlier cells (ms#2279).

Measured 19/12 on five delivered Rust twins: 56-85 % of the code lines already seen in an
earlier cell, 73 to 247 top-level items declared again. evcxr keeps definitions across cells.
The build prompt now says so and carries an inventory of the items the kept cells define;
the run record keeps the ratio, so any gate is decided on a measured distribution.
"""
import asyncio
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

pytest.importorskip("mcp")

_DRV = Path(__file__).resolve().parent / "nb_coder_driver.py"
_spec = importlib.util.spec_from_file_location("nbcd_rustredecl", _DRV)
D = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(D)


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


# ---------------------------------------------------------------- the build prompt
def test_prompt_off_rust_is_unchanged():
    seg = [{"idx": 0, "cell_type": "code", "titre": "T"}]
    assert D.creation_json_prompt(seg, 5, "conv") == D.creation_json_prompt(
        seg, 5, "conv", rust_inventory_text=None)
    assert "evcxr GARDE" not in D.creation_json_prompt(seg, 5, "conv")


def test_prompt_on_rust_carries_the_rule_then_the_inventory():
    seg = [{"idx": 4, "cell_type": "code", "titre": "T"}]
    first = D.creation_json_prompt(seg, 5, "conv", rust_inventory_text="")
    assert D.RUST_KEEP_DEFS_RULE in first and "Ne redéclare" in first
    assert "INVENTAIRE" not in first
    later = D.creation_json_prompt(seg, 5, "conv",
                                   rust_inventory_text="- pub struct Graph (cellule 1)")
    assert D.RUST_KEEP_DEFS_RULE in later
    assert "INVENTAIRE" in later and "- pub struct Graph (cellule 1)" in later


# ---------------------------------------------------------------- the build loop
def _run(monkeypatch, notebook: str):
    plan = [{"idx": i, "cell_type": "code", "titre": f"c{i}"} for i in range(10)]
    sources = {0: "pub struct Graph {\n    n: usize,\n}\n",
               1: "fn bfs(g: &Graph) -> usize {\n    g.n\n}\n",
               8: "pub struct Graph {\n    n: usize,\n}\nprintln!(\"{}\", bfs(&Graph { n: 3 }));\n"}
    prompts: list[str] = []

    async def fake(session, args, rec, stage, prompt, conv, max_tokens=None):
        prompts.append(prompt)
        lo = 0 if stage == "2-build+0" else D.CREATE_SEGMENT
        cells = [_code(c["idx"], sources.get(c["idx"], f"let v{c['idx']} = 1;"))
                 for c in plan[lo:lo + D.CREATE_SEGMENT]]
        return {"response": "```json\n" + json.dumps({"cells": cells}) + "\n```",
                "conversation_id": "cx"}

    monkeypatch.setattr(D, "sk_call_retry", fake)
    rec: dict = {}
    args = SimpleNamespace(kernel_override=None, notebook=notebook)
    out = asyncio.run(D.create_segments(None, args, rec, None, plan, 10, ""))
    assert len(out["cells"]) == 10
    return rec, prompts


def test_a_rust_build_sends_the_inventory_and_records_the_ratio(monkeypatch):
    rec, prompts = _run(monkeypatch, "Series/Graphs-03-BFS-Rust.ipynb")
    assert len(prompts) == 2
    assert D.RUST_KEEP_DEFS_RULE in prompts[0] and "INVENTAIRE" not in prompts[0]
    assert "- pub struct Graph (cellule 0)" in prompts[1]
    assert "- fn bfs(g: &Graph) -> usize (cellule 1)" in prompts[1]
    red = rec["rust_redeclaration"]
    assert red["at"] == "build" and red["items_redeclared"] == 1 and red["lines_seen"] == 2


def test_a_non_rust_build_is_untouched(monkeypatch):
    rec, prompts = _run(monkeypatch, "Series/Graphs-03-BFS-CSharp.ipynb")
    assert all("evcxr GARDE" not in p for p in prompts)
    assert "rust_redeclaration" not in rec
