/**
 * #5232 (décision ai-01 27/12, volet `lane-path-author`) — un espace d'auteur
 * qui est un CHEMIN de poste est résolu vers l'espace de son clone principal
 * par l'ascendance git de #5825, à l'écriture de l'append.
 *
 * Mesuré (web1, 26/12) : 73 identités de lane au registre, 5 sont des chemins
 * de poste — dont `myia-po-2026|D:/Dev/CoursIA-2/.tmp/33348-review-20261222`
 * (un worktree de revue), ni sélectionnable ni fermable sous
 * `myia-po-2026:CoursIA-2`. Décision : `roosync_dashboard(append)` résout un
 * chemin de worktree ou de sous-module vers l'espace du clone principal ; un
 * chemin hors de tout dépôt reste tel quel ; aucun ancien message n'est
 * réécrit.
 *
 * Vraie ascendance git (dépôts temporaires), topologie du cas mesuré :
 *
 *   CoursIA-2                          clone principal
 *   CoursIA-2/.tmp/33348-review-…      worktree lié (le cas mesuré)
 *   super                              dépôt à sous-module
 *   super/mcps/internal                sous-module
 *   plain/                             hors de tout dépôt
 *
 * @module tools/roosync/__tests__/dashboard-author-workspace-path
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { mkdtemp, rm } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

import { roosyncDashboard, authorWorkspaceIsPath, resolveAuthorWorkspacePath } from '../dashboard.js';
import { clearGitAncestryCache, normalizeGitRoot } from '../../../services/code-index/git-ancestry.js';

const git = (cwd: string, args: string[]): string =>
  execFileSync('git', ['-C', cwd, '-c', 'user.email=unit@test.invalid', '-c', 'user.name=unit', '-c', 'core.autocrlf=false', ...args], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

function makeRepo(dir: string, files: Record<string, string>): string {
  execFileSync('git', ['init', '-q', dir]);
  for (const [rel, fileContent] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    mkdirSync(path.join(abs, '..'), { recursive: true });
    writeFileSync(abs, fileContent);
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'init']);
  return dir;
}

const fixtureTmp = mkdtempSync(path.join(os.tmpdir(), 'rsm-5232-dashboard-'));
const mainClone = makeRepo(path.join(fixtureTmp, 'CoursIA-2'), { 'README.md': '# CoursIA-2', 'src/a.ts': 'export 1;' });
const worktree = path.join(mainClone, '.tmp', '33348-review-20261222');
git(mainClone, ['worktree', 'add', '-q', '-b', 'wt-review', worktree]);
const inner = makeRepo(path.join(fixtureTmp, 'inner'), { 'README.md': '# inner' });
const superRepo = makeRepo(path.join(fixtureTmp, 'super'), { 'README.md': '# super' });
git(superRepo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'mcps/internal']);
git(superRepo, ['commit', '-q', '-m', 'submodule', '--allow-empty']);
const submodule = path.join(superRepo, 'mcps', 'internal');
const plain = path.join(fixtureTmp, 'plain');
mkdirSync(path.join(plain, 'sub'), { recursive: true });

afterAll(() => rmSync(fixtureTmp, { recursive: true, force: true }));

beforeEach(() => clearGitAncestryCache());

describe('#5232 — authorWorkspaceIsPath / resolveAuthorWorkspacePath', () => {
  it('a workspace name is not a path; a separator or a drive letter is', () => {
    for (const name of ['roo-extensions', 'CoursIA-2', 'd--dev-CoursIA', '', 'default']) {
      expect(authorWorkspaceIsPath(name)).toBe(false);
    }
    for (const p of ['D:/Dev/CoursIA-2/.tmp/33348-review-20261222', 'd:/dev/roo-extensions', '/home/user/ws', 'D:\\Dev\\x']) {
      expect(authorWorkspaceIsPath(p)).toBe(true);
    }
  });

  it('a linked-worktree path resolves to the main clone name', async () => {
    await expect(resolveAuthorWorkspacePath(worktree)).resolves.toEqual({
      workspace: 'CoursIA-2',
      resolved: {
        from: worktree,
        to: 'CoursIA-2',
        root: normalizeGitRoot(mainClone),
        relation: 'worktree',
        via: [`worktree of ${normalizeGitRoot(mainClone)}`],
      },
    });
  });

  it('a main-clone root or a subdirectory inside it resolves to its own folder name', async () => {
    const fromRoot = await resolveAuthorWorkspacePath(mainClone);
    expect(fromRoot.workspace).toBe('CoursIA-2');
    expect(fromRoot.resolved).toMatchObject({ to: 'CoursIA-2', relation: 'main-clone', via: [] });
    const fromSubdir = await resolveAuthorWorkspacePath(path.join(mainClone, 'src'));
    expect(fromSubdir.workspace).toBe('CoursIA-2');
    expect(fromSubdir.resolved).toMatchObject({ to: 'CoursIA-2', relation: 'main-clone' });
  });

  it('a submodule path resolves to the superproject name', async () => {
    const res = await resolveAuthorWorkspacePath(submodule);
    expect(res.workspace).toBe('super');
    expect(res.resolved).toMatchObject({ to: 'super', relation: 'submodule', root: normalizeGitRoot(superRepo) });
  });

  it('a path outside any repository, or a missing path, is kept as it is — fail-open', async () => {
    const outside = path.join(plain, 'sub');
    await expect(resolveAuthorWorkspacePath(outside)).resolves.toEqual({ workspace: outside });
    const missing = path.join(fixtureTmp, 'does-not-exist');
    await expect(resolveAuthorWorkspacePath(missing)).resolves.toEqual({ workspace: missing });
  });

  it('a plain workspace name passes through without touching git', async () => {
    await expect(resolveAuthorWorkspacePath('roo-extensions')).resolves.toEqual({ workspace: 'roo-extensions' });
  });
});

describe('#5232 — roosync_dashboard(append) writes the resolved author', () => {
  let tmpDir: string;
  const SAVED: Record<string, string | undefined> = {};
  const SEAT = { machineId: 'myia-po-2026', workspace: 'roo-extensions' };

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'dashboard-author-path-'));
    for (const k of ['ROOSYNC_SHARED_PATH', 'ROOSYNC_MACHINE_ID', 'ROOSYNC_WORKSPACE_ID', 'ROOSYNC_TRUSTED_CALLER_IDS']) {
      SAVED[k] = process.env[k];
    }
    process.env.ROOSYNC_SHARED_PATH = tmpDir;
    process.env.ROOSYNC_MACHINE_ID = SEAT.machineId;
    process.env.ROOSYNC_WORKSPACE_ID = SEAT.workspace;
    delete process.env.ROOSYNC_TRUSTED_CALLER_IDS;
  });

  afterEach(async () => {
    for (const [k, v] of Object.entries(SAVED)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function storedAuthors(workspace: string) {
    const read = await roosyncDashboard({ action: 'read', type: 'workspace', workspace, section: 'all' });
    return (read.data?.intercom?.messages ?? []).map(m => m.author);
  }

  it('the CoursIA-2 review worktree signs CoursIA-2, and the ack reports the gesture', async () => {
    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: '#5232 — append signé depuis le worktree de revue',
      author: { machineId: SEAT.machineId, workspace: worktree },
    });
    expect(res.success).toBe(true);
    expect(res.authorWorkspaceResolution).toEqual({
      from: worktree,
      to: 'CoursIA-2',
      root: normalizeGitRoot(mainClone),
      relation: 'worktree',
      via: [`worktree of ${normalizeGitRoot(mainClone)}`],
    });
    expect(await storedAuthors(SEAT.workspace)).toEqual([{ machineId: SEAT.machineId, workspace: 'CoursIA-2' }]);
  });

  it('a main-clone path signs its folder name (class of the four d:/dev lanes of the registry)', async () => {
    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: '#5232 — append signé depuis la racine du clone principal',
      author: { machineId: SEAT.machineId, workspace: mainClone },
    });
    expect(res.authorWorkspaceResolution).toEqual({
      from: mainClone,
      to: 'CoursIA-2',
      root: normalizeGitRoot(mainClone),
      relation: 'main-clone',
      via: [],
    });
    expect(await storedAuthors(SEAT.workspace)).toEqual([{ machineId: SEAT.machineId, workspace: 'CoursIA-2' }]);
  });

  it('a submodule path signs its superproject', async () => {
    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: '#5232 — append signé depuis un sous-module',
      author: { machineId: SEAT.machineId, workspace: submodule },
    });
    expect(res.authorWorkspaceResolution).toMatchObject({ from: submodule, to: 'super', relation: 'submodule' });
    expect(await storedAuthors(SEAT.workspace)).toEqual([{ machineId: SEAT.machineId, workspace: 'super' }]);
  });

  it('a path outside any repository keeps its raw value, without a resolution field', async () => {
    const outside = path.join(plain, 'sub');
    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: '#5232 — chemin hors de tout dépôt, gardé tel quel',
      author: { machineId: SEAT.machineId, workspace: outside },
    });
    expect(res.authorWorkspaceResolution).toBeUndefined();
    expect(await storedAuthors(SEAT.workspace)).toEqual([{ machineId: SEAT.machineId, workspace: outside }]);
  });

  it('the process-default workspace is resolved too, and authorResolution names the written identity', async () => {
    process.env.ROOSYNC_WORKSPACE_ID = worktree;
    const res = await roosyncDashboard({
      action: 'append',
      type: 'workspace',
      content: '#5232 — auteur dérivé du process, workspace chemin',
    });
    expect(res.success).toBe(true);
    expect(res.key).toBe('workspace-33348-review-20261222');
    expect(res.authorResolution).toBe(`process-default: ${SEAT.machineId}|CoursIA-2`);
    expect(res.authorWorkspaceResolution).toMatchObject({ from: worktree, to: 'CoursIA-2', relation: 'worktree' });
    expect(await storedAuthors('33348-review-20261222')).toEqual([{ machineId: SEAT.machineId, workspace: 'CoursIA-2' }]);
  });
});
