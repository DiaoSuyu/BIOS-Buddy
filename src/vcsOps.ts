// ---------------------------------------------------------------------------
// SVN / Git operations
//
// Why this lives in its own file:
// "Clean" has to leave the working copy genuinely clean, yet SVN's own
// `svn cleanup --remove-unversioned` only removes unversioned (?) files,
// so build output ignored through svn:ignore (I) survives — which is why older versions left a dirty tree.
// Both kinds now go through `svn cleanup --remove-unversioned/--remove-ignored`
// inside the terminal; the extension computes nothing itself.
//
// How it runs:
// Every action (update, clean, custom commands) runs in the integrated terminal,
// because update / pull may ask for credentials or need manual conflict resolution.
//
// Detect working copies from local metadata. Run commands from the open folder
// so relative paths and SVN operation scope stay the same in a subfolder.
// ---------------------------------------------------------------------------

import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

function cfg(): vscode.WorkspaceConfiguration { return vscode.workspace.getConfiguration('biosBuddy'); }

/** Quoting for the terminal: always quote a path so spaces and special characters cannot split it */
const qt = (p: string): string => '"' + p + '"';

// ---------------------------------------------------------------------------
// Target root
// ---------------------------------------------------------------------------

/** The open workspace folder first; without one, fall back to the folder holding the configured def / bat */
async function workspaceDir(): Promise<string> {
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (ws) return ws;
    const c = cfg();
    for (const key of ['defFile', 'buildBat'] as const) {
        const raw = c.get<string>(key, '') || '';
        if (!raw) continue;
        const p = raw.replace(/\$\{workspaceFolder\}/g, '').replace(/[\\/]+$/, '');
        try {
            const stat = await fs.promises.stat(p);
            return stat.isDirectory() ? p : path.dirname(p);
        } catch { /* Try the other configured path. */ }
    }
    return '';
}

// ---------------------------------------------------------------------------
// Terminal and confirmation helpers
// ---------------------------------------------------------------------------

/**
 * Send these commands to the integrated terminal in order.
 * One terminal, one cwd, commands queue up — and a failure stays visible in the
 * terminal instead of hiding in an output panel.
 */
export function runInTerminal(name: string, cwd: string, lines: string[]): void {
    const term = vscode.window.createTerminal({ name, cwd });
    term.show(true);
    for (const l of lines) {
        if (l && l.trim()) term.sendText(l);
    }
}

async function mustConfirm(title: string, detail: string[], cleanLabel: string): Promise<boolean> {
    if (!cfg().get<boolean>('confirmDestructive', true)) return Promise.resolve(true);
    const lines = detail.length ? detail.join('\n') : '';
    const pick = await vscode.window.showWarningMessage(title, { modal: true, detail: lines }, cleanLabel);
    return pick === cleanLabel;
}

