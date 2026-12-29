#!/usr/bin/env python3
# --- provenance (roo-extensions #4781 harness mutualisation) -----------------
# NEW in this tree (04/12): no jsboige/vllm original. The failure it answers is the CALLER's
# own paperwork, measured on the po-2028 campaign: every relaunch of a stuck grain was a
# hand-written launcher (o180, o184, o188 -- 14 KB of bash each) that re-typed the issue, the
# notebook, the presets, the kernel and the trace path of a run whose driver record ALREADY
# carries all of them. The record is the source; this tool reads it and emits the queue line.
# This tree is the source of truth; the vllm copy of the sibling tests stays frozen at
# 7a09e1caec22441d9402ab25a222206c8905bfe1 -- never re-copy it over this tree.
# -----------------------------------------------------------------------------
"""Fabrique une file de recyclage a partir des traces echouees d'une campagne nb_coder.

Entree : un ou plusieurs repertoires de runs (`--runs`), fouilles pour `issue-<n>.json`.
Sortie : un JSONL de file, valide par le lecteur du scheduler lui-meme (`load_queue`),
plus un tableau de decisions sur stderr.

Ce qui est repris, et par quel chemin du driver :

| verdict porte par la trace            | chemin      | sens                                  |
|---------------------------------------|-------------|---------------------------------------|
| `verify-reject`                       | revise_from | les constats du verificateur          |
| `gates-failed:*`                      | revise_from | reprise sur le livrable deja construit|
| `built-execution-failed:*`            | revise_from | reprise sur l'execution en echec      |
| `verify-error`                        | verify_from | verificateur plante, zero tour modele |
| `verify-same-served-model`            | verify_from | approbation signee par le modele producteur |

Tout le reste (livre, PR creee, refus d'instrument, deferral fournisseur) n'est PAS recycle :
une trace deferree n'a pas echoue, et un livrable approuve n'a rien a reprendre.

Une trace n'est retenue que si le driver pourrait reellement la reprendre : son livrable et son
worktree sont encore sur le disque, et un `verify-reject` porte au moins un constat. Un groupe
(issue, notebook) ne produit qu'une ligne -- la trace la plus recente qui passe ces verrous ;
les autres sont nommees comme ecartees, jamais silencieuses.

Les presets (`agent`, `verifier_agent`) et le kernel sont RELUS dans la trace mesuree, pas
retapes : `--agent` / `--verifier-agent` / `--kernel` ne servent qu'a forcer une autre valeur.

`revise_from` est absolu et `blockers()` / `worktree_to_restore()` lisent le disque local :
la file est liee a l'hote qui l'a construite. `trace_paths` exclut les copies
`issue-N.pre-*.json` : la comparaison porte sur les vagues (repertoires de run), pas sur
les fichiers d'un meme repertoire. Un refus qui reecrit `issue-N.json` dans ce repertoire
masque l'ancien rejet ; ne pas conclure « rien a recycler » depuis un seul repertoire.

`--revise-drain` n'est emis que si le scheduler de CET arbre connait le champ : une file
produite ici reste lisible par un harnais anterieur au drain.
"""
import argparse
import json
import os
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent

RESUME_REJECT = "verify-reject"
RESUME_CRASH = "verify-error"
# Le driver note ce verdict quand le verificateur approuve mais que le modele SERVI est celui
# du producteur (`nb_coder_driver.py`, identite `same`) : ce n'est pas une verification, et le
# livrable n'est pas rejete -- il attend un AUTRE verificateur. Sans branche ici, le groupe
# retombait sur un ancien `verify-reject` (mesure vllm du 05/12 sur ms#2075).
RESUME_SAME_MODEL = "verify-same-served-model"
DELIVERED_VERDICTS = frozenset({"verify-approved", "pr-created", "branch-held"})

REVISE_ROUNDS_DEFAULT = 3
MAX_STAGE_DEFAULT = 5


def content_verdict(trace: dict) -> str:
    """Le verdict de CONTENU : un refus d'instrument (`refused-*`, `deferred-*`) peut avoir
    ecrase le verdict de tete apres le vrai jugement, et c'est le jugement qui decide."""
    return str(trace.get("last_content_verdict") or trace.get("verdict") or "")


