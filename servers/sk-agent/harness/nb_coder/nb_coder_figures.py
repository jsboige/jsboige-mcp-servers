"""Conservative checks on executed Rust notebooks, without a renderer or kernel."""
from __future__ import annotations

import importlib.util
import math
import re
import xml.etree.ElementTree as ET
from collections import defaultdict
from pathlib import Path

MAX_PER_CELL = 20
_NUM = r"[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?"
_NUMERIC = re.compile(r"^[-+]?(?:\d+(?:[.,]\d*)?|[.,]\d+)(?:[eE][-+]?\d+)?$")
# A tick label: a plain number, or one with an exponent (10²), a percent sign or a k/M suffix.
_TICK = re.compile(r"^[-+\u2212]?\d[\d.,\u00a0\u202f ]*(?:[eE][-+]?\d+|\s?%|[\u207b\u2070\u00b9\u00b2\u00b3\u2074-\u2079]+|\s?[kM])?$")
_PYTHON = re.compile(r"(?<![\w.])len\s*\(|\brange\s*\(|\blambda\b|\bdict\s*[\[(]|\bnp\.|\[\s*::\s*-1\s*\]|\.append\s*\(|\b(?:True|False|None)\b|\bdef\s+\w+\s*\(")


def _text(value):
    return ''.join(value) if isinstance(value, list) else str(value or '')


def _number(value, default=0.0):
    m = re.match(r'^\s*(' + _NUM + r')', str(value or ''))
    return float(m.group(1)) if m else default


def _mul(a, b):
    return (a[0]*b[0]+a[2]*b[1], a[1]*b[0]+a[3]*b[1],
            a[0]*b[2]+a[2]*b[3], a[1]*b[2]+a[3]*b[3],
            a[0]*b[4]+a[2]*b[5]+a[4], a[1]*b[4]+a[3]*b[5]+a[5])


def _point(m, x, y):
    return m[0]*x + m[2]*y + m[4], m[1]*x + m[3]*y + m[5]


def _transform(value):
    m = (1., 0., 0., 1., 0., 0.)
    for name, args in re.findall(r'([a-zA-Z]+)\s*\(([^)]*)\)', value or ''):
        v = [float(x) for x in re.findall(_NUM, args)]
        if name == 'translate' and v:
            op = (1, 0, 0, 1, v[0], v[1] if len(v)>1 else 0)
        elif name == 'rotate' and v and abs(v[0] / 90 - round(v[0] / 90)) < 1e-7:
            angle = math.radians(v[0]); c, s = round(math.cos(angle)), round(math.sin(angle))
            op = (c, s, -s, c, 0, 0)
            if len(v) >= 3:
                op = _mul(_mul((1,0,0,1,v[1],v[2]), op), (1,0,0,1,-v[1],-v[2]))
        else:
            return None
        m = _mul(m, op)
    return m


def _style(e, key, inherited=None):
    styles = dict(x.strip().split(':', 1) for x in (e.get('style') or '').split(';') if ':' in x)
    return e.get(key, styles.get(key, inherited))


def _frame(root):
    v = [float(x) for x in re.findall(_NUM, root.get('viewBox', ''))]
    if len(v) == 4 and v[2] > 0 and v[3] > 0:
        return (v[0], v[1], v[0]+v[2], v[1]+v[3])
    w, h = _number(root.get('width')), _number(root.get('height'))
    return (0, 0, w, h) if w > 0 and h > 0 else None


def _inside(p, r):
    return r[0] <= p[0] <= r[2] and r[1] <= p[1] <= r[3]


