import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { namedFolders, projectFiles, projectName, ProjectSettings } from './project';
import type { SearchResults } from './implementationResults';

// ---------------------------------------------------------------------------
// "What is this Config / Option worth, and where does that number live?"
//
// A .def file says what the project *wants*; the build turns that into numbers.
// For Phoenix SCT trees the interesting artefacts are all under Build:
//
//   Build/<platform>/<project>/<target>_<toolchain>/SCT/<Name>.h
//       The generated header of exactly one .def file. `Option LENOVO_OKRCONFIG, 0`
//       becomes `#define OPTION_LENOVO_OKRCONFIG 0` here — this is the file to jump to.
//   Build/.../Project.h        every define of the whole build, aggregated
//   Build/.../Config.env       the same values as build variables (OPTION_X = FALSE)
//   Build/.../Project.env      the same, prefixed with DEFINE
//   Build/.../Project.json     the same as JSON
//
// Without a configured project, retain the original search: the header of the .def you are
// editing, then any other generated header, then the aggregate files. The first
// pass that finds anything wins, so the common case is a single click.
// ---------------------------------------------------------------------------

type Kind = 'header' | 'env' | 'json' | 'src';

interface Hit {
    file: string;
    line: number;          // 0-based
    name: string;          // as spelled in that file, e.g. OPTION_LENOVO_OKRCONFIG
    value: string;
    build: string;         // "MTL3/RELEASE_CLANGPDB", empty for source hits
}