function isInside(root: string, target: string): boolean {
    const rel = path.relative(root, target);
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// ---------------------------------------------------------------------------
// Deleting files: build one batch command and hand it to the terminal
// ---------------------------------------------------------------------------

const psQuote = (p: string): string => "'" + p.replace(/'/g, "''") + "'";
const shQuote = (p: string): string => "'" + p.replace(/'/g, "'\\''") + "'";

/**
 * Squeeze the paths to delete into as few commands as possible:
 * Windows → powershell Remove-Item (handles files, folders, read-only and missing)
 * elsewhere → rm -rf --
 * so the command works whatever the default terminal is: cmd, PowerShell or bash.
 */
export function deleteCommands(paths: string[], platform: string = process.platform, maxLen = 2000): string[] {
    const cmds: string[] = [];
    if (!paths.length) return cmds;

    const list = platform === 'win32'
        ? (ps: string[]) => 'powershell -NoProfile -Command "Remove-Item -LiteralPath ' +
            ps.join(',') + ' -Recurse -Force -ErrorAction SilentlyContinue"'
        : (ps: string[]) => 'rm -rf -- ' + ps.join(' ');

    const quote = platform === 'win32' ? psQuote : shQuote;
    let batch: string[] = [];
    let len = 0;
    const flush = () => {
        if (batch.length) { cmds.push(list(batch)); batch = []; len = 0; }
    };
    for (const p of paths) {
        const piece = quote(p);
        if (batch.length && len + piece.length + 1 > maxLen) flush();
        batch.push(piece);
        len += piece.length + 1;
    }
    flush();
    return cmds;
}

// ---------------------------------------------------------------------------
// Custom actions: run a list of commands in order, again in the terminal
// ---------------------------------------------------------------------------

export type VcsTool = 'svn' | 'git';

/** Split one command line into arguments ("double" and 'single' quotes allowed; no variable expansion, no shell) */
export function splitArgs(line: string): string[] {
    const out: string[] = [];
    let cur = '';
    let quote = '';
    for (const ch of String(line ?? '')) {
        if (quote) {
            if (ch === quote) quote = '';
            else cur += ch;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
        } else if (/\s/.test(ch)) {
            if (cur) { out.push(cur); cur = ''; }
        } else {
            cur += ch;
        }
    }
    if (cur) out.push(cur);
    return out;
}

/**
 * Return the existing command directory if it belongs to a working copy.
 * Git worktrees and submodules can point to their metadata with a .git file.
 */
export async function vcsWorkingDirFor(tool: VcsTool): Promise<string | null> {
    const dir = await workspaceDir();
    if (!dir) return null;
    let current: string;
    try { current = await fs.promises.realpath(dir); }
    catch { return null; }

    for (;;) {
        const marker = path.join(current, tool === 'git' ? '.git' : '.svn');
        try {
            const stat = await fs.promises.stat(marker);
            if (tool === 'svn' && stat.isDirectory()) {
                await fs.promises.access(path.join(marker, 'wc.db'));
                return dir;
            }
            if (tool === 'git') {
                // Stay within the nearest .git boundary, even if its metadata is invalid.
                try {
                    let metadata = marker;
                    if (!stat.isDirectory()) {
                        if (!stat.isFile() || stat.size > 4096) return null;
                        const contents = await fs.promises.readFile(marker, 'utf8');
                        const gitDir = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(contents)?.[1];
                        if (!gitDir) return null;
                        metadata = path.resolve(current, gitDir);
                    }
                    await fs.promises.access(path.join(metadata, 'HEAD'));
                    return dir;
                } catch {
                    return null;
                }
            }
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT' && code !== 'ENOTDIR') return null;
        }
        const parent = path.dirname(current);
        if (parent === current) return null;
        current = parent;
    }
}

/**
 * Every action command goes through the terminal: credentials and conflicts need interaction.
 * No `echo ==== title ====` banner is printed any more — PowerShell splits that line into
 * four, so the terminal showed a stack of bare words before the first real command.
 */
export function runStepsInTerminal(tool: VcsTool, _title: string, root: string, steps: string[]): void {
    runInTerminal(tool === 'svn' ? 'BIOS SVN' : 'BIOS Git', root, steps);
}

// ---------------------------------------------------------------------------
// SVN Update
// ---------------------------------------------------------------------------

export async function svnUpdate(dir: string): Promise<void> {
    runInTerminal('BIOS SVN', dir, ['svn update']);
}

// ---------------------------------------------------------------------------
// SVN Clean (revert, plus every unversioned and ignored file)
// ---------------------------------------------------------------------------

export interface StatusEntry { p: string; item: string; }

/** Turn escaped XML content back into a real path (svn escapes special characters, including &#xx; entities) */
function decodeXml(s: string): string {
    return s
        .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

/** Parse `svn status --xml` and collect the requested categories: unversioned / ignored / added … */
export function parseSvnStatus(xml: string, kinds: Set<string>): StatusEntry[] {
    const entries: StatusEntry[] = [];
    const re = /<entry\b[^>]*\bpath="([^"]+)"[\s\S]*?<wc-status\b[^>]*\bitem="([^"]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(xml)) !== null) {
        const item = m[2];
        if (!kinds.has(item)) continue;
        entries.push({ p: decodeXml(m[1]), item });
    }
    return entries;
}

/**
 * Turn svn status output into a delete list: de-duplicate, skip .svn, skip paths
 * outside the working copy, and put deeper paths first so child folders go before
 * their parents.
 */
export function planDeletes(all: StatusEntry[], root: string): StatusEntry[] {
    const seen = new Set<string>();
    const uniq: StatusEntry[] = [];
    for (const e of all) {
        const key = e.p.toLowerCase();
        if (seen.has(key)) continue;
        if (path.basename(e.p).toLowerCase() === '.svn') continue;
        if (!isInside(root, e.p)) continue;
        seen.add(key);
        uniq.push(e);
    }
    return uniq.sort((a, b) => b.p.length - a.p.length);
}

/**
 * Final check: if svn status still lists anything other than externals (X), the
 * tree is not clean. --no-ignore also prints ignored entries, so I counts too.
 */
export function leftoverLines(statusOut: string): string[] {
    return (statusOut || '').split(/\r?\n/).filter(l => l.trim() && !/^[X\s]/.test(l));
}

/** gitPullMode → git pull arguments */
export function pullFlag(mode: string): string {
    return mode === 'rebase' ? '--rebase' : (mode === 'merge' ? '--no-rebase' : '--ff-only');
}

export async function svnClean(dir: string): Promise<void> {
    const removeIgnored = cfg().get<boolean>('svnCleanRemoveIgnored', true);

    // The confirmation appears at once, with no svn command run first; confirming executes
    const okToDelete = await mustConfirm(
        `SVN Clean will revert every local change and delete all unversioned${removeIgnored ? ' and ignored' : ''} files.`,
        [
            `Folder: ${dir}`,
            '',
            'No scan happens first — the terminal shows exactly what gets removed.',
            'That includes build output and any local file SVN does not track.',
            '.vscode is snapshotted first and restored afterwards, so your',
            'settings / tasks / launch configs are not lost.',
            '',
            'Everything else it deletes is gone for good.',
        ],
        'Delete & Clean');
    if (!okToDelete) {
        vscode.window.setStatusBarMessage('SVN Clean cancelled — nothing was deleted', 5000);
        return;
    }

    // svn in the terminal works it all out; the extension never builds paths itself
    const ext = ' --include-externals';
    const cleanup = `svn cleanup${ext} .`;
    const lines = [
        cleanup,
        'svn revert -R .',
        // After a revert, added files turn unversioned, so the cleanup runs after it
        `svn cleanup --remove-unversioned${ext} .`,
    ];
    if (removeIgnored) lines.push(`svn cleanup --remove-ignored${ext} .`);
    lines.push(cleanup, 'svn status --no-ignore .');

    runInTerminal('BIOS SVN', dir, lines);
    vscode.window.setStatusBarMessage(
        `SVN Clean: ${lines.length} command(s) running in terminal "BIOS SVN"`, 8000);
}

// ---------------------------------------------------------------------------
// Git Update
// ---------------------------------------------------------------------------

export async function gitUpdate(dir: string): Promise<void> {
    const c = cfg();
    const sub = c.get<boolean>('gitUpdateSubmodules', false);
    const flag = pullFlag(c.get<string>('gitPullMode', 'ff-only'));

    const lines = [
        'git fetch --all --prune',
        `git pull ${flag}`,
    ];
    if (sub) lines.push('git submodule update --init --recursive');
    lines.push('git status -sb');
    runInTerminal('BIOS Git', dir, lines);
}

// ---------------------------------------------------------------------------
// Git Reset & Clean
// ---------------------------------------------------------------------------

export async function gitResetClean(dir: string): Promise<void> {
    const sub = cfg().get<boolean>('gitUpdateSubmodules', false);

    const go = await mustConfirm(
        'Git Reset & Clean will discard ALL local changes and delete every untracked / ignored path.',
        [
            `Folder: ${dir}`,
            '',
            'No scan happens first — the terminal shows exactly what gets discarded.',
            'This cannot be undone.',
        ],
        'Reset & Clean');
    if (!go) {
        vscode.window.setStatusBarMessage('Git Reset & Clean cancelled — nothing was changed', 5000);
        return;
    }

    const lines = ['git reset --hard'];
    if (sub) {
        lines.push('git submodule foreach --recursive git reset --hard');
        lines.push('git submodule foreach --recursive git clean -ffdx');
    }
    lines.push('git clean -ffdx');
    lines.push('git status --porcelain --ignored');
    runInTerminal('BIOS Git', dir, lines);
    vscode.window.setStatusBarMessage(
        `Git Reset & Clean: ${lines.length} command(s) running in terminal "BIOS Git"`, 8000);
}