def classify(trace: dict) -> tuple[str, str]:
    """(champ de reprise, motif) -- champ vide = non repris, et le motif dit pourquoi."""
    v = content_verdict(trace)
    if v == RESUME_REJECT:
        return "revise_from", "refus de verification : constats a repondre"
    if v == RESUME_CRASH:
        return "verify_from", "verificateur plante : re-verifier le meme livrable"
    if v == RESUME_SAME_MODEL:
        return "verify_from", ("approbation du meme modele servi : re-verifier avec un autre "
                               "verificateur")
    if v.startswith("gates-failed"):
        return "revise_from", "portes en echec : reprise sur le livrable"
    if v.startswith("built-execution-failed"):
        return "revise_from", "execution en echec : reprise sur le livrable"
    if v.startswith("deferred-by-"):
        return "", f"non repris (deferral : {v}) -- rien n'a echoue"
    return "", f"non repris ({v or 'verdict absent'})"


def _path_of(node) -> str:
    return str((node or {}).get("path") or "") if isinstance(node, dict) else ""


def worktree_to_restore(trace: dict) -> str:
    """Le head depuis lequel le driver RECREE un worktree disparu (`restore_worktree`) : il le
    fait quand le chemin nomme n'est plus la ET que le livrable est encore sur disque. Sans
    head il refuse -- jamais de re-base silencieuse sur l'origin/main du jour. C'est la raison
    pour laquelle un worktree disparu n'est PAS un verrou en soi (mesure du 04/12 : les 7
    grains rejetes dont le worktree a ete libere portent tous leur head et leur livrable)."""
    wt = (trace.get("stages") or {}).get("worktree") or {}
    path = str(wt.get("path") or "")
    head = str(wt.get("head") or "")
    if not path or Path(path).is_dir() or not head:
        return ""
    built = _path_of(trace.get("built_notebook"))
    if not built or not Path(built).is_file():
        return ""
    return head


def blockers(trace: dict) -> list[str]:
    """Les verrous du driver, relus ici : ce qui manque ferait echouer la reprise apres
    l'avoir payee (trace, worktree, livrable) ou ne laisserait aucun constat a repondre."""
    out: list[str] = []
    if not isinstance(trace.get("issue"), int) or trace.get("issue") <= 0:
        out.append("issue absente")
    if not str(trace.get("notebook") or "").strip():
        out.append("notebook absent")
    built = _path_of(trace.get("built_notebook"))
    if not built:
        out.append("livrable non nomme par la trace")
    elif not Path(built).is_file():
        out.append(f"livrable absent du disque : {built}")
    wtrec = (trace.get("stages") or {}).get("worktree") or {}
    wt = _path_of(wtrec)
    if not wt:
        out.append("worktree non nomme par la trace")
    elif not Path(wt).is_dir() and not worktree_to_restore(trace):
        why = "aucun head dans la trace" if not wtrec.get("head") else "livrable absent"
        out.append(f"worktree absent du disque ({why}, rien a restaurer) : {wt}")
    if content_verdict(trace) == RESUME_REJECT:
        findings = [f for f in (trace.get("verify") or {}).get("findings") or []
                    if isinstance(f, dict)]
        if not findings:
            out.append("aucun constat a repondre")
    return out


def _when(trace: dict) -> datetime:
    times = []
    for key in ("started", "finished"):
        raw = trace.get(key)
        if not raw:
            continue
        try:
            dt = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
        except ValueError:
            continue
        times.append(dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc))
    return max(times, default=datetime(1970, 1, 1, tzinfo=timezone.utc))


