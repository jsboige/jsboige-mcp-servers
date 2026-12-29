"""Offline regressions for Rust hygiene gate isolation."""
import importlib.util
import json
from pathlib import Path

import pytest


HERE = Path(__file__).resolve().parent


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


H = load("nb_coder_rust_hygiene")
D = load("nb_coder_driver")


def test_invalid_svg_viewbox_is_unreadable():
    assert H._frame('<svg viewBox="0 0 w 10"></svg>') is None


def test_gate_does_not_run_advisory_rules(tmp_path, monkeypatch):
    src, dst = tmp_path / "src.ipynb", tmp_path / "dst.ipynb"
    src.write_text(json.dumps({"cells": []}), encoding="utf-8")
    dst.write_text(json.dumps({"cells": []}), encoding="utf-8")
    monkeypatch.setattr(H, "figures_out_of_frame", lambda cells: 1 / 0)
    assert H.read_findings(src, dst, rules={"python-banner"}) == []
    assert D.rust_hygiene_gate(src, dst)["detail"]["measured"] is True


def test_gate_reports_measurement_error(tmp_path):
    result = D.rust_hygiene_gate(tmp_path / "missing", tmp_path / "missing-too")
    assert result["detail"]["measured"] is False


def test_literal_advisory_does_not_block(tmp_path):
    src, dst = tmp_path / "src.ipynb", tmp_path / "dst.ipynb"
    src.write_text(json.dumps({"cells": [{"cell_type": "code", "source": "",
        "outputs": [{"text": "8000\n254\n"}]}]}), encoding="utf-8")
    dst.write_text(json.dumps({"cells": [{"cell_type": "code",
        "source": "assert_eq!(50 * 160, 8000); assert_eq!(256 - 2, 254);",
        "outputs": []}]}), encoding="utf-8")
    assert any(f["rule"] == "twin-literal" for f in H.read_findings(src, dst))
    gate = D.rust_hygiene_gate(src, dst)
    assert gate["ok"] and gate["detail"]["measured"]


def test_a_macro_the_contract_refuses_is_named_before_the_push():
    """22/12, CoursIA#33745 cell 19: `panic!` on an incoherent transition passed every gate;
    the consuming repo's contract C.1 refuses it. The reading is the contract's: a comment
    does not count, a string does."""
    def code(src):
        return {"cell_type": "code", "source": src, "outputs": []}
    rs = {"cells": [
        {"cell_type": "markdown", "source": "`panic!` en prose"},
        code("if tau > n { panic!(\"transition incohérente\"); }"),
        code("// jamais de todo!() ici\n/* ni\nunimplemented!() */\nassert!(tau <= n, \"x\");"),
        code("fn f(k: u8) -> u8 { match k { 0 => 1, _ => unreachable!() } }\ntodo!()"),
        code("let s = std::panic::catch_unwind(|| 1);"),
    ]}
    found = H.hygiene_findings({"cells": []}, rs, rules={"failing-macro"})
    assert [(f["cell"], f["rule"]) for f in found] == [(1, "failing-macro"), (3, "failing-macro")]
    assert "assert!(condition" in found[0]["text"]
    assert "`todo!`, `unreachable!`" in found[1]["text"]


# ---- 29/12, CoursIA#35258: the twin's training scores passed off as the port's own ----------------

def _pair(tmp_path, py_out, rs_src, py_src="print(score)"):
    src, dst = tmp_path / "src.ipynb", tmp_path / "dst.ipynb"
    src.write_text(json.dumps({"cells": [{"cell_type": "code", "source": py_src,
        "outputs": [{"text": py_out}]}]}), encoding="utf-8")
    dst.write_text(json.dumps({"cells": [{"cell_type": "code", "source": rs_src,
        "outputs": []}]}), encoding="utf-8")
    return src, dst


SAC = "SAC Parking : reward moyen=-84.19 +/- 71.91\n"


def _rules(tmp_path, *args, **kw):
    return [f["rule"] for f in D.rust_hygiene_gate(*_pair(tmp_path, *args, **kw))["detail"]["findings"]]


def test_a_result_of_the_twin_printed_as_text_blocks(tmp_path):
    src, dst = _pair(tmp_path, SAC, 'println!("SAC Parking : reward moyen=-84.19 +/- 71.91");')
    gate = D.rust_hygiene_gate(src, dst)
    assert not gate["ok"] and gate["detail"]["cells"] == [0]
    assert "84.19, 71.91" in gate["detail"]["findings"][0]["text"]
    assert _rules(tmp_path, SAC, 'txt.push_str("reward moyen=-84.19");') == ["copied-result"]


def test_a_computed_line_a_figure_and_a_named_reference_pass(tmp_path):
    for rs in ('println!("SAC Parking : reward moyen={:.2} +/- {:.2}", m, s);',
               'println!("mesuré {:.2}, publié 84.19", m);',
               'println!("valeur de référence : 84.19");',
               "svg.push_str(\"<text x='84.19' y='71.91'>épisode</text>\");",
               '// println!("reward moyen=-84.19");',
               'println!("reward moyen=-84.19 {{}}");'):
        expected = ["copied-result"] if "{{}}" in rs else []      # `{{}}` prints braces, no value
        assert _rules(tmp_path, SAC, rs) == expected, rs


def test_a_number_the_source_writes_or_a_library_version_is_not_a_result(tmp_path):
    assert _rules(tmp_path, "gamma=0.985\n", 'println!("gamma=0.985");', py_src="gamma = 0.985") == []
    # the version is `python-banner`'s to read
    assert "copied-result" not in _rules(tmp_path, "Python 3.13.1\n3.13\n", 'println!("Python 3.13");')
    assert _rules(tmp_path, "0.2500 0.5000\n", 'println!("quarts : 0.2500, 0.5000");') == []


