# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# Reference piece for jsboige-mcp-servers #1927 (grain 2, `classify`). Frozen evidence:
# never imported, never executed by the harness. The text below the rule is the
# author's file, byte for byte (fingerprints in README.md next to it).
# Authored 2026-11-25 by myia-ai-01:vllm, received by inter-machine message.
# The vllm copy of sibling tests stays frozen at 7a09e1caec22441d9402ab25a222206c8905bfe1.
# -----------------------------------------------------------------------------
"""Reconstruit le denominateur 'carnet Python sans jumeau C#' (methode po-2028, reconciliation-20261125.md)
et le compare a sa liste. Lecture seule : git ls-tree / git grep sur D:/CoursIA, aucun checkout."""
import subprocess
import sys

REPO = 'D:/CoursIA'
REV_PEER = '5b0c4b98dc'
THEIR = 'd:/vllm/.tmp/reconcile_po2028/u2-python-kernelspec-in-cs-series-no-own-twin.txt'

RED = {"torch", "sklearn", "pandas", "requests", "anthropic", "openai", "tensorflow", "jax",
       "transformers", "urllib", "httpx", "sympy", "nashpy", "networkx", "plotly", "seaborn",
       "statsmodels", "cvxpy", "pulp", "gurobipy", "z3", "ortools", "pysmt", "mpmath", "bokeh",
       "opentelemetry", "langchain", "crewai", "autogen", "openai_agents", "llama_index"}
YELLOW = {"numpy", "scipy", "matplotlib", "PIL", "imageio", "soundfile", "librosa"}


def git(*args):
    p = subprocess.run(['git', '-C', REPO, '-c', 'core.quotePath=false'] + list(args),
                       capture_output=True, text=True, encoding='utf-8', errors='replace')
    if p.returncode:
        raise SystemExit('git failed: ' + ' '.join(args) + '\n' + p.stderr[-400:])
    return p.stdout


def grep_list(rev, pattern, pathspec='*.ipynb'):
    out = git('grep', '-i', '-l', '-E', pattern, rev, '--', pathspec)
    pref = rev + ':'
    res = set()
    for ln in out.splitlines():
        if not ln:
            continue
        res.add(ln[len(pref):] if ln.startswith(pref) else ln)
    return res


def dirname(p):
    i = p.rfind('/')
    return p[:i] if i >= 0 else ''


def basename(p):
    return p[p.rfind('/') + 1:]


def universe(rev):
    allp = [p for p in git('ls-tree', '-r', '--name-only', rev, '--', 'MyIA.AI.Notebooks').splitlines() if p]
    ipynb = {p for p in allp if p.endswith('.ipynb')}
    py = grep_list(rev, '"language": ?"python"')
    csk = grep_list(rev, '"language": ?"C#"')
    css = {p for p in ipynb if p.endswith('-CSharp.ipynb')}
    cs_all = csk | css
    cs_dirs = {dirname(p) for p in cs_all}
    reg = git('grep', '-E', '^[[:space:]]*(python|csharp):', rev, '--', 'scripts/notebook_tools/twin_pairs.d/')
    reg_py = set()
    for ln in reg.splitlines():
        parts = ln.split(':', 3)
        if len(parts) < 4:
            continue
        path, key, value = parts[1], parts[2].strip(), parts[3].strip()
        if path.count('/') != 3:          # fiches de premier niveau seulement
            continue
        if key == 'python':
            v = value.strip('"').strip("'")
            if v:
                reg_py.add(v)

    def twin(p):
        if p in reg_py:
            return True
        stem = basename(p)[:-len('.ipynb')]
        base = stem[:-len('-Python')] if stem.endswith('-Python') else stem
        return dirname(p) + '/' + base + '-CSharp.ipynb' in ipynb

    u2 = sorted(p for p in py if p and dirname(p) in cs_dirs and not twin(p))
    stats = dict(ipynb=len(ipynb), python=len(py), cs_kernel=len(csk), cs_suffix=len(css),
                 cs_dirs=len(cs_dirs), registry_python=len(reg_py), u2=len(u2))
    return u2, stats