def read_trace(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def is_trace(data) -> bool:
    """Un fichier nomme `issue-<n>.json` n'est pas forcement une trace : les repertoires de
    campagne portent aussi des dumps d'issue GitHub (`assignees`, `body`, `number`) -- mesure
    sur `c0034/issue-14623.json` (04/12), qui produisait un groupe `#None`. Une trace porte
    les deux champs dont la file a besoin : `issue` entier et `notebook` non vide."""
    return (isinstance(data, dict) and isinstance(data.get("issue"), int)
            and not isinstance(data.get("issue"), bool) and data.get("issue") > 0
            and isinstance(data.get("notebook"), str) and bool(data["notebook"].strip()))


def reservation_attested(trace: dict) -> bool:
    """La trace porte-t-elle son attestation de reservation (#466) ? Elle a la forme
    `{"verdict": null, "deferred": "late", ...}` quand la reservation a ete admise. Sans elle
    le driver relit la reservation EN DIRECT et refuse si la lane ne la tient plus -- on ne
    peut pas le savoir d'ici (un appel GitHub par grain), on le dit."""
    attested = (trace.get("stages") or {}).get("claim_reservation")
    return isinstance(attested, dict) and attested.get("verdict") is None


# What the previous LAUNCH is allowed to teach the next one: the seats and the resource
# limits. NOT the loop's budget -- the o188 relaunch carried `--revise-rounds 1`, and that
# starved the attempt; a recycle sets its own rounds (`--revise-rounds`, this tool's default).
LAUNCH_COPY = {
    "--agent": ("agent", str),
    "--verifier-agent": ("verifier_agent", str),
    "--coder-model": ("coder_model", str),
    "--verifier-model": ("verifier_model", str),
    "--spec-model": ("spec_model", str),
    "--spec-mode": ("spec_mode", str),
    "--kernel": ("kernel_override", str),
    "--max-tokens": ("max_tokens", int),
    "--timeout": ("timeout", int),
    "--repair-rounds": ("repair_rounds", int),
    "--claim-late": ("claim_late", True),        # a boolean flag: present = true
}


def read_launches(path: Path) -> tuple[dict, str | None]:
    """Le journal du scheduler, lu UNE fois : `{#<issue>:<notebook>: cmd}` de la DERNIERE
    mise en file de chaque grain. Un journal automatique absent n'est pas une faute (la trace
    et les drapeaux suffisent) -- il n'est donc jamais demande ici ; un chemin EXPLICITE
    introuvable, lui, est nomme."""
    path = Path(path)
    if not path.is_file():
        return {}, f"journal introuvable : {path}"
    out: dict = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if rec.get("kind") == "launched" and isinstance(rec.get("cmd"), list):
            out[str(rec.get("key") or "")] = rec["cmd"]
    return out, None


def launch_flags(cmd: list | None) -> tuple[dict, list[str]]:
    """Les drapeaux de la mise en file precedente de CE grain : sieges et limites. La clef
    absente du journal est le cas courant (le corpus fouille est plus large que le run) --
    elle ne produit aucune note ; une VALEUR illisible est nommee, jamais tue."""
    got: dict = {}
    if not cmd:
        return got, []
    notes: list[str] = []
    for i, token in enumerate(cmd):
        spec = LAUNCH_COPY.get(token)
        if not spec:
            continue
        field, kind = spec
        if kind is True:
            got[field] = True
            continue
        value = cmd[i + 1] if i + 1 < len(cmd) else None
        if value is None or value.startswith("--"):
            notes.append(f"journal : {token} sans valeur, ignore")
            continue
        if kind is int:
            try:
                value = int(value)
            except ValueError:
                notes.append(f"--launch-from : {token} {value!r} n'est pas un entier, ignore")
                continue
        got[field] = value
    # un champ que CE scheduler ne connait pas ne part pas dans la file
    sys.path.insert(0, str(HERE))
    import nb_coder_scheduler as sched
    unknown = sorted(k for k in got if k not in sched.ITEM_FIELDS)
    for k in unknown:
        notes.append(f"--launch-from : {k} inconnu de ce scheduler, omis")
        got.pop(k)
    return got, notes


def trace_paths(roots: list[Path]) -> list[Path]:
    """`issue-<n>.json` sous chaque racine. Les copies `issue-<n>.pre-*.json` (sauvegardes
    d'avant chaque rond de revision) et les `facts-*.json` ne sont PAS des traces."""
    found: list[Path] = []
    for root in roots:
        root = Path(root)
        if not root.is_dir():
            continue
        for p in sorted(root.rglob("issue-*.json")):
            if ".pre-" in p.name or p.name.startswith("facts-"):
                continue
            found.append(p)
    return found


def decide(pairs: list[tuple[Path, dict]], since: datetime | None = None,
           launches: dict | None = None, args=None) -> list[dict]:
    """Une decision par groupe (issue, notebook) : la trace resumable la plus recente ; a
    defaut, la plus recente tout court, avec ses verrous nommes. Les traces ecartees du groupe
    restent listees -- un groupe qui ne produit rien doit dire pourquoi. `since` borne le
    corpus : une trace anterieure est ecartee comme telle (les vagues d'il y a des semaines
    portent des reservations depuis longtemps relachees)."""
    launches = launches or {}
    excluded = {str(x) for x in (getattr(args, "exclude", None) or ())}
    groups: dict[tuple, list[dict]] = {}
    for path, data in pairs:
        mode, reason = classify(data)
        row_blockers = blockers(data) if mode else []
        when = _when(data)
        if since is not None and when < since:
            row_blockers = row_blockers + [f"anterieure a --since ({when.date().isoformat()})"]
        key = (data.get("issue"), str(data.get("notebook") or ""))
        if mode and args is not None:
            row_blockers = row_blockers + seat_blockers(data, launches.get(key) or {}, args)
        if str(data.get("issue")) in excluded:
            row_blockers = row_blockers + ["exclu par --exclude (contrat de campagne)"]
        row = {"path": path, "trace": data, "mode": mode, "reason": reason,
               "blockers": row_blockers, "when": when}
        groups.setdefault(key, []).append(row)
    out: list[dict] = []
    for key, rows in groups.items():
        rows.sort(key=lambda r: r["when"], reverse=True)
        newest = rows[0]
        usable = [r for r in rows if r["mode"] and not r["blockers"]]
        if content_verdict(newest["trace"]) in DELIVERED_VERDICTS:
            # Seule une livraison clot le groupe, pas un refus ou deferral d'instrument.
            chosen, skipped = newest, rows[1:]
        elif usable:
            chosen = usable[0]
            skipped = [r for r in rows if r is not chosen]
        else:
            chosen = newest
            skipped = rows[1:]
        out.append({"issue": key[0], "notebook": key[1], "chosen": chosen,
                    "skipped": skipped})
    out.sort(key=lambda d: (str(d["issue"]), str(d["notebook"] or "")))
    return out


def resolved_seats(trace: dict, launch: dict, args) -> dict:
    """Siege par role : le drapeau de l'appelant l'emporte, puis la mise en file precedente.

    Le bloc `models` de la trace n'est JAMAIS un siege : le driver y ecrit les MODELES
    (`args.coder_model` / `args.verifier_model`, nb_coder_driver.py:11879-11880), pas des
    presets ; un modele pose comme `agent` est refuse par le preflight du driver
    (`refused-agent-unknown`), donc la ligne perdrait un creneau de lancement en se
    presentant comme attestee (revue ai-01 du 04/12 12:54Z). Aucun defaut du driver n'est
    suppose non plus -- sous le mandat OpenAI du 03/12, un `agent` par defaut
    (`notebook-auditor`) n'est pas le siege voulu."""
    return {
        "agent": args.agent or launch.get("agent"),
        "verifier_agent": args.verifier_agent or launch.get("verifier_agent"),
    }


def seat_blockers(trace: dict, launch: dict, args) -> list[str]:
    seats = resolved_seats(trace, launch, args)
    out = []
    for role, flag in (("agent", "--agent"), ("verifier_agent", "--verifier-agent")):
        if not seats[role]:
            out.append(f"siege {role} ni dans le journal de la vague "
                       f"(`<runs>/scheduler.jsonl` ou --launch-from), ni en {flag}")
    return out


def item_for(trace: dict, mode: str, trace_path: Path, args, known_fields: set,
             launch: dict, notes: list | None = None) -> dict:
    notes = notes if notes is not None else []
    item = {
        "issue": int(trace["issue"]),
        "notebook": str(trace["notebook"]),
        "revise_rounds": int(args.revise_rounds),
        "max_stage": int(args.max_stage),
        "claim": not args.no_claim,
        mode: str(Path(trace_path).resolve()),
    }
    seats = resolved_seats(trace, launch, args)
    item["agent"] = str(seats["agent"])
    item["verifier_agent"] = str(seats["verifier_agent"])
    for field in ("coder_model", "verifier_model", "spec_model", "spec_mode",
                  "max_tokens", "timeout", "repair_rounds", "claim_late"):
        if field in launch:
            item[field] = launch[field]
    if item.get("claim_late") and (item["claim"] is False or item["max_stage"] < 5):
        # Les deux refus du lecteur du scheduler, appliques a la source : un `claim_late`
        # recopie du journal ne voyage ni avec `--no-claim` ni sous l'etape 5 (mesure
        # 04/12 sur le corpus po-2028 : `queue line 2: claim_late defers claim`).
        why = ("claim false (--no-claim)" if item["claim"] is False
               else f"max_stage={item['max_stage']} < 5")
        notes.append(f"#{item['issue']} : claim_late du journal omis ({why})")
        item.pop("claim_late")
    kernel = args.kernel or launch.get("kernel_override") or (trace.get("kernel") or {}).get(
        "kernel_name")
    if kernel:
        item["kernel_override"] = str(kernel)
    # le drain n'existe que depuis la PR du 04/12 : une file reste lisible par un harnais
    # anterieur, et la ligne dit alors qu'elle ne le porte pas.
    if "revise_drain" in known_fields and args.revise_drain is not None:
        item["revise_drain"] = int(args.revise_drain)
    return item


def _print_table(decisions: list[dict], items: list[dict], emit_drain: bool,
                 ignored: int = 0) -> None:
    for d in decisions:
        c = d["chosen"]
        verdict = content_verdict(c["trace"]) or "-"
        if c["mode"] and not c["blockers"]:
            res = ("reservation attestee" if reservation_attested(c["trace"])
                   else "reservation absente (relue en direct par le driver)")
            restore = worktree_to_restore(c["trace"])
            if restore:
                res += f" ; worktree a restaurer depuis {restore[:12]}"
            state = f"REPRIS -> {c['mode']} ; {res}"
        elif c["mode"]:
            state = "EXCLU : " + " ; ".join(c["blockers"])
        else:
            state = "EXCLU : " + c["reason"]
        print(f"#{d['issue']}  {verdict:26s}  {state}  [{c['path'].name}]", file=sys.stderr)
        for s in d["skipped"]:
            if verdict in DELIVERED_VERDICTS:
                why = f"groupe clos par {c['path'].name} ({verdict})"
            else:
                why = ("plus ancienne" if s["mode"] and not s["blockers"]
                       else " ; ".join(s["blockers"]) or s["reason"])
            print(f"    ecartee : {s['path'].name} -- {why}", file=sys.stderr)
    print(f"{len(decisions)} groupe(s), {len(items)} ligne(s) de file"
          + (f", {ignored} fichier(s) ignore(s) (pas une trace)" if ignored else "")
          + ("" if emit_drain else " (harnais sans `revise_drain` : champ omis)"),
          file=sys.stderr)


def _validated(items: list[dict], out: Path | None) -> str:
    """La file est relue par le lecteur du scheduler AVANT d'etre ecrite ou imprimee : une
    ligne que le loader refuserait ne sort jamais d'ici comme si elle etait bonne."""
    sys.path.insert(0, str(HERE))
    import nb_coder_scheduler as sched

    text = "".join(json.dumps(i, ensure_ascii=False) + "\n" for i in items)
    parent = out.parent if out else None
    with tempfile.TemporaryDirectory(dir=str(parent) if parent and parent.is_dir() else None) as td:
        probe = Path(td) / "queue.probe.jsonl"
        probe.write_text(text, encoding="utf-8")
        sched.load_queue(probe)          # QueueError = on ne publie rien
    return text


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0], epilog=(
        "La file est liee a l'hote : revise_from est absolu et les verrous lisent le disque "
        "local. trace_paths exclut issue-N.pre-*.json : la comparaison porte sur les vagues "
        "(repertoires de run). Un refus reecrivant issue-N.json dans le meme repertoire "
        "masque l'ancien rejet ; un seul repertoire ne prouve pas qu'il n'y a rien a recycler."))
    ap.add_argument("--runs", action="append", required=True, metavar="DIR",
                    help="repertoire de runs a fouiller (repetable)")
    ap.add_argument("--out", default=None, help="fichier de file JSONL (defaut : stdout)")
    ap.add_argument("--dry-run", action="store_true", help="tableau seul, n'ecrit rien")
    ap.add_argument("--revise-rounds", type=int, default=REVISE_ROUNDS_DEFAULT)
    ap.add_argument("--revise-drain", type=int, default=None,
                    help="omis = le defaut du driver ; emis seulement si le champ existe")
    ap.add_argument("--max-stage", type=int, default=MAX_STAGE_DEFAULT)
    ap.add_argument("--no-claim", action="store_true", help="ne pas poser [CLAIMED]")
    ap.add_argument("--agent", default=None, help="force le preset du codeur")
    ap.add_argument("--verifier-agent", default=None, help="force le preset du verificateur")
    ap.add_argument("--kernel", default=None, help="force le kernel (defaut : celui de la trace)")
    ap.add_argument("--since", default=None, metavar="ISO",
                    help="ne retenir que les traces commencees a partir de cette date "
                         "(YYYY-MM-DD ou ISO complet ; defaut : toutes)")
    ap.add_argument("--exclude", action="append", default=[], metavar="ISSUE",
                    help="issue a ne pas mettre en file, repetable : le contrat de campagne "
                         "(un second echec de contenu sur le meme brouillon est terminal) se "
                         "dit ici, et la ligne exclue est nommee dans le tableau")
    ap.add_argument("--launch-from", default=None, metavar="FILE",
                    help="journal scheduler.jsonl du run precedent : les sieges et les limites "
                         "de la derniere mise en file de chaque grain sont recopies (jamais le "
                         "budget de revision). Defaut : le scheduler.jsonl de chaque --runs, "
                         "quand il existe ; un chemin explicite REMPLACE cet ensemble")
    args = ap.parse_args(argv)

    since = None
    if args.since:
        try:
            since = datetime.fromisoformat(args.since.replace("Z", "+00:00"))
        except ValueError:
            print(f"--since illisible : {args.since!r}", file=sys.stderr)
            return 2
        if since.tzinfo is None:
            since = since.replace(tzinfo=timezone.utc)

    if args.out:
        parent = Path(args.out).parent
        if not parent.is_dir():                   # jamais une FileNotFoundError en fin de course
            print(f"--out : le dossier parent n'existe pas : {parent}", file=sys.stderr)
            return 2

    sys.path.insert(0, str(HERE))
    import nb_coder_scheduler as sched
    known = set(sched.ITEM_FIELDS)

    pairs: list[tuple[Path, dict]] = []
    ignored = 0
    for p in trace_paths([Path(r) for r in args.runs]):
        data = read_trace(p)
        if is_trace(data):
            pairs.append((p, data))
        else:
            ignored += 1
    # Le journal qui a lance une vague vit A COTE d'elle (`<runs>/scheduler.jsonl`) : une
    # fournee (`--runs wave-a --runs wave-b`) reprend donc les sieges mesures de chaque grain
    # sans chemin tape a la main. Un `--launch-from` explicite REMPLACE cet ensemble -- une
    # seule semantique, jamais une fusion silencieuse avec les journaux voisins. Un grain
    # present dans plusieurs journaux garde la DERNIERE ligne lue (ordre des `--runs`).
    journals = ([Path(args.launch_from)] if args.launch_from
                else [Path(r) / "scheduler.jsonl" for r in args.runs])
    commands: dict = {}
    launch_notes: list[str] = []
    for journal in journals:
        if not args.launch_from and not journal.is_file():
            continue                              # pas de journal : le cas courant, muet
        got, missing = read_launches(journal)
        if missing:
            launch_notes.append(missing)
        commands.update(got)
    launches: dict = {}
    for issue, notebook in {(d.get("issue"), str(d.get("notebook") or ""))
                            for _, d in pairs}:
        flags, notes = launch_flags(commands.get(f"#{issue}:{notebook}"))
        launches[(issue, notebook)] = flags
        launch_notes.extend(notes)
    decisions = decide(pairs, since=since, launches=launches, args=args)
    chosen = [(d, d["chosen"]) for d in decisions
              if d["chosen"]["mode"] and not d["chosen"]["blockers"]]
    items = [item_for(x["trace"], x["mode"], x["path"], args, known,
                      launches.get((d["issue"], d["notebook"])) or {}, launch_notes)
             for d, x in chosen]
    emit_drain = "revise_drain" in known and args.revise_drain is not None
    for note in launch_notes:
        print(note, file=sys.stderr)
    if items:
        try:
            text = _validated(items, Path(args.out) if args.out else None)
        except Exception as exc:                  # QueueError et toute autre forme
            print(f"file refusee par le lecteur du scheduler : {exc}", file=sys.stderr)
            return 2
    _print_table(decisions, items, emit_drain, ignored)
    if args.dry_run:
        print("dry-run : " + ("file validee par load_queue ; " if items else
                            "aucune ligne a valider ; ") +
              "aucune file publiee ; execution du driver et reservation non verifiees",
              file=sys.stderr)
        return 0 if items else 3
    if not items:
        return 3                                  # rien a recycler : ce n'est pas une faute
    if args.out:
        out = Path(args.out)
        tmp = out.with_suffix(out.suffix + ".tmp")
        tmp.write_text(text, encoding="utf-8", newline="\n")
        os.replace(tmp, out)
        print(f"OK {out} : {len(items)} ligne(s)", file=sys.stderr)
    else:
        sys.stdout.write(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
