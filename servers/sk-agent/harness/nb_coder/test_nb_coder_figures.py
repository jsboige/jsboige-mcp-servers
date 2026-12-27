"""Small, renderer-free regressions for Rust figure and lesson checks."""
import importlib.util
import json
from pathlib import Path

import pytest

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location('figure_checks', HERE / 'nb_coder_figures.py')
fig = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fig)


def svg(body):
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 200">' + body + '</svg>'


def kinds(body):
    return [f['rule'] for f in fig.svg_findings(svg(body), 0)]


def test_clean_figure():
    assert not kinds('<rect x="40" y="20" width="200" height="120" fill="none" stroke="black"/><text x="100" y="170">Axis</text><polyline points="50,130 120,80 200,50" stroke="red" fill="none"/>')


def test_text_outside_and_rotation():
    assert 'texte-hors-cadre' in kinds('<text x="100" y="210">outside</text>')
    assert not kinds('<text x="20" y="100" transform="rotate(-90 20 100)" text-anchor="middle">Axis</text>')


def test_an_invalid_svg_blocks():
    """22/12, CoursIA#33740: the figure was skipped by every check, and a strict reader drew nothing."""
    broken = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 200"><text style="font-family:"Arial"" x="1" y="9">A</text></svg>'
    found = fig.svg_findings(broken, 7)
    assert [(f['rule'], f['blocking'], f['cell']) for f in found] == [('svg-invalide', True, 7)]
    assert [f['rule'] for f in fig.svg_findings(svg('<text x="9" y="40">a & b</text>'), 0)] == ['svg-invalide']
    assert not kinds('<text x="9" y="40">a &amp; b</text>')


def test_overlap_and_reserve():
    hits = fig.svg_findings(svg('<text x="40" y="40">abcdef</text><text x="40" y="40">ghijkl</text>'), 2)
    assert any(h['rule'] == 'textes-superposes' and h['blocking'] for h in hits)
    hits = fig.svg_findings(svg('<text x="40" y="40">abcdefghij</text><text x="40" y="48.5">klmnopqrst</text>'), 2)
    assert any(h['rule'] == 'textes-superposes' and not h['blocking'] for h in hits)


def test_duplicate_ticks():
    assert 'graduations-identiques' in kinds(''.join(f'<text x="{x}" y="180" text-anchor="middle">{s}</text>' for x,s in [(40,'1'),(80,'1'),(120,'0'),(160,'-0')]))


def test_a_named_vertical_axis_needs_ticks():
    curve = '<polyline points="50,130 120,80 200,50" stroke="red" fill="none"/>'
    label = '<text x="20" y="100" transform="rotate(-90 20 100)" text-anchor="middle">Gain</text>'
    ticks = lambda values: ''.join(f'<text x="{40 + 60 * i}" y="180">{v}</text>' for i, v in enumerate(values))
    assert 'axes-sans-graduations' in kinds(curve + label)                      # CoursIA#33701, cells 15 and 17
    assert 'axes-sans-graduations' in kinds(curve + label + ticks(['p* = 0.571', 'Valeur du jeu = 0.714']))
    for values in (['0', '0.5', '1'], ['10', '10\u00b2', '10\u00b3'], ['0 %', '50 %'], ['-1.5', '2e3']):
        assert 'axes-sans-graduations' not in kinds(curve + label + ticks(values)), values
    assert not kinds(curve)                                                     # a sketch that names no axis
    # a payoff table with a rotated row title is not a plot (GameTheory-02, cell 24)
    assert not kinds('<rect x="60" y="40" width="60" height="50" fill="#eee"/>' + label)


def test_a_scatter_or_a_grid_named_without_ticks_needs_graduations():
    """27/12, CoursIA#34984: a scatter (20 circles or more) and a grid background (a path of
    runs) are figures without a curve; they carry the rule too."""
    label = '<text x="20" y="100" transform="rotate(-90 20 100)" text-anchor="middle">Gain</text>'
    dots = lambda n: ''.join(f'<circle cx="{20 + i % 10 * 20}" cy="{40 + i // 10 * 12}" r="2"/>' for i in range(n))
    ticks = lambda values: ''.join(f'<text x="{40 + 60 * i}" y="180">{v}</text>' for i, v in enumerate(values))
    assert 'axes-sans-graduations' in kinds(dots(20) + label)
    assert 'axes-sans-graduations' not in kinds(dots(20) + label + ticks(['0', '1']))
    assert not kinds(dots(19) + label)                                          # below the floor
    grid = '<path d="' + ''.join(f'M{x} 20H{x+10}V40H{x}Z' for x in range(10, 90, 10)) + '"/>'
    assert 'axes-sans-graduations' in kinds(grid + label)
    assert 'axes-sans-graduations' not in kinds(grid + label + ticks(['0', '1']))
    assert not kinds(grid)                                                      # no named axis