def _open_curve(points):
    """Three points or more, not a closed outline (a table cell drawn as a polyline)."""
    v = re.findall(_NUM, points)
    return len(v) >= 6 and v[:2] != v[len(v) // 2 * 2 - 2:len(v) // 2 * 2]


# 27/12, CoursIA lot 29 (#35034): a grid background merged into one `<path>` per class closed
# each run after one H and one V (`M x0 haut H x1 V bas Z`). Z joins (x1, bas) to (x0, haut):
# a triangle, half of the run painted. The 8 backgrounds of MLC-07 painted 89 300 of the
# 178 600 px2 of each panel, hatched with white. The repo's coordinator read it on the rendered
# figure; `notebook-size` and a structure measure that took each run's bounding box for its
# area had both passed it. The same review found the three-panel figures drawing 470-wide
# panels at a 450 step in a 1 350 image: the third ended at 1 420, cut by 70 px.
_PATH_TOKEN = re.compile(r'[MmHhVvLlZzCcSsQqTtAa]|' + _NUM)
# Below this many closed runs, three-point subpaths are not read as a background (measured on
# MLC-07: 239 to 4 626 runs per background).
RUN_PATH_MIN = 8
# Two-decimal coordinates and half a stroke: beyond this a shape is really cut.
FRAME_TOL_PX = 2.5


def _path_runs(d):
    """(closed axis-aligned runs, of those closed on the diagonal) in a `d` of straight
    segments. A run is `M x0 y H x1 V y1 H x0 Z`; closed after one H and one V it is a triangle."""
    toks = _PATH_TOKEN.findall(d or '')
    runs = triangles = 0
    pts, x, y, sx, sy, axis, closed = [], 0., 0., 0., 0., True, False

    def count():
        nonlocal runs, triangles
        # At Z the start point is appended again: the vertices are the points but the last.
        verts = pts[:-1] if closed and len(pts) >= 2 and pts[0] == pts[-1] else pts
        if closed and len(verts) >= 3 and axis and max(p[0] for p in pts) > min(p[0] for p in pts) + 1e-6 \
                and max(p[1] for p in pts) > min(p[1] for p in pts) + 1e-6:
            runs += 1
            diag = sum(1 for a, b in zip(pts, pts[1:]) if a[0] != b[0] and a[1] != b[1])
            triangles += len(verts) == 3 and diag == 1

    i = 0
    while i < len(toks):
        t = toks[i]
        i += 1
        if t in 'Mm':
            count()
            x, y = (x + float(toks[i]), y + float(toks[i + 1])) if t == 'm' else (float(toks[i]), float(toks[i + 1]))
            sx, sy, pts, axis, closed = x, y, [(x, y)], True, False
            i += 2
        elif t in 'HhVvLl' and i < len(toks):
            if t in 'Ll':
                a, b = float(toks[i]), float(toks[i + 1])
                x, y = (x + a, y + b) if t == 'l' else (a, b)
                i += 2
            elif t in 'Hh':
                a = float(toks[i])
                x = x + a if t == 'h' else a
                i += 1
            else:
                b = float(toks[i])
                y = y + b if t == 'v' else b
                i += 1
            pts.append((x, y))
        elif t in 'Zz':
            if pts:
                pts.append((sx, sy))
                closed = True
            count()
            pts, closed, x, y = [], False, sx, sy
        else:
            axis = False
            while i < len(toks) and toks[i] not in 'MmHhVvLlZzCcSsQqTtAa':
                i += 1
    return runs, triangles


def _path_box(d, m):
    """Box of a `d` of straight segments only (curves: None, not proof of anything)."""
    toks = _PATH_TOKEN.findall(d or '')
    if any(t in 'CcSsQqTtAa' for t in toks) or not toks:
        return None
    x = y = 0.
    xs, ys = [], []
    i = 0
    while i < len(toks):
        t = toks[i]
        i += 1
        if t in 'MmLl':
            x, y = (x + float(toks[i]), y + float(toks[i + 1])) if t in 'ml' else (float(toks[i]), float(toks[i + 1]))
            xs.append(x); ys.append(y)
            i += 2
        elif t in 'Hh':
            x = x + float(toks[i]) if t == 'h' else float(toks[i])
            xs.append(x); ys.append(y)
            i += 1
        elif t in 'Vv':
            y = y + float(toks[i]) if t == 'v' else float(toks[i])
            xs.append(x); ys.append(y)
            i += 1
    if not xs:
        return None
    corners = [_point(m, a, b) for a in (min(xs), max(xs)) for b in (min(ys), max(ys))]
    return (min(p[0] for p in corners), min(p[1] for p in corners),
            max(p[0] for p in corners), max(p[1] for p in corners))


def _shape_box(tag, e, m):
    """Box of a shape, in image coordinates; None for a shape this does not read."""
    if tag == 'rect':
        a, b = _point(m, _number(e.get('x')), _number(e.get('y'))), _point(m, _number(e.get('x')) + _number(e.get('width')), _number(e.get('y')) + _number(e.get('height')))
    elif tag in ('circle', 'ellipse'):
        r0, r1 = (_number(e.get('r')),) * 2 if tag == 'circle' else (_number(e.get('rx')), _number(e.get('ry')))
        cx, cy = _number(e.get('cx')), _number(e.get('cy'))
        a, b = _point(m, cx - r0, cy - r1), _point(m, cx + r0, cy + r1)
    elif tag == 'line':
        p = [_point(m, _number(e.get(k)), _number(e.get(v))) for k, v in (('x1', 'y1'), ('x2', 'y2'))]
        a, b = (min(q[0] for q in p), min(q[1] for q in p)), (max(q[0] for q in p), max(q[1] for q in p))
    elif tag in ('polyline', 'polygon'):
        v = [float(n) for n in re.findall(_NUM, e.get('points', ''))]
        p = [_point(m, v[k], v[k + 1]) for k in range(0, len(v) - 1, 2)]
        if not p:
            return None
        a, b = (min(q[0] for q in p), min(q[1] for q in p)), (max(q[0] for q in p), max(q[1] for q in p))
    elif tag == 'path':
        return _path_box(e.get('d', ''), m)
    else:
        return None
    if m[1] or m[2]:
        return None
    return (a[0], a[1], b[0], b[1])


def _finding(cell, kind, message, blocking=True):
    return {'cell': cell, 'rule': kind, 'text': f'cellule {cell} : {message}', 'blocking': blocking}


def svg_findings(svg, cell):
    try:
        root = ET.fromstring(svg)
    except ET.ParseError as e:
        # A browser that reads the notebook's SVG strictly draws nothing (22/12, CoursIA#33740:
        # a style attribute whose font name closed the quote).
        return [_finding(cell, 'svg-invalide', f"la figure n'est pas du XML valide ({e}) ; ferme les balises, échappe `&` et `<`, et n'écris pas de guillemets doubles à l'intérieur d'un attribut")]
    view = _frame(root)
    if not view:
        return []
    texts, shapes, beyond, hatched, negative = [], [], [], [], []
    # Drawn at another place or cut on purpose: nothing there is read against the image edge.
    NOT_DRAWN = ('defs', 'symbol', 'marker', 'mask', 'clipPath', 'pattern')

    def walk(e, matrix, font, anchor, drawn=True):
        transform = _transform(e.get('transform'))
        if transform is None:
            return
        matrix = _mul(matrix, transform)
        font = _number(_style(e, 'font-size'), font)
        anchor = _style(e, 'text-anchor', anchor)
        tag = e.tag.split('}')[-1]
        drawn = drawn and tag not in NOT_DRAWN and not e.get('clip-path') and not (tag == 'svg' and e is not root)
        if tag == 'text':
            s = ''.join(e.itertext()).strip()
            x, y = _number(e.get('x')), _number(e.get('y'))
            width = .56 * font * len(s)
            off = {'middle': width/2, 'end': width}.get(anchor, 0)
            corners = [_point(matrix, x+dx, y+dy) for dx in (-off, width-off) for dy in (-.8*font, .2*font)]
            if s and font > 0:
                texts.append({'s': s, 'box': (min(p[0] for p in corners), min(p[1] for p in corners), max(p[0] for p in corners), max(p[1] for p in corners)), 'pos': _point(matrix, x, y), 'anchor': anchor, 'upright': matrix[1] == 0})
        elif tag in ('rect', 'line', 'circle', 'polyline', 'path'):
            shapes.append((tag, e, matrix))
            if tag == 'rect' and drawn and min(_number(e.get('width')), _number(e.get('height'))) < 0:
                negative.append((e.get('width'), e.get('height')))
        if drawn and tag in ('rect', 'line', 'circle', 'ellipse', 'polyline', 'polygon', 'path'):
            box = _shape_box(tag, e, matrix)
            if box:
                # (how far past the image, which side, the coordinate that passes, where the image stops)
                sides = ((box[2] - view[2], 'droit', box[2], view[2]), (view[0] - box[0], 'gauche', box[0], view[0]),
                         (box[3] - view[3], 'bas', box[3], view[3]), (view[1] - box[1], 'haut', box[1], view[1]))
                far = max(sides, key=lambda s: s[0])
                if far[0] > FRAME_TOL_PX:
                    beyond.append(far)
            if tag == 'path':
                runs, triangles = _path_runs(e.get('d', ''))
                if runs >= RUN_PATH_MIN and triangles * 2 >= runs:
                    hatched.append((runs, triangles))
        for child in e:
            walk(child, matrix, font, anchor, drawn)
    walk(root, (1., 0., 0., 1., 0., 0.), 12., 'start')
    out = []
    for t in texts:
        b = t['box']
        if b[0] < view[0]-3 or b[1] < view[1]-3 or b[2] > view[2]+3 or b[3] > view[3]+3:
            out.append(_finding(cell, 'texte-hors-cadre', f"le texte « {t['s'][:65]} » déborde de l'image ; replace-le dans le cadre"))
    for i, t in enumerate(texts):
        b = t['box']
        for u in texts[:i]:
            d = u['box']; ox = min(b[2], d[2])-max(b[0], d[0]); oy = min(b[3], d[3])-max(b[1], d[1])
            if ox > 3 and oy > 3:
                small = min((b[2]-b[0])*(b[3]-b[1]), (d[2]-d[0])*(d[3]-d[1]))
                ratio = ox*oy/small if small else 0
                out.append(_finding(cell, 'textes-superposes', f"les textes « {u['s'][:40]} » et « {t['s'][:40]} » se chevauchent ; espace-les", ratio >= .4))
    # A figure whose vertical axis is named (rotated label) but that shows no number cannot be
    # read: a curve, a scatter (20 circles or more) or a grid background (a path of runs).
    # Tables with a rotated row title carry none of those and stay out of the rule. Measured
    # 27/12 on 732 C# and 426 Rust notebooks: the rule reads on 6 C# notebooks (10 cells) and
    # none of the Rust ones; the scatter and grid backgrounds add none of the corpus (the
    # scatter of CoursIA#34984 did).
    named = any(not t['upright'] and not _TICK.fullmatch(t['s']) for t in texts)
    curve = any(tag == 'polyline' and _open_curve(e.get('points', '')) for tag, e, _ in shapes)
    scatter = sum(1 for tag, e, m in shapes if tag == 'circle') >= 20
    grid = any(tag == 'path' and _path_runs(e.get('d', ''))[0] >= RUN_PATH_MIN for tag, e, m in shapes)
    if (named and (curve or scatter or grid)
            and sum(bool(_TICK.fullmatch(t['s'])) for t in texts) < 2):
        out.append(_finding(cell, 'axes-sans-graduations', "la figure nomme un axe vertical mais aucun axe n'est gradué ; ajoute des graduations chiffrées sur les deux axes"))
    # A panel frame is empty and stroked. White-filled stroked rects (legend boxes, table cells)
    # were tried as frames on 27/12 and refused: `figure-sans-donnees`, blocking on Rust, went from
    # 1 to 12 C# notebooks and from 3 to 10 Rust ones, for one C# notebook less of
    # `graduations-identiques` (not charged on C#, a reserve on Rust).
    frames = []
    for tag, e, m in shapes:
        if tag == 'rect' and _style(e, 'fill', 'black') == 'none' and _style(e, 'stroke', 'none') != 'none':
            x, y = _number(e.get('x')), _number(e.get('y')); w, h = _number(e.get('width')), _number(e.get('height'))
            a, b = _point(m, x, y), _point(m, x+w, y+h)
            if w >= 80 and h >= 50 and m[:4] == (1,0,0,1):
                frames.append((a[0], a[1], b[0], b[1]))

    def panel(t):
        """Index of the frame nearest to a label; -1 without a frame."""
        x, y = t['pos']
        gap = lambda f: max(f[0]-x, 0, x-f[2]) + max(f[1]-y, 0, y-f[3])
        return min(range(len(frames)), key=lambda n: gap(frames[n]), default=-1)

    # Require at least three equally spaced numbers to avoid mistaking data labels for ticks.
    for axis in (0, 1):
        groups = defaultdict(list)
        for t in texts:
            if _NUMERIC.fullmatch(t['s']):
                groups[(t['anchor'], round(t['pos'][1-axis], 1))].append(t)
        for group in groups.values():
            group.sort(key=lambda t: t['pos'][axis])
            positions = [t['pos'][axis] for t in group]
            gaps = [b-a for a,b in zip(positions, positions[1:])]
            if len(group) < 3 or min(gaps, default=0) < 5:
                continue
            avg = sum(gaps)/len(gaps)
            if any(abs(g-avg) > max(2, avg*.12) for g in gaps):
                continue
            labels = [t['s'] for t in group]
            if len(set(labels)) == 1 and len(set(panel(t) for t in group)) == len(group):
                continue    # the same tick of several panels, not the ticks of one axis
            if len(set(labels)) < len(labels) or any(re.fullmatch(r'-0(?:[.,]0+)?', s) for s in labels):
                out.append(_finding(cell, 'graduations-identiques', f"graduations numériques répétées ou « -0 » : {', '.join(labels[:8])} ; augmente la précision", False))
    # A data polyline outside an explicit plot frame is unambiguous. Ignore short legend samples.
    for tag, e, m in shapes:
        if tag != 'polyline':
            continue
        raw = e.get('points', '')
        nums = re.findall(_NUM, raw)
        invalid = bool(re.search(r'(?i)nan|(?<![a-z])(?:[-+]?inf(?:inity)?)(?![a-z])', raw))
        pts = [_point(m, float(nums[i]), float(nums[i+1])) for i in range(0, len(nums)-1, 2)]
        outside = bool(frames and pts) and all(
            all(p[0] < f[0] for p in pts) or all(p[0] > f[2] for p in pts)
            or all(p[1] < f[1] for p in pts) or all(p[1] > f[3] for p in pts)
            for f in frames)
        if invalid or not pts or outside:
            out.append(_finding(cell, 'figure-sans-donnees', 'une courbe contient des coordonnées non finies ou aucun point dans le cadre ; corrige le tracé'))
    # Legend line or swatch followed by text at the same baseline.
    entries = []
    for tag, e, m in shapes:
        if tag == 'line':
            x1,y1 = _number(e.get('x1')), _number(e.get('y1')); x2,y2 = _number(e.get('x2')), _number(e.get('y2'))
            color = _style(e, 'stroke', 'none'); width = abs(x2-x1)
            if not (8 <= width <= 60 and abs(y2-y1) < 2): continue
            x,y = _point(m, max(x1,x2), y1)
        elif tag == 'rect':
            width, height = _number(e.get('width')), _number(e.get('height'))
            if not (5 <= width <= 40 and 4 <= height <= 25): continue
            color = _style(e, 'fill', 'none'); x,y = _point(m, _number(e.get('x'))+width, _number(e.get('y'))+height/2)
        else: continue
        if color in ('none', 'black', 'white', '#000', '#000000', '#fff', '#ffffff', ''): continue
        if any(0 <= t['box'][0]-x <= 20 and abs((t['box'][1]+t['box'][3])/2-y) <= 10 and not _NUMERIC.fullmatch(t['s']) for t in texts):
            entries.append((color.lower(), e))
    colors = {c for c,_ in entries}
    if len(colors) >= 2 and frames:
        marks = set()
        for tag,e,m in shapes:
            if any(e is item for _, item in entries): continue
            color = (_style(e, 'stroke', '') if tag in ('polyline','path') else _style(e, 'fill', '')).lower()
            if color not in colors: continue
            if tag == 'circle': pts = [_point(m, _number(e.get('cx')), _number(e.get('cy')))]
            elif tag == 'rect': pts = [_point(m, _number(e.get('x'))+_number(e.get('width'))/2, _number(e.get('y'))+_number(e.get('height'))/2)]
            elif tag == 'polyline':
                nums = re.findall(_NUM, e.get('points','')); pts = [_point(m, float(nums[i]), float(nums[i+1])) for i in range(0,len(nums)-1,2)]
            elif tag == 'path':
                # Only simple absolute coordinates; unsupported curves are not proof of absence.
                d = e.get('d',''); nums = re.findall(_NUM,d)
                if re.search(r'[a-zHhVvCcSsQqTtAa]', d):
                    marks.add(color); continue
                pts = [_point(m,float(nums[i]),float(nums[i+1])) for i in range(0,len(nums)-1,2)]
            else: continue
            if any(_inside(p, f) for p in pts for f in frames): marks.add(color)
        if not marks:
            out.append(_finding(cell, 'figure-sans-donnees', f"la légende annonce {len(colors)} séries mais aucun tracé de ces couleurs n'est visible dans le cadre ; vérifie les coordonnées"))
    # Bars with distinct fills and distinct explicit adjacent panel frames.
    bars = defaultdict(list)
    for tag,e,m in shapes:
        if tag != 'rect' or e in [item for _,item in entries] or m[:4] != (1,0,0,1): continue
        color = _style(e,'fill','none').lower(); w,h = _number(e.get('width')), _number(e.get('height'))
        if color in ('none','white','#fff','#ffffff','black','#000','#000000') or not (1 <= w <= 80 and h >= 4): continue
        x,y = _point(m,_number(e.get('x')),_number(e.get('y'))); bars[color].append((x,y,x+w,y+h))
    if len(frames) >= 2:
        fs = sorted(frames)
        for left,right in zip(fs, fs[1:]):
            if left[2] > right[0] or abs(left[1]-right[1]) > 30: continue
            for color, group in bars.items():
                if len(group) < 5: continue
                # Panels that share a palette (heatmaps) have the same colours on both sides and
                # nothing between them: a series that runs over also draws in the gap.
                if not any(b[2] > left[2]+1 and b[0] < right[0]-1 for b in group): continue
                starts = sum(left[0] <= b[0] < left[2] for b in group)
                intrude = sum(b[2] > right[0]+10 and b[0] < right[2] for b in group)
                other = any(c != color and len(g) >= 5 and sum(right[0] <= b[0] < right[2] for b in g) >= 5 for c,g in bars.items())
                if starts >= 5 and intrude >= 2 and other:
                    out.append(_finding(cell,'panneaux-superposes', 'des barres du premier panneau entrent dans le second ; recalcule les bornes des panneaux'))
    if hatched:
        runs, triangles = sum(r for r, _ in hatched), sum(t for _, t in hatched)
        out.append(_finding(cell, 'fond-peint-a-moitie', f"{len(hatched)} fond(s) de grille : {triangles} des {runs} rectangles se referment en diagonale (`M x y H x' V y' Z` : Z rejoint le point de départ, c'est un triangle, la moitié du rectangle est peinte) ; ferme chacun par ses quatre côtés : `M x y H x' V y' H x Z`"))
    if negative:
        # 29/12, CoursIA#35258 (ICT-04b): a bar chart without a single bar, three rounds long.
        w, h = negative[0]
        out.append(_finding(cell, 'rectangle-negatif', f"{len(negative)} rectangle(s) de taille négative (largeur {w}, hauteur {h}), que le navigateur ne dessine pas ; l'axe vertical d'un SVG descend : pose `y` au sommet de la barre et prends pour hauteur la distance positive jusqu'à la ligne de base"))
    if beyond:
        far = max(beyond, key=lambda s: s[0])
        out.append(_finding(cell, 'forme-hors-cadre', f"{len(beyond)} élément(s) dépassent l'image : le bord {far[1]} de l'un atteint {far[2]:.0f} là où elle s'arrête à {far[3]:.0f}, le navigateur le coupe ; accorde la largeur des panneaux, leur pas et celle de l'image (marge + n × largeur + (n − 1) × écart + marge = largeur de l'image)"))
    return out[:MAX_PER_CELL]


def figure_findings(nb):
    out = []
    for i, cell in enumerate(nb.get('cells', [])):
        if cell.get('cell_type') != 'code': continue
        found = []
        for output in cell.get('outputs', []):
            svg = _text((output.get('data') or {}).get('image/svg+xml'))
            if svg: found.extend(svg_findings(svg, i))
        out.extend(found[:MAX_PER_CELL])
    return out


def _hygiene():
    spec = importlib.util.spec_from_file_location('figure_hygiene', Path(__file__).with_name('nb_coder_rust_hygiene.py'))
    mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
    return mod


# « Indice : … » is a hint, « indice du maximum » is an index.
_HINT = re.compile(r'(?i)\b(?:indices?|hint|astuce|conseil)\b[*_\s]*:')
_CONSTANT = re.compile(r'&?[A-Z][A-Z0-9_]*(?:\s*\[\s*\d+\s*\]|\s*\.\s*\d+)*')
_LITERAL = re.compile(r'"(?:[^"\\\\]|\\\\.)*"|-?\d[\d_]*(?:\.\d+)?(?:_?[fiu](?:8|16|32|64|128|size))?|[\s,()\[\]&]')
LITERAL_SIZE_MIN = 100


def _is_literal(expr):
    """True for a number, a string, or a tuple/array of those: no name, no call, no operator."""
    return bool(re.search(r'[\d"]', expr)) and not _LITERAL.sub('', expr).strip()


def _arguments(body):
    """Spans of the top-level arguments of a macro call, trailing comma ignored."""
    depth, start, spans = 0, 0, []
    for i, c in enumerate(body):
        if c in '([{':
            depth += 1
        elif c in ')]}':
            depth -= 1
        elif c == ',' and depth == 0:
            spans.append((start, i))
            start = i + 1
    spans.append((start, len(body)))
    return [(a, b) for a, b in spans if body[a:b].strip()]


def _compared(equality, body, full):
    """The two sides an assertion compares, or None. `body` is the code with its literals
    blanked, `full` the same text with them: the cut is made on the first, the sides are read
    in the second (`f(&['a', 'b'])` and `f(&['b', 'a'])` are not the same expression)."""
    spans = _arguments(body)
    if equality:
        if len(spans) < 2:
            return None
        cuts = spans[:2]
    else:
        # A string literal alone is blank in `body`: an assertion always starts with code.
        if not spans:
            return None
        a, b = spans[0]
        signs = [m for m in re.finditer(r'(?<![=!<>])==(?!=)', body[a:b])]
        if len(signs) != 1 or re.search(r'&&|\|\||\|', body[a:b]):
            return None
        cuts = [(a, a + signs[0].start()), (a + signs[0].end(), b)]
    left, right = (full[a:b].strip() for a, b in cuts)
    return (left, right) if left and right else None


_NAME = r'[A-Za-z_]\w*'
_LET = re.compile(rf'\blet\s+({_NAME})\s*(?::[^=;]*)?=(?!=)')
# What may be recomputed without a second look: numbers, their methods, sizes. Any other call
# runs the function of the lesson again: often as vain, sometimes the point (a signature that
# must come out the same twice), so it is said and does not block.
_ARITHMETIC = {'abs', 'sqrt', 'cbrt', 'ln', 'ln_1p', 'log', 'log2', 'log10', 'exp', 'exp2', 'exp_m1',
               'powi', 'powf', 'pow', 'sin', 'cos', 'tan', 'floor', 'ceil', 'round', 'trunc', 'min',
               'max', 'len', 'sum', 'product', 'iter', 'copied', 'cloned', 'clone', 'recip', 'hypot',
               'mul_add', 'sum_f64', 'to_owned', 'from', 'signum'}


def _bindings(code, full, upto):
    """`{name: expression}` of the plain `let` still in sight at `upto`, each name bound once in
    the cell and never as `mut`, a loop variable or a parameter: the value it had is its
    expression. `let` with a block or a closure is left out."""
    seen = {}
    for m in _LET.finditer(code, 0, upto):
        name, depth, end = m.group(1), 0, None
        for k in range(m.end(), upto):
            c = code[k]
            if c in '([{': depth += 1
            elif c in ')]}': depth -= 1
            elif c == ';' and depth == 0:
                end = k; break
            if depth < 0: break
        if end is None: continue
        expr = full[m.end():end].strip()
        level = 0                                   # the block of the `let` must still be open
        for c in code[end:upto]:
            level += c == '{'; level -= c == '}'
            if level < 0: break
        if level < 0 or re.search(r'[{}|]', code[m.end():end]): continue
        # A name of the expression bound again since then is another value.
        if any(re.search(rf'\b(?:let|for)\s*\(?[^=;{{}}]*\b{used}\b[^=;{{}}]*(?:=|\bin\b)', code[end:upto])
               for used in set(re.findall(_NAME, code[m.end():end]))): continue
        seen[name] = expr
    for name in list(seen):
        bound = len(re.findall(rf'\b(?:let|for|mut|ref)\s+(?:mut\s+)?{name}\b', code))
        inner = re.search(rf'(?:[(,|]|\blet\s*\()\s*(?:mut\s+|&\s*)?{name}\s*(?::(?!:)|\|)', code) \
            or re.search(rf'\b(?:let|for)\s*\(?[^=;{{}}]*[(,]\s*(?:mut\s+)?{name}\s*[,)][^=;{{}}]*(?:=|\bin\b)', code)
        if bound != 1 or inner: del seen[name]
    return seen


def _expanded(expr, names, depth=4):
    """`expr` with every known name replaced by what it was bound to, spaces out."""
    text = expr.strip()
    for _ in range(depth):
        if re.fullmatch(_NAME, text) and text in names:
            text = names[text].strip(); continue
        new = re.sub(rf'(?<![\w.:])({_NAME})\b(?!\s*(?:\(|::|!|:))',
                     lambda m: f'({names[m.group(1)]})' if m.group(1) in names else m.group(0), text)
        if new == text: break
        text = new
    text = re.sub(r'\s+', '', text)
    while True:                                     # one pair of brackets around the whole
        if not (text.startswith('(') and text.endswith(')')): break
        level = 0
        for k, c in enumerate(text):
            level += c == '('; level -= c == ')'
            if level == 0: break
        if k != len(text) - 1: break
        text = text[1:-1]
    # `(a)` around a lone name, number or call adds nothing: `(x)*2` is `x*2`.
    return re.sub(r'(?<![\w)\]!>])\(([\w.]+)\)', r'\1', text)


def _near(body, full):
    """The two sides of `(A - B).abs() < eps`, or None."""
    spans = _arguments(body)
    if not spans: return None
    a, b = spans[0]
    code, text = body[a:b], full[a:b]
    if re.search(r'&&|\|\||\|', code): return None
    start = re.match(r'\s*\(', code)
    if not start: return None
    level, close = 0, None
    for k in range(start.end() - 1, len(code)):
        level += code[k] in '([{'; level -= code[k] in ')]}'
        if level == 0:
            close = k; break
    if close is None or not re.match(r'\s*\.\s*abs\s*\(\s*\)\s*<=?(?!<)', code[close + 1:]): return None
    level, cut = 0, []
    for k in range(start.end(), close):
        c = code[k]
        level += c in '([{'; level -= c in ')]}'
        # a sign after an operator, or inside `1e-9`, is not the subtraction
        if level == 0 and c in '+-' and re.search(r'[\w)\]]\s*$', code[start.end():k]) \
                and not re.search(r'(?<![\w.])\d[\d_.]*[eE]$', code[start.end():k]):
            cut.append((k, c))
    if not cut or cut[-1][1] != '-': return None
    k = cut[-1][0]
    left, right = text[start.end():k].strip(), text[k + 1:close].strip()
    return (left, right) if left and right else None


def _recomputed(code, full, start, sides):
    """None, or whether what an assertion computes twice is arithmetic alone.

    Only a COMPUTATION is reported: a field or a size read before and after a call
    (`let avant = jeu.r; ...; assert_eq!(jeu.r, avant)`) is a real check of a state, and so is
    a name declared or lent `mut`, a clock, a random draw."""
    names = _bindings(code, full, start)
    if not any(n in names for side in sides for n in re.findall(rf'(?<![\w.]){_NAME}', side)): return None
    # The least unfolding under which both sides read the same: a call behind a name that
    # both sides share was made once, it is not made again.
    forms = [[_expanded(x, names, d) for d in range(5)] for x in sides]
    same = [forms[0][a] for a, b in sorted(((a, b) for a in range(5) for b in range(5)), key=sum)
            if forms[0][a] == forms[1][b]]
    if not same: return None
    text = same[0]
    calls = set(re.findall(rf'({_NAME})(?=\()', text))
    signs = re.search(r'[\w)\]][-+*/%]', re.sub(r'(?<![\w.])\d[\d_.]*[eE][-+]', '', text))
    # `let apres = TOTAL; assert_eq!(apres, TOTAL)`: a name given another name, then read back. It
    # tells nothing (29/12, CoursIA#35258, RL-03: the replay buffer of a page that has none).
    bare = re.fullmatch(rf'&?{_NAME}|\d[\d_.]*', text)
    if not bare and not signs and not calls - {'len', 'lock', 'unwrap', 'borrow', 'get', 'clone', 'copied', 'cloned', 'iter'}: return None
    moving = set(re.findall(rf'\bmut\s+({_NAME})', code))
    if set(re.findall(_NAME, text)) & moving or '&mut' in text or re.search(r'(?i)rng|rand|now|elapsed|next', text): return None
    return False if bare else calls <= _ARITHMETIC


def lesson_findings(source, nb):
    hygiene = _hygiene(); out = []
    source_cells = source.get('cells', [])
    in_exercise = False
    printed = set()
    for cell in nb.get('cells', []):
        for output in cell.get('outputs') or []:
            printed.update(re.findall(r'\b(?:True|False)\b', _text(output.get('text')) + _text((output.get('data') or {}).get('text/plain'))))
    for i, cell in enumerate(nb.get('cells', [])):
        typ = cell.get('cell_type'); text = _text(cell.get('source'))
        if typ == 'code':
            code, comments, strings = hygiene.split_rust(text)
            full = ''.join(s if c == ' ' else c for c, s in zip(code, strings))
            for m in re.finditer(r'\bassert(?:_eq)?!\s*\(', code):
                end = hygiene._balanced(code, m.end()) - 1
                inside = code[m.end():end], full[m.end():end]
                pair = _compared('assert_eq' in m.group(), *inside)
                near = None if pair or 'assert_eq' in m.group() else _near(*inside)
                if near and re.sub(r'\s+', '', near[0]) == re.sub(r'\s+', '', near[1]):
                    pair = near                     # `(x - x).abs() < eps` is `x == x`
                sides = pair or near
                sure = _recomputed(code, full, m.start(), sides) if sides else None
                if sure is not None:
                    out.append(_finding(i,'assertion-recalcul', f"l'assertion refait le calcul qu'elle vérifie (« {sides[0][:60]} » et « {sides[1][:60]} » sont la même expression) : elle ne peut pas échouer ; compare à une valeur obtenue par un autre chemin (forme close, cas connu, propriété) ou retire-la", sure))
                if not pair: continue
                a,b = pair
                if re.sub(r'\s+', '', a) == re.sub(r'\s+', '', b):
                    out.append(_finding(i,'assertion-identique', 'une assertion compare une expression à elle-même ; vérifie une propriété indépendante'))
                for left,right in ((a,b),(b,a)):
                    constant = _CONSTANT.fullmatch(left) and _is_literal(right)
                    size = re.fullmatch(r'.+\.len\s*\(\s*\)', left) and re.fullmatch(r'[0-9][0-9_]*', right)
                    n = int(right.replace('_','')) if size else 0
                    if constant or n >= 2:
                        # A constant against its own literal, or a size that only the settings give
                        # (11701 = EPISODES - 300 + 1), panics as soon as the learner changes them.
                        out.append(_finding(i,'assertion-parametre', f"l'assertion fige « {left} » à « {right} » : elle panique dès que l'apprenant change ce paramètre ; écris le calcul qui donne la valeur (par exemple `N - FENETRE + 1`) ou retire-la", bool(constant) or n >= LITERAL_SIZE_MIN))
                        break
            lines = [line for line in comments.splitlines() if _HINT.search(line)]
        elif typ == 'markdown':
            lines = []
            for line in text.splitlines():
                if re.match(r'^\s*#{1,4}\s+', line):
                    in_exercise = bool(re.search(r'(?i)\b(?:exercice|exercise|challenge)\b|à compléter', line))
                if re.search(r'\bPython\b', line, re.I): continue
                if _HINT.search(line): lines.append(line)
                elif in_exercise: lines.extend(re.findall(r'(?<!`)`([^`]+)`(?!`)', line))
        else: continue
        src = _text(source_cells[i].get('source')) if i < len(source_cells) else ''
        for line in lines:
            if re.search(r'\bPython\b', line, re.I) or (re.search(r'\bPython\b', src, re.I) and line.strip() in src): continue
            match = _PYTHON.search(line)
            if match:
                word = match.group(0)
                # `None` is Rust too, `.append` exists on Vec, and a notebook that prints « False »
                # (the line its Python twin prints) may quote it.
                sure = word != 'None' and not word.startswith('.append') and not (word in ('True','False') and word in printed)
                out.append(_finding(i,'indice-python', f"l'énoncé ou indice contient du Python (« {word} » dans « {line.strip()[:120]} ») ; écris-le en Rust", sure))
                break
    return out