def imports_at(rev, wanted):
    """module -> set(paths) pour les carnets wanted, via un seul git grep."""
    import re
    rx = re.compile(r'^[ \t]*"?(?:from[ \t]+([A-Za-z_][\w.]*)[ \t]+import|import[ \t]+([A-Za-z_][\w.]*))')
    out = git('grep', '-I', '-n', '-E', '^[[:space:]]*"?(from[[:space:]]+[A-Za-z_]|import[[:space:]]+[A-Za-z_])', rev, '--', '*.ipynb')
    mods = {}
    pref = rev + ':'
    for ln in out.splitlines():
        if not ln.startswith(pref):
            continue
        rest = ln[len(pref):]
        j1 = rest.find(':')  # path:line:content  (le path n'a pas de ':')
        j2 = rest.find(':', j1 + 1)
        if j2 < 0:
            continue
        path, content = rest[:j1], rest[j2 + 1:]
        if path not in wanted:
            continue
        m = rx.match(content)
        if m:
            mod = (m.group(1) or m.group(2)).split('.')[0]
            mods.setdefault(path, set()).add(mod)
    return mods


def main():
    rev21 = git('rev-list', '-1', '--before=2026-11-22T00:00:00+01:00', REV_PEER).strip()
    print('rev21 =', rev21[:12], git('log', '-1', '--format=%ci %s', rev21).strip()[:100])
    theirs = [l.strip() for l in open(THEIR, encoding='utf-8') if l.strip()]
    print('their list =', len(theirs), 'entries')

    for label, rev in (('PEER ' + REV_PEER, REV_PEER),) if 'peer' in sys.argv[1:] else (('PEER ' + REV_PEER, REV_PEER), ('END-21/11 ' + rev21[:12], rev21)):
        u2, stats = universe(rev)
        open('d:/vllm/.tmp/reconcile_po2028/my-u2-at-%s.txt' % rev[:12], 'w', encoding='utf-8', newline='\n').write('\n'.join(u2) + '\n')
        print('%s : %s' % (label, stats))
        if rev == REV_PEER:
            a, b = set(u2), set(theirs)
            print('  identical =', len(a & b), ' mine-only =', len(a - b), ' theirs-only =', len(b - a), ' mine total =', len(a))
            for p in sorted(a - b)[:8]:
                print('   MINE-ONLY', p)
            for p in sorted(b - a)[:8]:
                print('   THEIR-ONLY', p)
            mods = imports_at(rev, set(theirs))
            top = set(p.rstrip('/').split('/')[0] for p in git('ls-tree', '--name-only', rev).splitlines() if p)
            cls = {'GREEN': [], 'YELLOW': [], 'RED': []}
            for p in theirs:
                third = {m for m in mods.get(p, set())} - top - {'__future__'}
                c = 'RED' if third & RED else ('YELLOW' if third & YELLOW else 'GREEN')
                cls[c].append(p)
            print('  portability of THEIR list: GREEN=%d YELLOW=%d RED=%d  (sans import lisible: %d)'
                  % (len(cls['GREEN']), len(cls['YELLOW']), len(cls['RED']), sum(1 for p in theirs if p not in mods)))
            with open('d:/vllm/.tmp/reconcile_po2028/their-462-classes.txt', 'w', encoding='utf-8', newline='\n') as f:
                for c in ('GREEN', 'YELLOW', 'RED'):
                    for p in cls[c]:
                        f.write('%s\t%s\n' % (c, p))
            fam = {}
            for p in cls['GREEN']:
                parts = p.split('/')
                key = '/'.join(parts[1:3]) if len(parts) > 3 else '/'.join(parts[1:])
                fam[key] = fam.get(key, 0) + 1
            print('  GREEN top families:', sorted(fam.items(), key=lambda kv: -kv[1])[:10])
    return 0


if __name__ == '__main__':
    sys.exit(main())