def test_missing_curves():
    frame = '<rect x="40" y="20" width="200" height="120" fill="none" stroke="black"/>'
    legend = '<line x1="50" y1="35" x2="70" y2="35" stroke="red"/><text x="75" y="39">A</text><line x1="50" y1="55" x2="70" y2="55" stroke="blue"/><text x="75" y="59">B</text>'
    assert 'figure-sans-donnees' in kinds(frame + legend)
    assert 'figure-sans-donnees' not in kinds(frame + legend + '<polyline points="80,100 120,70" stroke="red"/>')
    assert 'figure-sans-donnees' in kinds(frame + '<polyline points="NaN,10 100,20" stroke="red"/>')
    assert 'figure-sans-donnees' in kinds(frame + '<polyline points="500,10 600,20" stroke="red"/>')


def test_overlapping_panels():
    frames = '<rect x="0" y="10" width="120" height="100" fill="none" stroke="black"/><rect x="150" y="10" width="120" height="100" fill="none" stroke="black"/>'
    bars = ''.join(f'<rect x="{x}" y="40" width="60" height="50" fill="red"/>' for x in (10,30,50,105,110))
    bars += ''.join(f'<rect x="{x}" y="40" width="5" height="50" fill="blue"/>' for x in (160,170,180,190,200))
    assert 'panneaux-superposes' in kinds(frames + bars)


def test_heatmap_panels_that_share_a_palette_are_not_overlapping():
    panels = ''
    for left in (10, 160, 310):
        panels += f'<rect x="{left}" y="20" width="120" height="100" fill="none" stroke="black"/>'
        panels += ''.join(f'<rect x="{left + 20*k}" y="{20 + 50*r}" width="20" height="50" fill="{("red", "blue")[(k + r) % 2]}"/>'
                          for k in range(6) for r in range(2))
        panels += f'<text x="{left - 4}" y="50" font-size="8" text-anchor="end">0</text>'
    svg = f'<svg viewBox="0 0 450 150">{panels}</svg>'
    assert not [f for f in fig.svg_findings(svg, 0) if f['rule'] in ('panneaux-superposes', 'graduations-identiques')]


def test_a_background_closed_on_its_diagonal_is_half_painted():
    """27/12, CoursIA#35034 (MLC-07): each run of a merged background closed after one H and one V."""
    runs = fig._path_runs
    assert runs('M10 20H30V40Z') == (1, 1)
    assert runs('M10 20h20v20z') == (1, 1)
    assert runs('M10 20L30 40L10 40Z') == (1, 1)
    assert runs('M10 20H30V40H10Z') == (1, 0)
    assert runs('M10 20h20v20h-20z') == (1, 0)
    assert runs('M10 20L30 20L30 40L10 40Z') == (1, 0)
    assert runs('M10 20H30V40H10Z M40 20h20v20h-20z') == (2, 0)
    assert runs('M10 20H10V40Z') == (0, 0)                      # flat: no area
    assert runs('M10 20L30 40') == (0, 0)                       # open
    assert runs('M10 20C20 30 30 40 40 50L10 50Z') == (0, 0)    # a curve: not read
    triangles = ''.join(f'M{x} 20H{x+10}V40Z' for x in range(10, 90, 10))
    rectangles = ''.join(f'M{x} 20H{x+10}V40H{x}Z' for x in range(10, 90, 10))
    assert 'fond-peint-a-moitie' in kinds(f'<path d="{triangles}"/>')
    assert 'fond-peint-a-moitie' not in kinds(f'<path d="{rectangles}"/>')
    # seven runs stay below the floor; a minority of triangles among whole rectangles is not a background
    assert 'fond-peint-a-moitie' not in kinds('<path d="' + ''.join(f'M{x} 20H{x+10}V40Z' for x in range(10, 80, 10)) + '"/>')
    assert 'fond-peint-a-moitie' not in kinds(f'<path d="{rectangles}{"".join(f"M{x} 20H{x+10}V40Z" for x in range(10, 50, 10))}"/>')
    # half of the runs closed on the diagonal is the floor: eight of each (16 runs) fires
    assert 'fond-peint-a-moitie' in kinds(f'<path d="{rectangles}{triangles}"/>')