def test_a_search_toward_a_result_of_the_twin_blocks(tmp_path):
    out = "Récompense : 465.1 +/- 12.0\n"
    for rs in ("for g in 0..30_000 { if (score(g) - 465.1).abs() < 0.05 { garde = g; break; } }",
               "let perte = (moyenne - 465.1_f64).powi(2);"):
        assert _rules(tmp_path, out, rs) == ["aimed-result"], rs
    # an assertion on the same number is `twin-literal`, advisory: it steers nothing
    assert _rules(tmp_path, out, "assert!((moyenne - 465.1).abs() < 0.05);") == []
    assert _rules(tmp_path, out, "let ecart = (moyenne - cible).abs();") == []


# ---- 29/12, CoursIA#35258, RL-03: approved, and nothing in it ran the library it quotes ----------

def _cell(src, out=""):
    return {"cell_type": "code", "source": src, "outputs": [{"output_type": "stream", "text": out}]}


def _facade(src, out=""):
    found = H.hygiene_findings({"cells": []}, {"cells": [_cell(src, out)]}, rules={"library-log", "fake-video"})
    return [f["rule"] for f in found]


@pytest.mark.parametrize("line", [
    "Wrapping the env with a `Monitor` wrapper", "Using cuda device", "Initializing NUTS using jitter+adapt_diag...",
    "Build completed successfully (3025 jobs).", "<Figure size 1000x380 with 2 Axes>", "NUTS: [mu, sigma]",
    "The rhat statistic is larger than 1.01 for some parameters.", "type de retour : <class 'int'>"])
def test_a_line_only_another_program_writes_is_refused_when_copied(line):
    assert _facade(f'println!("{line}");', line + "\n") == ["library-log"]
    # the usual detour: a whole recorded log in a raw string
    assert _facade(f'let journal = r#"Lancement\n{line}"#; println!("{{}}", journal);',
                   f"Lancement\n{line}\n") == ["library-log"]


def test_a_log_relayed_from_a_real_run_is_not_a_copy():
    run = ('let o = std::process::Command::new("lake").arg("build").output().unwrap(); let t = String::from_utf8(o.stdout)'
           '.unwrap(); assert!(t.contains("Build completed successfully")); println!("{}", t);')
    assert _facade(run, "Build completed successfully (3025 jobs).\n") == []
    assert _facade('// Using cuda device\nprintln!("appareil : processeur");', "appareil : processeur\n") == []


def test_a_video_written_by_the_standard_library_is_refused():
    assert _facade('std::fs::write("sac.mp4", format!("frames={}", n)).unwrap();') == ["fake-video"]
    assert _facade('println!("la source écrit sac.mp4");') == []           # named, not written
    assert _facade('std::fs::write("courbe.svg", svg).unwrap();') == []


def test_the_gate_blocks_on_both_rules(tmp_path):
    src, dst = tmp_path / "src.ipynb", tmp_path / "dst.ipynb"
    src.write_text(json.dumps({"cells": []}), encoding="utf-8")
    dst.write_text(json.dumps({"cells": [
        _cell('println!("Using cpu device");', "Using cpu device\n"),
        _cell('std::fs::write("a.mp4", "x").unwrap();')]}), encoding="utf-8")
    gate = D.rust_hygiene_gate(src, dst)
    assert not gate["ok"] and gate["detail"]["cells"] == [0, 1]


# --- paragraph-lost -----------------------------------------------------------------------------
_KEPT = ("Les wrappers transforment un environnement sans changer son code source : durée limitée, "
         "actions normalisées, observations aplaties, récompenses journalisées pendant toute la partie.")
_READING = ("**Lecture chiffree — le round-trip sauvegarde et chargement.** Les trois gestes de la source se "
            "lisent dans cet unique nombre : ecriture des poids, liberation de la memoire, reconstruction "
            "depuis le disque ; le niveau obtenu reste celui d'une execution isolee et non repetee.")


def _lost(twin, port):
    cells = lambda texts: [{"cell_type": "markdown", "source": t} for t in texts]
    return [f["cell"] for f in H.lost_paragraphs(cells(port), cells(twin))]


def test_a_paragraph_missing_from_the_port_is_named():
    kept = [_KEPT + f" Exemple numéro {w}." for w in ("premier", "second", "troisième")]
    assert _lost(kept + [_READING], kept) == [3]


def test_accents_do_not_hide_a_kept_paragraph():
    plain = ("La regle etudiee reduit la variance estimee des echantillons repetes, controle la derive "
             "observee, verifie la coherence generale et documente chaque resultat numerique obtenu.")
    accented = ("La règle étudiée réduit la variance estimée des échantillons répétés, contrôle la dérive "
                "observée, vérifie la cohérence générale et documente chaque résultat numérique obtenu.")
    assert _lost([plain], [accented]) == []


def test_a_paragraph_rewritten_under_its_own_title_is_kept():
    kept = [_KEPT + f" Exemple numéro {w}." for w in ("premier", "second", "troisième")]
    port = ("**Lecture chiffrée — le gradient, puis le round-trip sauvegarde et chargement.** Six lignes "
            "confrontent la dérivée analytique à une différence finie, puis le score provient du fichier relu.")
    assert _lost(kept + [_READING], kept + [port]) == []


def test_a_one_word_title_does_not_vouch_for_its_paragraph():
    kept = [_KEPT + f" Exemple numéro {w}." for w in ("premier", "second", "troisième")]
    hint = ("**Indice** : dérivez une classe spécialisée, évaluez périodiquement le modèle courant, comptez "
            "combien d'évaluations consécutives dépassent le seuil, interrompez ensuite l'apprentissage engagé.")
    assert _lost(kept + [hint], kept + ["**Indice** : lisez la documentation."]) == [3]