const HEADER_RE = /^\s*#\s*define\s+([A-Za-z_]\w*)\s+(.*?)\s*$/;
const ENV_RE = /^\s*(?:(?:DEFINE|SET|export)\s+)?([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/i;
const JSON_RE = /^\s*"([A-Za-z_]\w*)"\s*:\s*(.+?)\s*,?\s*$/;
const DEF_RE = /^\s*(?:\/\/\s*)?(?:Config|Option|Set)\s+([A-Za-z_]\w*)\s*[,=]?\s*(.*)$/i;

const KINDS: Record<Kind, RegExp> = { header: HEADER_RE, env: ENV_RE, json: JSON_RE, src: DEF_RE };

/* Option / Config / Set are only prefixes the build glues on: `Config ACPI_OEM_ID`
   lands in the build as CONFIG_ACPI_OEM_ID, `Option X` as OPTION_X, `Set P` as SET_P.
   A file may also carry the bare name, so the empty prefix is in the list too. */
const PREFIXES = ['CONFIG_', 'OPTION_', 'SET_', 'PCD_'];

function stripPrefix(name: string): string {
    const up = name.toUpperCase();
    for (const p of PREFIXES) if (up.startsWith(p)) return up.slice(p.length);
    return up;
}

/** "CONFIG_ACPI_OEM_ID" / "config_acpi_oem_id" / "\"NEC\"" → "ACPI_OEM_ID" */
function normToken(raw: string): string {
    return stripPrefix(String(raw || '').trim().replace(/^["'`]|["'`]$/g, '').toUpperCase());
}

function matchesToken(token: string, name: string): boolean {
    const n = name.toUpperCase();
    const t = token.toUpperCase();
    return n === t || PREFIXES.some(p => n === p + t);
}

/** Cut a `// comment` that is not inside a quoted string — `"NEC   "  // OEM ID` keeps its quotes */
function stripComment(s: string): string {
    let q = '';
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (q) {
            if (c === '\\') { i++; continue; }
            if (c === q) q = '';
        } else if (c === '"' || c === "'") q = c;
        else if (c === '/' && s[i + 1] === '/') return s.slice(0, i);
    }
    return s;
}

function cleanValue(v: string): string {
    return stripComment(String(v || '')).trim().replace(/,$/, '').trim();
}

function isDir(p: string): boolean {
    try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

function isFile(p: string): boolean {
    try { return fs.statSync(p).isFile(); } catch { return false; }
}

function listDir(dir: string, ext: string): string[] {
    try {
        return fs.readdirSync(dir, { withFileTypes: true })
            .filter(e => e.isFile() && e.name.toLowerCase().endsWith(ext))
            .map(e => e.name)
            .sort();
    } catch { return []; }
}

/** First line in the file that gives this token a value, or null */
function hitIn(file: string, token: string, kind: Kind): Hit | null {
    if (!isFile(file)) return null;
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
    // Cheap pre-check: most of the 146 headers in SCT contain none of this token
    if (raw.toUpperCase().indexOf(token.toUpperCase()) < 0) return null;

    const re = KINDS[kind];
    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const m = re.exec(lines[i]);
        if (!m || !matchesToken(token, m[1])) continue;
        if (kind === 'header' && /^\s*#\s*undef\b/.test(lines[i])) continue;   // #undef right above every #define
        return { file, line: i, name: m[1], value: cleanValue(m[2]), build: '' };
    }
    return null;
}

// --- where the build lives -------------------------------------------------

function buildRoots(): string[] {
    const out: string[] = [];
    const push = (p: string) => {
        if (!p || !isDir(p)) return;
        const key = p.toLowerCase();
        if (!out.some(x => x.toLowerCase() === key)) out.push(p);
    };

    const configured = vscode.workspace.getConfiguration('biosBuddy').get<string>('buildRoot', '').trim();
    if (configured) {
        const base = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '';
        push(path.isAbsolute(configured) ? configured : path.join(base, configured));
    }
    for (const f of vscode.workspace.workspaceFolders ?? []) push(path.join(f.uri.fsPath, 'Build'));
    return out;
}

/** Every folder that actually holds build output: the one with Config.env / Project.h */
function buildDirs(root: string): Array<{ dir: string; label: string }> {
    const out: Array<{ dir: string; label: string }> = [];
    const walk = (dir: string, depth: number) => {
        if (depth > 5 || out.length >= 24) return;
        let entries: fs.Dirent[] = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        const names = new Set(entries.map(e => e.name.toLowerCase()));
        if (names.has('config.env') || names.has('project.h')) {
            out.push({ dir, label: path.relative(root, dir).split(path.sep).join('/') });
            return;                                    // this is a target folder; X64/LOG below it are huge
        }
        for (const e of entries) {
            if (!e.isDirectory() || e.name.startsWith('.')) continue;
            walk(path.join(dir, e.name), depth + 1);
        }
    };
    walk(root, 0);
    return out;
}

// --- the search itself -----------------------------------------------------

function searchBuild(token: string, defBase: string): Hit[] {
    const roots = buildRoots();
    if (!roots.length) return [];

    const dirs: Array<{ dir: string; label: string }> = [];
    for (const r of roots) dirs.push(...buildDirs(r));

    const tag = (h: Hit | null, label: string): Hit | null => (h ? { ...h, build: label } : null);

    // pass 1 — the generated header of this very .def file
    const own: Hit[] = [];
    if (defBase) {
        for (const d of dirs) {
            const h = tag(hitIn(path.join(d.dir, 'SCT', defBase + '.h'), token, 'header'), d.label);
            if (h) own.push(h);
        }
        if (own.length) return own;
    }

    // pass 2 — any other generated header: the option belongs to a different .def
    const headers: Hit[] = [];
    for (const d of dirs) {
        const sct = path.join(d.dir, 'SCT');
        for (const f of listDir(sct, '.h')) {
            if (defBase && f.toLowerCase() === (defBase + '.h').toLowerCase()) continue;
            const h = tag(hitIn(path.join(sct, f), token, 'header'), d.label);
            if (h) headers.push(h);
        }
    }
    if (headers.length) return headers;

    // pass 3 — the aggregate header, then the build variables
    const agg: Hit[] = [];
    for (const d of dirs) {
        const h = tag(hitIn(path.join(d.dir, 'Project.h'), token, 'header'), d.label);
        if (h) agg.push(h);
    }
    if (agg.length) return agg;

    const env: Hit[] = [];
    for (const d of dirs) {
        for (const name of ['Config.env', 'Project.env']) {
            const h = tag(hitIn(path.join(d.dir, name), token, 'env'), d.label);
            if (h) env.push(h);
        }
    }
    if (env.length) return env;

    // pass 4 — JSON copy of the same values
    const js: Hit[] = [];
    for (const d of dirs) {
        const h = tag(hitIn(path.join(d.dir, 'Project.json'), token, 'json'), d.label);
        if (h) js.push(h);
    }
    return js;
}

/** Last resort: the .def / .sdl files themselves — finds a commented-out or not-yet-built option */
async function searchSources(token: string, current?: vscode.Uri): Promise<Hit[]> {
    const pool: string[] = [];
    const add = (p: string) => { if (p && !pool.some(x => x.toLowerCase() === p.toLowerCase())) pool.push(p); };
    if (current && /\.(def|sdl)$/i.test(current.fsPath)) add(current.fsPath);

    const found = await vscode.workspace.findFiles('**/*.{def,sdl}', '**/{node_modules,.svn,.git,out,release}/**', 300);
    for (const u of found) add(u.fsPath);

    const hits: Hit[] = [];
    const skip = current ? current.fsPath.toLowerCase() : '';
    for (const fp of pool) {
        if (skip && fp.toLowerCase() === skip) continue;   // the file you are already looking at is no help
        const h = hitIn(fp, token, 'src');
        if (h) hits.push(h);
    }
    return hits;
}

// Project lookups keep the namespace. Option_FOO must not match Config FOO.
const PROJECT_DEF = /^\s*(Config|Option|Set)\s+([A-Za-z_]\w*)\b\s*(?:[,=]\s*)?(.*?)\s*$/i;

function projectHits(file:string, text:string, word:string, prefix:string, build:string):Hit[] {
    const hits:Hit[]=[];
    if (!text.toUpperCase().includes(word)) return hits;
    // Preserve line numbers and quoted strings while ignoring commented definitions.
    const lines=text.replace(/"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)/g,
        part=>part.startsWith('/') ? part.replace(/[^\r\n]/g,' ') : part).split(/\r?\n/);
    for (let line=0;line<lines.length;line++) {
        const input=lines[line];
        const env=build && (ENV_RE.exec(input) ?? HEADER_RE.exec(input));
        if (env) {
            const key=env[1].toUpperCase();
            if (prefix ? key===word || key===prefix+word : matchesToken(word,key))
                hits.push({file,line,name:env[1],value:cleanValue(env[2]),build});
            continue;
        }
        const def=PROJECT_DEF.exec(input);
        if (!def || def[2].toUpperCase()!==word) continue;
        if (prefix && prefix!=='PCD_' && prefix!==def[1].toUpperCase()+'_') continue;
        hits.push({file,line,name:def[1]+' '+def[2],value:cleanValue(def[3]),build});
    }
    return hits;
}

async function lookupProject(project:ProjectSettings, results:SearchResults, id:number,
    name:string, word:string, prefix:string, sourceOnly=false):Promise<void> {
    const root=vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!root) {
        void vscode.window.showWarningMessage('BIOS Buddy: Open a workspace folder to look up project values.');
        return;
    }
    const found=await vscode.window.withProgress({
        location:vscode.ProgressLocation.Notification, title:'BIOS Buddy: Finding '+word+' in '+name, cancellable:true,
    },async (_progress,cancel)=>{
        const buildRoot=path.join(root,'Build');
        const envFiles=sourceOnly ? [] : await projectFiles(await namedFolders(buildRoot,name),/^Config\.env$/i,cancel);
        if (cancel.isCancellationRequested) return;
        const fromBuild=envFiles.length>0;
        const folder=fromBuild ? buildRoot : await project.currentFolder();
        if (!folder) return {hits:[],fromBuild,missing:true};
        const files=fromBuild ? envFiles : await projectFiles([folder],/\.def$/i,cancel);
        const buffers=new Map(vscode.workspace.textDocuments.map(d=>[d.uri.toString(),d]));
        const hits:Hit[]=[];
        for (let i=0;i<files.length;i+=12) {
            if (cancel.isCancellationRequested) return;
            const batch=await Promise.all(files.slice(i,i+12).map(async file=>{
                const buffer=buffers.get(vscode.Uri.file(file).toString());
                const text=buffer ? buffer.getText() : await fs.promises.readFile(file,'utf8');
                const build=fromBuild ? path.relative(buildRoot,path.dirname(file)).split(path.sep).join('/') : '';
                return projectHits(file,text,word,prefix,build);
            }));
            for (const group of batch) hits.push(...group);
        }
        if (!cancel.isCancellationRequested) return {hits,fromBuild,missing:false};
    });
    if (!found || projectName()!==name || root!==vscode.workspace.workspaceFolders?.[0]?.uri.fsPath) return;
    const {hits,fromBuild,missing}=found;
    const scope=fromBuild ? 'Config.env' : 'project .def files';
    const message=missing ? 'No unique project folder for '+name+'. Open Project & Comment Settings to choose one.'
        : hits.length ? name+' · '+scope : word+' was not found in '+scope+' for '+name+'.';
    const items=hits.map(hit=>({
        label:'$(symbol-constant) '+(hit.value || '(empty)'),
        description:path.basename(hit.file)+':'+(hit.line+1)+' · '+path.relative(root,path.dirname(hit.file)),
        detail:hit.name+' = '+hit.value+'\n'+hit.file+':'+(hit.line+1),
        open:()=>openHit(hit),
    }));
    const fallback=fromBuild ? {
        label:'$(search) Find in Project .def Files',
        open:()=>lookupProject(project,results,results.begin(),name,word,prefix,true),
    } : {label:'$(gear) Project & Comment Settings',open:()=>project.configure()};
    if (await results.showValues(id,prefix+word,items,message,true,fallback) && hits.length===1)
        await openHit(hits[0]);
}

// --- picking the token out of the editor -----------------------------------

function tokenInEditor(ed: vscode.TextEditor): string {
    const doc = ed.document;
    const sel = ed.selection;
    const definition=PROJECT_DEF.exec(doc.lineAt(sel.active.line).text);
    const asToken=(word:string)=>definition && (word===definition[1] || word===definition[2])
        ? definition[1]+'_'+definition[2] : word;
    if (!sel.isEmpty) {
        const picked = doc.getText(sel).trim();
        if (/^[A-Za-z_][\w]*$/.test(picked)) return asToken(picked);
        const def=PROJECT_DEF.exec(picked);
        if (def) return def[1]+'_'+def[2];
    }
    const WORD = /[A-Za-z_][A-Za-z0-9_]*/;
    const at = (ch: number) => new vscode.Position(sel.active.line, Math.max(0, ch));
    const range = doc.getWordRangeAtPosition(sel.active, WORD)
        ?? doc.getWordRangeAtPosition(at(sel.active.character - 1), WORD)     // cursor parked on the comma
        ?? doc.getWordRangeAtPosition(at(sel.active.character + 1), WORD);
    if (range) return asToken(doc.getText(range));
    if (definition) return asToken(definition[2]);

    // Last resort: first identifier after the Config / Option / Set keyword, never the keyword itself
    const body = doc.lineAt(sel.active.line).text.replace(/^\s*(?:\/\/\s*)?(?:Config|Option|Set)\b\s*/i, '');
    const m = /[A-Za-z_][A-Za-z0-9_]{2,}/.exec(body);
    return m ? m[0] : '';
}

/** Right-click on a .def in the Explorer: list what it defines, then look that one up */
async function pickFromDef(uri: vscode.Uri): Promise<string> {
    let raw = '';
    try { raw = fs.readFileSync(uri.fsPath, 'utf8'); } catch { return ''; }
    const lines = raw.split(/\r?\n/);
    const items: Array<vscode.QuickPickItem & { token: string }> = [];
    const seen = new Set<string>();
    for (let i = 0; i < lines.length; i++) {
        const m = /^\s*(\/\/\s*)?(Config|Option|Set)\s+([A-Za-z_]\w*)\s*[,=]?\s*(.*)$/i.exec(lines[i]);
        if (!m) continue;
        const token = m[2]+'_'+m[3];
        if (seen.has(token.toUpperCase())) continue;
        seen.add(token.toUpperCase());
        const value = cleanValue(m[4]);
        items.push({
            label: token+(value ? ' = '+value : ''),
            description: `line ${i + 1}${m[1] ? ' · commented out' : ''}`,
            token,
        });
    }
    if (!items.length) {
        void vscode.window.showWarningMessage(`BIOS Buddy: ${path.basename(uri.fsPath)} has no Config / Option / Set lines.`);
        return '';
    }
    const picked = await vscode.window.showQuickPick(items, {
        title: `Config / Option in ${path.basename(uri.fsPath)}`,
        placeHolder: 'Choose a name to find its value',
        matchOnDescription: true,
    });
    return picked ? picked.token : '';
}

// --- navigation ------------------------------------------------------------

async function openHit(hit: Hit, sourceUri?: vscode.Uri, defBase = ''): Promise<void> {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(hit.file));
    const line = Math.min(hit.line, Math.max(0, doc.lineCount - 1));
    const ed = await vscode.window.showTextDocument(doc, {
        preview: true,                       // keeps tab clutter down; a normal tab next to it is untouched
        viewColumn: vscode.ViewColumn.Active,
    });
    const pos = new vscode.Position(line, 0);
    ed.selection = new vscode.Selection(pos, new vscode.Position(line, doc.lineAt(line).text.length));
    ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    ed.show();

    let note = '';
    const ownHeader = !!defBase && path.basename(hit.file).toLowerCase() === (defBase + '.h').toLowerCase();
    if (ownHeader && sourceUri) {
        // Only meaningful for the header of the .def being edited: other headers are older simply
        // because their own .def has not changed in the last build, which is not "stale".
        try {
            if (fs.statSync(hit.file).mtimeMs < fs.statSync(sourceUri.fsPath).mtimeMs) {
                note = ' · build is older than the .def — rebuild to refresh';
            }
        } catch { /* stat is a nicety, never a blocker */ }
    }
    const where = (hit.build ? hit.build + '/' : '') + path.basename(hit.file) + ':' + (line + 1);
    vscode.window.setStatusBarMessage(`BIOS Buddy: ${hit.name} = ${hit.value || '(empty)'}  ·  ${where}${note}`, 8000);
}

function describe(hit: Hit): vscode.QuickPickItem {
    const base = path.basename(hit.file);
    return {
        label: `${hit.name} = ${hit.value || '(empty)'}`,
        description: `${hit.build ? hit.build + ' · ' : ''}${base}:${hit.line + 1}`,
        detail: hit.file,
    };
}

// --- entry point -----------------------------------------------------------

export function registerOptionLookup(context: vscode.ExtensionContext, project:ProjectSettings, results:SearchResults): void {
    context.subscriptions.push(
        vscode.commands.registerCommand('biosBuddy.findOptionValue', async (arg?: unknown) => {
            try { await runOptionLookup(project,results,arg); }
            catch (error) { void vscode.window.showErrorMessage('BIOS Buddy: Config/Option lookup failed. '+(error as Error).message); }
        }),
    );
}

/** The original straight lookup: one name in, the build line out */
async function lookupToken(project:ProjectSettings,results:SearchResults,token: string, source?: vscode.Uri): Promise<void> {
    let word = token ? normToken(token) : '';
    if (!word) {
        const typed = await vscode.window.showInputBox({
            title: 'Look up a Config / Option value',
            prompt: 'Name as it appears in the .def file — e.g. LENOVO_OKRCONFIG or ACPI_OEM_ID',
            value: '',
            ignoreFocusOut: true,
        });
        token=(typed ?? '').trim();
        word = normToken(token);
    }
    if (!word) return;

    if (!/^[A-Z0-9_]+$/i.test(word)) {
        void vscode.window.showWarningMessage(`BIOS Buddy: "${token}" does not look like a Config / Option name.`);
        return;
    }

    const id=results.begin();
    const projectId=projectName();
    if (projectId) {
        const prefix=PREFIXES.find(p=>token.toUpperCase().startsWith(p)) ?? '';
        await lookupProject(project,results,id,projectId,word,prefix);
        return;
    }
    const defBase = source && /\.def$/i.test(source.fsPath) ? path.basename(source.fsPath).replace(/\.def$/i, '') : '';
    const hits = searchBuild(word, defBase);
    const retain=(list:Hit[])=>results.showValues(id,word,list.map(hit=>({
        ...describe(hit), open:()=>openHit(hit,source,defBase),
    })),list.length ? undefined : 'No definition found for '+word+'.',false);
    if (hits.length && !await retain(hits)) return;

    if (hits.length === 1) { await openHit(hits[0], source, defBase); return; }

    if (hits.length > 1) {
        const picked = await vscode.window.showQuickPick(hits.map(h => ({ ...describe(h), hit: h })), {
            title: `${word} — ${hits.length} places in the build`,
            placeHolder: 'Pick one to open',
            matchOnDescription: true,
            matchOnDetail: true,
        });
        if (picked) await openHit(picked.hit, source, defBase);
        return;
    }

    // Nothing in the build: the option may be commented out, or the tree has never been built
    const srcHits = await searchSources(word, source);
    if (!await retain(srcHits)) return;
    if (srcHits.length) {
        const picked = await vscode.window.showQuickPick(srcHits.map(h => ({ ...describe(h), hit: h })), {
            title: `${word} is not in the build — found in source instead`,
            placeHolder: 'The build may be stale, or this definition is not compiled in',
            matchOnDescription: true,
            matchOnDetail: true,
        });
        if (picked) await openHit(picked.hit, source, defBase);
        return;
    }

    void vscode.window.showWarningMessage(
        `BIOS Buddy: no definition for "${word}" — checked ${buildRoots().length} Build folder(s). `
        + 'Is the build up to date, and is the name spelled as in the .def file?');
}

async function runOptionLookup(project:ProjectSettings,results:SearchResults,arg?: unknown): Promise<void> {
    const clicked = arg instanceof vscode.Uri ? arg : undefined;
    const editor = vscode.window.activeTextEditor;
    const fromEditor = !!editor && (!clicked || clicked.fsPath.toLowerCase() === editor.document.uri.fsPath.toLowerCase());

    let token = '';
    let source: vscode.Uri | undefined;

    if (fromEditor && editor) {
        source = editor.document.uri;
        token = tokenInEditor(editor);
    }

    // Explorer right-click on a .def: pick a name out of that one file first
    if (!source && clicked && /\.(def|sdl)$/i.test(clicked.fsPath)) {
        const name = await pickFromDef(clicked);
        if (!name) return;
        await lookupToken(project,results,name, clicked);
        return;
    }

    // a name is selected / under the cursor: look up exactly that one, nothing else
    await lookupToken(project,results,token, source);
}