def test_a_shape_past_the_image_is_cut():
    """27/12, CoursIA#35034: three 470-wide panels at a 450 step in a 1 350 image, the third cut by 70."""
    wide = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1350 470">' + ''.join(
        f'<rect x="{50 + i * 450}" y="40" width="470" height="380" fill="none" stroke="black"/>' for i in range(3)) + '</svg>'
    hits = [f for f in fig.svg_findings(wide, 10) if f['rule'] == 'forme-hors-cadre']
    assert len(hits) == 1 and hits[0]['blocking'] and '1420' in hits[0]['text'] and '1350' in hits[0]['text']
    fit = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1350 470">' + ''.join(
        f'<rect x="{50 + i * 445}" y="40" width="390" height="380" fill="none" stroke="black"/>' for i in range(3)) + '</svg>'
    assert 'forme-hors-cadre' not in [f['rule'] for f in fig.svg_findings(fit, 10)]
    # two decimals and half a stroke are tolerated (FRAME_TOL_PX = 2.5)
    assert 'forme-hors-cadre' not in kinds('<rect x="200" y="20" width="100" height="120" fill="none" stroke="black"/>')
    assert 'forme-hors-cadre' not in kinds('<rect x="200" y="20" width="101.5" height="120" fill="none" stroke="black"/>')
    assert 'forme-hors-cadre' in kinds('<rect x="200" y="20" width="102.6" height="120" fill="none" stroke="black"/>')
    assert 'forme-hors-cadre' in kinds('<circle cx="298" cy="100" r="6"/>')        # 304: four pixels past
    assert 'forme-hors-cadre' not in kinds('<circle cx="296" cy="100" r="6"/>')     # 302: within the tolerance
    assert 'forme-hors-cadre' not in kinds('<circle cx="294" cy="100" r="6"/>')
    assert 'forme-hors-cadre' in kinds('<path d="M10 20H310V60H10Z"/>')                # straight segments: read
    assert 'forme-hors-cadre' not in kinds('<path d="M10 20C20 30 320 40 40 50"/>')     # a curve: not proof
    assert 'forme-hors-cadre' not in kinds('<defs><rect x="200" y="20" width="170" height="120"/></defs>')
    assert 'forme-hors-cadre' not in kinds('<rect x="200" y="20" width="170" height="120" clip-path="url(#c)"/>')


def test_lessons():
    nb = {'cells': [
        {'cell_type':'code', 'source':'assert_eq!(x + 1, x+1); assert!(y == y); assert_eq!(v.len(), 3); assert_eq!(LIMIT, 4); // hint: use range(n)'},
        {'cell_type':'markdown', 'source':'## Exercice\nUse `np.array(x)`.'},
        {'cell_type':'markdown', 'source':'En Python, `len(x)` existe.'},
        {'cell_type':'code', 'source':'assert_eq!(v.len(), N); assert_eq!(N, 1 + 1);'},
        {'cell_type':'markdown', 'source':'## Exercice\nIndice : utiliser `v.len()`.'}]}
    found = fig.lesson_findings({}, nb)
    assert sum(x['rule']=='assertion-identique' for x in found) == 2
    assert sum(x['rule']=='assertion-parametre' for x in found) == 2
    assert sum(x['rule']=='indice-python' for x in found) == 2
    assert not any(x['cell'] in (2,3) for x in found)


def lessons(*sources, outputs=()):
    cells = [{'cell_type': kind, 'source': text} for kind, text in sources]
    if outputs:
        cells.append({'cell_type': 'code', 'source': '', 'outputs': [{'output_type': 'stream', 'text': list(outputs)}]})
    return [(f['rule'], f['blocking']) for f in fig.lesson_findings({}, {'cells': cells})]


def test_a_constant_fixed_to_its_own_literal_blocks():
    """22/12: `assert_eq!(GOAL, (4, 4));` and its like are the lines a learner breaks first."""
    assert lessons(('code', 'assert_eq!(GOAL, (4, 4));')) == [('assertion-parametre', True)]
    assert lessons(('code', 'assert_eq!(0.2, ALPHA);')) == [('assertion-parametre', True)]
    assert lessons(('code', 'assert_eq!(WALLS[0], (1, 2), "un mur");')) == [('assertion-parametre', True)]
    # A constant checked by a calculation, or a result checked against a constant, stays green.
    assert not lessons(('code', 'assert_eq!(N, a.len() * 2); assert_eq!(somme, TOTAL); assert_eq!(f(GOAL), 4);'))


def test_a_size_given_by_the_settings_blocks_and_a_small_one_is_a_reserve():
    assert lessons(('code', 'assert_eq!(moyenne.len(), 11_701);')) == [('assertion-parametre', True)]
    assert lessons(('code', 'assert_eq!(lettres.len(), 5);')) == [('assertion-parametre', False)]
    assert not lessons(('code', 'assert_eq!(xs.len(), 1); assert_eq!(moyenne.len(), EPISODES - 300 + 1);'))


@pytest.mark.parametrize('code, blocking', [
    # 22/12, CoursIA PR 33683 cell 7: the value and its check are the same line written twice.
    ('for n in ns { let t = 0.5 * (*n as f64).log2(); assert!((t - 0.5 * (*n as f64).log2()).abs() < 0.005); }', True),
    ('let pente = (b - a) / 3.0; let verif = (b - a) / 3.0; assert!((pente - verif).abs() < 1e-12);', True),
    # PR 33701 cell 15: `g0` was computed once, only the `min` is written twice.
    ('let g0 = jeu.gain(p); let m = g0.min(g1); assert!((m - g0.min(g1)).abs() < 1e-12);', True),
    ('let r = long / borne; assert_eq!(r, (long / borne), "ratio");', True),
    # The function of the lesson called again: said, not blocked.
    ('let h = entropie(mot, &liste); assert_eq!(h, entropie(mot, &liste));', False),
])
def test_an_assertion_that_redoes_its_calculation_is_found(code, blocking):
    assert lessons(('code', code)) == [('assertion-recalcul', blocking)]


@pytest.mark.parametrize('code', [
    'let h = -p * p.log2(); assert!((h - 0.5).abs() < 1e-9);',                       # a known case
    'let s = a + b; let t: f64 = xs.iter().sum(); assert!((s - t).abs() < 1e-9);',   # a second path
    'let avant = jeu.r; jeu.joue(); assert_eq!(jeu.r, avant);',                      # a state, read twice
    'let avant = cache.lock().unwrap().len(); f(); let apres = cache.lock().unwrap().len(); assert_eq!(apres, avant);',
    'let mut x = 1.0; let a = x * 2.0; x += 1.0; assert_eq!(a, x * 2.0);',           # x moved
    'let a = rng.gen() * 2.0; assert_eq!(a, rng.gen() * 2.0);',                      # two draws
    'let a = x * 2.0; { let x = 3.0; assert_eq!(a, x * 2.0); }',                     # another x
    'fn f(a: f64) -> bool { true } let a = x * 2.0; assert_eq!(a, x * 2.0);',        # `a` is bound twice
    'let (a, b) = (x * 2.0, y); assert_eq!(a, x * 2.0 + b);',
    'assert!((a - b).abs() < 1e-9); assert!((-a + 1e-9).abs() < 1.0);',
])
def test_an_assertion_that_can_fail_stays_green(code):
    assert not lessons(('code', code))


def test_a_difference_of_a_value_with_itself_is_an_identity():
    assert lessons(('code', 'assert!((cote - cote).abs() < 1e-12);')) == [('assertion-identique', True)]


def test_literals_count_when_two_sides_are_compared():
    """The blanked text made `['a', 'b']` and `['b', 'a']` the same expression (leaf 33569)."""
    assert not lessons(('code', "assert_eq!(norme(&['a', 'b']), norme(&['b', 'a']));"))
    assert not lessons(('code', 'assert!(f("x") == f("y"));'))
    assert lessons(('code', 'assert_eq!(f("x, y"), f( "x, y" ), "message, avec virgule");')) == [('assertion-identique', True)]
    assert lessons(('code', 'assert!(a.b(1, 2) == a.b(1, 2), "x");')) == [('assertion-identique', True)]
    # `==` inside a closure or a conjunction does not compare the two halves of the line.
    assert not lessons(('code', 'assert!(v.iter().all(|x| x == x0) && x0 == x0);'))


def test_a_hint_is_a_hint_not_an_index():
    assert lessons(('code', "// Indice : np.argmax(q)")) == [('indice-python', True)]
    assert not lessons(('code', "// np.argmax : indice du premier maximum"))
    assert not lessons(('code', "// `None` est la variante vide\n// Indice : renvoyer Some(x)"))


def test_a_printed_false_may_be_quoted():
    enonce = ('markdown', '## Exercice\nLe dernier essai affiche `False`.')
    assert lessons(enonce) == [('indice-python', True)]
    assert lessons(enonce, outputs=['Couverture exacte : False\n']) == [('indice-python', False)]


def test_run_gates_includes_new_checks(tmp_path, monkeypatch):
    pytest.importorskip('mcp')
    spec = importlib.util.spec_from_file_location('driver_figure_test', HERE / 'nb_coder_driver.py')
    driver = importlib.util.module_from_spec(spec); spec.loader.exec_module(driver)
    monkeypatch.setattr(driver, 'rust_conformance_gate', lambda *args, **kwargs: {'gate':'rust-conformance', 'ok':True})
    src = tmp_path / 'src.ipynb'; built = tmp_path / 'built.ipynb'
    src.write_text(json.dumps({'cells':[], 'nbformat':4,'nbformat_minor':5}),encoding='utf8')
    built.write_text(json.dumps({'cells':[{'cell_type':'code','source':'assert_eq!(x,x);','outputs':[]}], 'nbformat':4,'nbformat_minor':5}),encoding='utf8')
    gates = driver.run_gates(src,built,create_mode=True,rel='example-Rust.ipynb')
    by_name = {g['gate']:g for g in gates}
    assert by_name['rust-figures']['ok']
    assert not by_name['rust-lessons']['ok']


def test_the_csharp_gate_charges_the_geometry_and_graduation_rules(tmp_path, monkeypatch):
    """27/12, CoursIA#35034: `figure-geometry` (C#) reads the SVG the kernel wrote, and only its
    rules: two geometry rules, and since CoursIA#34984 a named vertical axis without numbers."""
    pytest.importorskip('mcp')
    spec = importlib.util.spec_from_file_location('driver_figure_geometry_test', HERE / 'nb_coder_driver.py')
    driver = importlib.util.module_from_spec(spec); spec.loader.exec_module(driver)
    monkeypatch.setattr(driver, 'rust_conformance_gate', lambda *args, **kwargs: None)
    src = tmp_path / 'src.ipynb'; built = tmp_path / 'built.ipynb'
    src.write_text(json.dumps({'cells': [], 'nbformat': 4, 'nbformat_minor': 5}), encoding='utf8')

    def gate_for(body):
        built.write_text(json.dumps({'cells': [{'cell_type': 'code', 'source': '', 'outputs': [
            {'output_type': 'display_data', 'data': {'image/svg+xml': svg(body)}, 'metadata': {}}]}],
            'nbformat': 4, 'nbformat_minor': 5}), encoding='utf8')
        return {g['gate']: g for g in driver.run_gates(src, built, create_mode=True, rel='example-CSharp.ipynb')}['figure-geometry']

    triangles = '<path d="' + ''.join(f'M{x} 20H{x+10}V40Z' for x in range(10, 90, 10)) + '"/>'
    hit = gate_for(triangles)
    assert not hit['ok'] and hit['detail']['measured'] and hit['detail']['cells'] == [0]
    assert hit['detail']['findings'][0]['rule'] == 'fond-peint-a-moitie'
    ok = gate_for('<path d="' + ''.join(f'M{x} 20H{x+10}V40H{x}Z' for x in range(10, 90, 10)) + '"/>')
    assert ok['ok'] and ok['detail']['measured']
    assert not gate_for('<rect x="280" y="20" width="40" height="120" fill="none" stroke="black"/>')['ok']
    # a rule outside the C# pair is not charged (graduations-identiques, non-blocking on Rust)
    dup = ''.join(f'<text x="{x}" y="180" text-anchor="middle">{s}</text>' for x, s in [(40, '1'), (80, '1'), (120, '0'), (160, '-0')])
    assert gate_for(dup)['ok']
    # a scatter with a named vertical axis and no number is charged on C# too (CoursIA#34984)
    scatter = ''.join(f'<circle cx="{20 + i % 10 * 20}" cy="{40 + i // 10 * 12}" r="2"/>' for i in range(20))
    label = '<text x="20" y="100" transform="rotate(-90 20 100)" text-anchor="middle">Gain</text>'
    nov = gate_for(scatter + label)
    assert not nov['ok'] and any(f['rule'] == 'axes-sans-graduations' for f in nov['detail']['findings'])
    assert gate_for(scatter + label + '<text x="40" y="180">0</text><text x="100" y="180">1</text>')['ok']
    monkeypatch.setattr(driver, '_figures_module', lambda: 1 / 0)
    crash = gate_for(triangles)
    assert crash['ok'] and crash['detail']['measured'] is False and 'ZeroDivisionError' in crash['detail']['error']
