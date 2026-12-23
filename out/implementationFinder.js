"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerImplementationFinder = registerImplementationFinder;
const vscode = __importStar(require("vscode"));
const implementationSource_1 = require("./implementationSource");
const promises_1 = require("fs/promises");
const implementationScope_1 = require("./implementationScope");
const uefiModules_1 = require("./uefiModules");
const guidMapping_1 = require("./guidMapping");
const implementationTextSearch_1 = require("./implementationTextSearch");
const implementationBuildReport_1 = require("./implementationBuildReport");
const implementationCallback_1 = require("./implementationCallback");
const implementationDefinition_1 = require("./implementationDefinition");
const implementationResults_1 = require("./implementationResults");
const implementationEmbedded_1 = require("./implementationEmbedded");
const implementationVariant_1 = require("./implementationVariant");
const implementationInitializer_1 = require("./implementationInitializer");
const implementationPrivateInit_1 = require("./implementationPrivateInit");
const implementationNativeTarget_1 = require("./implementationNativeTarget");
const implementationNestedSlot_1 = require("./implementationNestedSlot");
const implementationSystemTable_1 = require("./implementationSystemTable");
const implementationMacroSearch_1 = require("./implementationMacroSearch");
const implementationCore_1 = require("./implementationCore");
const implementationCore_2 = require("./implementationCore");
const COMMAND = 'biosBuddy.findActualImplementation';
const SOURCES = '**/*.{c,h,cc,cpp,hpp,inc,inl,C,H}';
const OMIT = '**/{.git,.svn,node_modules,Build,build,out}/**';
const MAX_MATCHES = 1600;
// Driver Binding has more providers than we can afford language-server
// round trips. Keep checking local bodies and INF sources past that budget.
const MAX_BINDINGS = 256;
const MAX_BINDING_QUERIES = 80;
const MAX_CACHED_SEARCHES = 128;
const MAX_CACHED_PATHS = 16000;
const MAX_LISTED = 32000;
const MAX_SIZE = 2 * 1024 * 1024;
const MAX_SCAN_MS = 10000;
const SERVICE = Object.assign(Object.create(null), {
    EFI_BOOT_SERVICES: { phase: 'DXE', role: 'DXE_CORE' },
    EFI_RUNTIME_SERVICES: { phase: 'DXE' }, // Installed by drivers, not restricted to DXE_CORE.
    EFI_PEI_SERVICES: { phase: 'PEI', role: 'PEI_CORE' },
    EFI_SMM_SYSTEM_TABLE2: { phase: 'SMM', role: 'SMM_CORE' },
    EFI_MM_SYSTEM_TABLE: { phase: 'SMM', role: 'MM_CORE_STANDALONE' },
});
async function definitions(uri, at) {
    try {
        return await vscode.commands.executeCommand('vscode.executeDefinitionProvider', uri, at) ?? [];
    }
    catch {
        return [];
    }
}
function location(def) {
    return 'targetUri' in def
        ? new vscode.Location(def.targetUri, def.targetSelectionRange ?? def.targetRange)
        : def;
}
async function source(uri) {
    try {
        const open = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
        if (open)
            return open.getText().length <= MAX_SIZE ? open : undefined;
        if ((await vscode.workspace.fs.stat(uri)).size <= MAX_SIZE)
            return await vscode.workspace.openTextDocument(uri);
    }
    catch {
        // Files can disappear during a search.
    }
    return undefined;
}
async function searchNative(query) {
    await vscode.commands.executeCommand('workbench.action.findInFiles', {
        query, filesToInclude: '**/*.{c,h,cc,cpp,hpp,inc,inl,C,H,inf,dec}', isRegex: false,
        matchWholeWord: true, isCaseSensitive: true, triggerSearch: true, showIncludesExcludes: true,
    });
}
async function jump(file, at) {
    await vscode.window.showTextDocument(file, { selection: new vscode.Range(at, at) });
}
async function scopedFiles(token) {
    return vscode.workspace.findFiles(SOURCES, OMIT, MAX_LISTED, token);
}
function identifierPattern(words) {
    // Only parsed C identifiers reach this path. Match ripgrep's whole-word semantics.
    return new RegExp('\\b(?:' + words.join('|') + ')\\b');
}
function mayRegister(text) {
    return /[Ii]nstall(?:MultipleProtocolInterfaces|ProtocolInterface|Ppi)/.test(text);
}
function rememberFiles(cache, key, files) {
    if (files.length > MAX_MATCHES)
        return;
    // One Protocol call can touch several keys (handle, table type, GUID,
    // provider). Bound both the number of searches and their combined size.
    cache.files.delete(key);
    let count = files.length;
    for (const list of cache.files.values())
        count += list.length;
    for (const [old, list] of cache.files) {
        if (cache.files.size < MAX_CACHED_SEARCHES && count <= MAX_CACHED_PATHS)
            break;
        cache.files.delete(old);
        count -= list.length;
    }
    cache.files.set(key, files);
}
function searchCache(ctx) {
    let current;
    let expires = 0;
    let watching = false;
    // Detach the entire snapshot. An older in-flight query can only populate
    // its own snapshot after an edit, never the new one.
    const invalidate = () => { current = undefined; };
    const relevant = (uri) => /\.(?:c|h|cc|cpp|hpp|inc|inl|inf|dec)$/i.test(uri.path);
    return () => {
        if (!watching && vscode.workspace.createFileSystemWatcher) {
            const watcher = vscode.workspace.createFileSystemWatcher('**/*.{c,h,cc,cpp,hpp,inc,inl,C,H,inf,INF,dec,DEC}');
            ctx.subscriptions.push(watcher, watcher.onDidCreate(invalidate), watcher.onDidChange(invalidate), watcher.onDidDelete(invalidate), vscode.workspace.onDidChangeWorkspaceFolders(invalidate), vscode.workspace.onDidGrantWorkspaceTrust(invalidate), vscode.workspace.onDidChangeConfiguration(e => {
                if (e.affectsConfiguration('files.exclude') || e.affectsConfiguration('search.exclude'))
                    invalidate();
            }), vscode.workspace.onDidChangeTextDocument(e => {
                if (e.contentChanges.length && relevant(e.document.uri))
                    invalidate();
            }), vscode.workspace.onDidCloseTextDocument(d => { if (d.isDirty && relevant(d.uri))
                invalidate(); }));
            watching = true;
        }
        // Bound staleness even if the build directory is excluded from watchers.
        if (!current || !watching || Date.now() >= expires) {
            current = { files: new Map(), moduleDirs: new uefiModules_1.ModuleDirectoryCache() };
            expires = Date.now() + 60000;
        }
        return current;
    };
}
function candidateSearch(token, cache) {
    const roots = vscode.workspace.workspaceFolders ?? [];
    const local = roots.length > 0 && roots.every(r => r.uri.scheme === 'file') && vscode.workspace.isTrusted;
    let binary;
    let listed;
    const running = new Map();
    const normalized = (u) => process.platform === 'win32' ? u.toString().toLowerCase() : u.toString();
    const exclusions = (uri) => {
        const excludes = ['**/{.git,.svn,node_modules,Build,build,out}/**'];
        for (const section of ['files', 'search']) {
            const config = vscode.workspace.getConfiguration(section, uri).get('exclude', {});
            for (const [glob, value] of Object.entries(config))
                if (value === true)
                    excludes.push(glob);
        }
        return excludes;
    };
    // Build exact term-to-file slices together, with the same invalidation
    // and open-buffer overlay as independent symbol searches.
    const prime = async (words) => {
        const terms = [...new Set(words)].filter(term => !cache.files.has(term) && !running.has(term));
        if (!local || terms.length < 2 || terms.length > 8 || token.isCancellationRequested)
            return;
        const rg = await (binary ?? (binary = (0, implementationTextSearch_1.bundledRipgrep)(vscode.env?.appRoot)));
        if (!rg || token.isCancellationRequested)
            return;
        const controller = new AbortController();
        const subscription = token.onCancellationRequested?.(() => controller.abort());
        try {
            const matches = await Promise.all(roots.map(root => (0, implementationTextSearch_1.searchSourceFilesByTerm)(rg, root.uri.fsPath, terms, exclusions(root.uri), controller.signal)));
            if (token.isCancellationRequested || !matches.every(m => m !== undefined))
                return;
            for (const term of terms) {
                // Never use a partial result, including a missing map entry.
                if (matches.every(m => m.has(term)))
                    rememberFiles(cache, term, matches.flatMap(m => m.get(term).map(f => vscode.Uri.file(f))));
            }
        }
        catch { /* Keep independent searches as the fallback. */ }
        finally {
            subscription?.dispose();
        }
    };
    const query = (words, metadata = false, scope) => {
        const terms = [...new Set(words)].sort();
        const baseKey = metadata ? '#definitions' : terms.join(' ');
        const restricted = scope && new Set(scope.map(normalized));
        const key = restricted ? baseKey + '\n' + [...restricted].sort().join('\n') : baseKey;
        if (!running.has(key))
            running.set(key, (async () => {
                const withBuffers = (disk) => {
                    const files = new Map(disk.filter(uri => !restricted || restricted.has(normalized(uri))).map(uri => [uri.toString(), uri]));
                    const pattern = metadata ? null : identifierPattern(terms);
                    for (const d of vscode.workspace.textDocuments) {
                        if (files.has(d.uri.toString()) || restricted && !restricted.has(normalized(d.uri)))
                            continue;
                        if (/\.(?:c|h|cc|cpp|hpp|inc|inl|dec)$/i.test(d.uri.path) && vscode.workspace.getWorkspaceFolder(d.uri) &&
                            (!pattern || pattern.test(d.getText())))
                            files.set(d.uri.toString(), d.uri);
                    }
                    return { files: [...files.values()], capped: false, indexed: true };
                };
                const cached = local && (cache.files.get(key) ?? (restricted ? cache.files.get(baseKey) : undefined));
                if (cached) {
                    if (cache.files.has(key)) {
                        cache.files.delete(key);
                        cache.files.set(key, cached);
                    }
                    return withBuffers(cached);
                }
                // Header lookup has often searched each alias separately already.
                // The union is complete only when every individual scan succeeded.
                if (local && !metadata && terms.length > 1 && terms.every(term => cache.files.has(term))) {
                    return withBuffers(terms.flatMap(term => cache.files.get(term)));
                }
                const rg = local && await (binary ?? (binary = (0, implementationTextSearch_1.bundledRipgrep)(vscode.env?.appRoot)));
                if (rg && !token.isCancellationRequested) {
                    const controller = new AbortController();
                    const subscription = token.onCancellationRequested?.(() => controller.abort());
                    try {
                        const matches = await Promise.all(roots.map(async (root) => {
                            const paths = scope?.filter(u => vscode.workspace.getWorkspaceFolder(u)?.uri.toString() === root.uri.toString())
                                .map(u => u.fsPath);
                            return (0, implementationTextSearch_1.searchSourceFiles)(rg, root.uri.fsPath, terms, exclusions(root.uri), controller.signal, metadata, paths);
                        }));
                        if (matches.every(m => m !== undefined)) {
                            const disk = matches.flatMap(m => m.map(file => vscode.Uri.file(file)));
                            if (!metadata && !token.isCancellationRequested)
                                rememberFiles(cache, key, disk);
                            return withBuffers(disk);
                        }
                    }
                    catch {
                        // The editor bundle or configuration may differ; use the portable scanner.
                    }
                    finally {
                        subscription?.dispose();
                    }
                }
                if (token.isCancellationRequested)
                    return { files: [], capped: true };
                if (restricted) {
                    const fallback = await query(words, metadata);
                    return { ...fallback, files: fallback.files.filter(u => restricted.has(normalized(u))) };
                }
                const files = metadata ? await vscode.workspace.findFiles('**/*.{c,h,C,H,cpp,hpp,inc,dec,DEC}', OMIT, MAX_LISTED, token)
                    : await (listed ?? (listed = scopedFiles(token)));
                return { files, capped: files.length >= MAX_LISTED };
            })());
        return running.get(key);
    };
    return Object.assign(query, { prime });
}
// Load only declaration candidates. Generated GUIDs are metadata, never providers.
async function loadGuids(candidates, token, cache, hints) {
    const db = new guidMapping_1.GuidMap();
    const generatedFiles = async () => {
        try {
            return await vscode.workspace.findFiles('**/AutoGen.c', '**/{.git,.svn,node_modules}/**', 2048, token);
        }
        catch {
            return [];
        }
    };
    // The first scan can collect the caller's type and GUID at the same time.
    // If the GUID has additional aliases, those still get a full symbol search.
    const [found, generated] = await Promise.all([candidates(hints, true), generatedFiles()]);
    const keywords = found.indexed ? hints.map(word => ({ word, pattern: identifierPattern([word]), files: [] })) : [];
    const files = new Map(found.files.map(u => [u.toString(), u]));
    for (const u of generated)
        if (/(?:^|[\\/])AutoGen\.c$/i.test(u.toString()))
            files.set(u.toString(), u);
    const opened = new Map(vscode.workspace.textDocuments.map(d => [d.uri.toString(), d]));
    const list = [...files.values()].sort((a, b) => Number(/\.dec$/i.test(b.toString())) - Number(/\.dec$/i.test(a.toString())));
    const deadline = Date.now() + MAX_SCAN_MS;
    for (let i = 0; i < list.length; i += 16) {
        if (token.isCancellationRequested || Date.now() >= deadline) {
            found.capped = true;
            break;
        }
        await Promise.all(list.slice(i, i + 16).map(async (file) => {
            try {
                const doc = opened.get(file.toString());
                let text;
                if (doc)
                    text = doc.getText();
                else if (file.scheme === 'file' && vscode.workspace.isTrusted) {
                    // Local metadata never needs a VS Code document or a round trip to the editor.
                    const info = await (0, promises_1.stat)(file.fsPath);
                    if (!info.isFile() || info.size > MAX_SIZE)
                        return;
                    text = await (0, promises_1.readFile)(file.fsPath, 'utf8');
                }
                else {
                    if ((await vscode.workspace.fs.stat(file)).size > MAX_SIZE)
                        return;
                    text = Buffer.from(await vscode.workspace.fs.readFile(file)).toString('utf8');
                }
                if (text.length > MAX_SIZE)
                    return;
                if (keywords.length && !/(?:\.dec|[\\/]AutoGen\.c)$/i.test(file.path)) {
                    for (const entry of keywords)
                        if (entry.pattern.test(text))
                            entry.files.push(file);
                }
                if (/guid|#\s*define|\[(?:ppis|protocols)/i.test(text))
                    db.add(file, text);
            }
            catch {
                found.capped = true;
            }
        }));
    }
    // A fixed AutoGen listing limit does not truncate the source-file pass.
    // Keep its warning on every use. Never cache a timed-out or cancelled pass.
    const result = { db, capped: found.capped || generated.length >= 2048 };
    if (!found.capped && !token.isCancellationRequested) {
        for (const entry of keywords)
            rememberFiles(cache, entry.word, entry.files);
        cache.guids = result;
    }
    return result;
}
// Limit actual semantic matches and time, not how many alphabetically early names we can see.
async function scan(files, needles, token, fn, indexed = false, relevant, prefilter = false) {
    const deadline = Date.now() + MAX_SCAN_MS;
    const pattern = identifierPattern(needles);
    const matchesSource = (text) => pattern.test(text) && (!relevant || relevant(text));
    const opened = new Map(vscode.workspace.textDocuments.map(d => [d.uri.toString(), d]));
    let matches = 0;
    let skipped = false;
    let i = 0;
    for (; i < files.length && matches < MAX_MATCHES && Date.now() < deadline && !token.isCancellationRequested; i += 24) {
        await Promise.all(files.slice(i, i + 24).map(async (file) => {
            if (token.isCancellationRequested)
                return;
            try {
                let doc = opened.get(file.toString());
                if (!doc) {
                    // Negative candidates never need an editor RPC on a trusted local
                    // workspace. Check open buffers above first so unsaved edits win.
                    const direct = file.scheme === 'file' && vscode.workspace.isTrusted;
                    const info = direct ? await (0, promises_1.stat)(file.fsPath) : await vscode.workspace.fs.stat(file);
                    if (info.size > MAX_SIZE) {
                        skipped = true;
                        return;
                    }
                    const encoding = direct && vscode.workspace.getConfiguration?.('files', file).get('encoding', 'utf8');
                    if (direct && (encoding === 'utf8' || encoding === 'utf8bom')) {
                        const bytes = await (0, promises_1.readFile)(file.fsPath);
                        if (bytes.length > MAX_SIZE) {
                            skipped = true;
                            return;
                        }
                        doc = (0, implementationSource_1.utf8SearchDocument)(file, bytes);
                    }
                    if (!doc && (!indexed || (relevant && (prefilter || files.length > 100)))) {
                        const data = direct ? await (0, promises_1.readFile)(file.fsPath, 'utf8')
                            : Buffer.from(await vscode.workspace.fs.readFile(file)).toString('utf8');
                        if (!matchesSource(data) || token.isCancellationRequested)
                            return;
                    }
                    doc = vscode.workspace.textDocuments.find(open => open.uri.toString() === file.toString()) ??
                        doc ?? await vscode.workspace.openTextDocument(file);
                }
                const text = doc.getText();
                if (text.length > MAX_SIZE) {
                    skipped = true;
                    return;
                }
                if (matchesSource(text)) {
                    if (matches >= MAX_MATCHES) {
                        skipped = true;
                        return;
                    }
                    matches++;
                    await fn(doc);
                }
            }
            catch {
                skipped = true;
            }
        }));
    }
    return skipped || i < files.length;
}
// Only consult declarations visible through this file's includes. EDK II
// callers commonly include a local header that imports a library's globals.
async function declaredInterface(doc, key, scanFor, read) {
    const headers = new Set();
    const locals = new Set();
    const collect = (text, direct) => {
        const masked = (0, implementationCore_2.code)(text);
        for (const match of masked.matchAll(/^[ \t]*#\s*include\b/gm)) {
            const path = /^[ \t]*([<"])([\w./\\-]+)[>"]/.exec(text.slice(match.index + match[0].length));
            if (!path)
                continue;
            const name = path[2].replace(/\\/g, '/').toLowerCase();
            headers.add(name);
            if (direct && path[1] === '"' && !/[\\/]/.test(path[2]))
                locals.add(path[2]);
        }
    };
    const local = read(doc.getText());
    if (local)
        return local;
    collect(doc.getText(), true);
    if (!headers.size)
        return;
    const normalize = (u) => (u.path ?? u.toString()).replace(/\\/g, '/').toLowerCase();
    const directory = normalize(doc.uri).replace(/[^/]*$/, '');
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.toString();
    for (const file of [...locals].slice(0, 12)) {
        const header = vscode.workspace.textDocuments.find(d => normalize(d.uri) === directory + file.toLowerCase()) ??
            (doc.uri.scheme && await source(vscode.Uri.joinPath(doc.uri, '..', file)));
        if (header)
            collect(header.getText(), false);
    }
    const types = new Set();
    await scanFor([key], key, d => {
        const type = read(d.getText());
        if (type)
            types.add(type);
    }, uri => {
        if (folder && vscode.workspace.getWorkspaceFolder(uri)?.uri.toString() !== folder)
            return false;
        const path = normalize(uri);
        return [...headers].some(h => h.includes('/') ? path.endsWith('/' + h) || path === h : path === directory + h);
    });
    return types.size === 1 ? [...types][0] : undefined;
}
// Walk from the selected declaration to its actual table, then require a matching
// installation. Nearby GUID macros and similar spellings are not evidence.
async function reverseTables(doc, at, name, member, modules, scanFor, token) {
    const text = doc.getText();
    const isType = !!member || /(?:^|_)(?:PPI|PROTOCOL)(?:_|$)/i.test(name) ||
        [...(0, implementationCore_2.layouts)(text, name)].length > 0;
    const local = isType ? [] : (0, implementationCore_2.protocolTables)(text, undefined, false);
    const instance = local.some(t => t.instance === name);
    const body = !isType && !instance && (0, implementationCore_2.findCBodies)(text, name).some(pos => pos === at);
    const selectedSlot = local.some(t => t.slots.some(s => s.offset === at && s.name === name));
    if (!isType && !instance && !body && !selectedSlot)
        return [];
    const type = member?.type ?? name;
    const base = isType ? (0, implementationCore_2.interfaceAlias)(text, type) : undefined;
    const found = [];
    const inspect = async (d) => {
        const same = d.uri.toString() === doc.uri.toString();
        if (!same && body && (!await modules.link(d.uri, doc.uri) || !(0, implementationCore_2.findCBodies)(text, name, false).length))
            return;
        const source = d.getText();
        let exported;
        for (const table of same && !isType ? local : (0, implementationCore_2.protocolTables)(source, undefined, false)) {
            if (token.isCancellationRequested)
                return;
            if (isType && table.type !== type && table.type !== base)
                continue;
            if (instance && table.instance !== name)
                continue;
            const slot = table.slots.find(s => member ? s.member === name || s.index === member.index :
                s.name === name && (!selectedSlot || s.offset === at));
            if ((member || (!isType && !instance)) && !slot)
                continue;
            const phase = (0, implementationCore_2.isPpiType)(table.type) || (isType && (0, implementationCore_2.isPpiType)(type)) ? 'PEI' : await modules.phase(d.uri);
            if (!await modules.accepts(d.uri, phase))
                continue;
            const visit = (entry) => {
                const add = (kind, guid, installed) => {
                    if (installed !== table.instance || (kind === 'ppi' && phase && phase !== 'PEI'))
                        return;
                    found.push({ doc: entry, instance: installed, guid, kind, tableDoc: d, table,
                        callback: member || (!isType && !instance) ? slot?.name : undefined });
                };
                const code = entry.getText();
                for (const hit of (0, implementationCore_2.findInstalledPpis)(code))
                    add('ppi', hit.guid, hit.instance);
                for (const hit of (0, implementationCore_2.findProtocolRegistrations)(code))
                    add('protocol', hit.guid, (0, implementationCore_2.addressOf)(hit.interfaceText));
            };
            visit(d);
            exported ?? (exported = new Set((0, implementationCore_2.protocolTables)(source, undefined, true).map(t => t.offset)));
            if (!exported.has(table.offset))
                continue;
            const siblings = await modules.siblings(d.uri, phase);
            await scan(siblings, [table.instance], token, visit, false, mayRegister);
        }
    };
    if (instance || selectedSlot)
        await inspect(doc);
    else
        await scanFor(base ? [type, base] : [type], type, inspect, undefined, t => t.includes('=') && t.includes('{'));
    return found;
}
function definitionLocationKey(p) {
    return p.uri.toString() + ':' + p.range.start.line + ':' + p.range.start.character;
}
async function sameCallingSources(modules, caller, body) {
    if (!/\.(?:c|cc|cpp|cxx)$/i.test(body.toString()))
        return false;
    const [a, b, ac, bc] = await Promise.all([
        modules.sourceOwners(caller), modules.sourceOwners(body),
        modules.sourceArchitecture(caller), modules.sourceArchitecture(body),
    ]);
    // A shared source file may be in different INFs or arch-specific sets.
    // Demand the same sole owner, and that every caller arch has this body.
    return a.length === 1 && b.length === 1 && a[0].toString() === b[0].toString() &&
        (!bc.exact || !!ac.exact && [...ac.exact].every(arch => bc.exact.has(arch)));
}
// Only follow a direct return through a verified PEI services pointer. A
// library stub with the same name need not dispatch through a table at all.
function forwardedService(doc, body, name) {
    const text = doc.getText();
    if (!text.includes('EFI_PEI_SERVICES'))
        return;
    const fn = (0, implementationCore_2.functionBodies)(text, new Set([name]), false).find(f => f.offset === body);
    if (!fn)
        return;
    const source = (0, implementationCore_2.code)(text).slice(fn.start, fn.end);
    if (source.includes('#') || (source.match(/\breturn\b/g) ?? []).length !== 1)
        return;
    const call = /\breturn\s*\(\s*\*\s*\w+\s*\)\s*->\s*([A-Za-z_]\w*)\s*\(/.exec(source);
    if (!call)
        return;
    const offset = fn.start + call.index + call[0].lastIndexOf(call[1]);
    if ((0, implementationCore_2.peiServiceDereference)(text, offset))
        return { doc, offset, member: call[1] };
}
async function locate(doc, offset, name, token, cache, forwards) {
    const results = [];
    const push = (d, body, symbol, reason, binding, ppiBinding, resolution) => {
        const hit = { file: d.uri, position: d.positionAt(body), name: symbol, reason, binding, ppiBinding, resolution };
        results.push(hit);
        if (forwards && directCall && !binding && symbol === name) {
            const service = forwardedService(d, body, symbol);
            if (service)
                forwards.set(hit, service);
        }
    };
    const guid = !!(0, guidMapping_1.guidValue)(name) || /^(?:g\w+Guid|\w+_GUID)$/i.test(name) ||
        ((/\.dec$/i.test(doc.uri.toString()) || /\bGUID\b|EFI_GUID|#\s*define/.test(doc.getText())) &&
            [...(0, guidMapping_1.guidDefinitions)(doc.uri, doc.getText())].some(d => d.name === name));
    const text = doc.getText(), at = doc.positionAt(offset);
    const access = (0, implementationCore_2.memberAccess)(text, offset);
    const { indirect, receiver, getter, field } = access;
    let member = guid ? undefined : (0, implementationCore_2.memberAt)(text, offset, name);
    const selectedMember = member;
    const callSyntax = !guid && !indirect && !member && /^\s*\(/.test((0, implementationCore_2.code)(text).slice(offset + name.length));
    const localBodies = callSyntax ? (0, implementationCore_2.findCBodies)(text, name).filter(pos => (0, implementationDefinition_1.sourceBranch)(text, pos) !== 'disabled') : [];
    const directCall = callSyntax && !localBodies.includes(offset);
    // A call to a body in this translation unit does not need workspace discovery
    // or an uncancellable language-server round trip. A click on the body itself
    // is different: keep reverse lookup of the tables that install that callback.
    if (directCall && localBodies.length === 1 && (0, implementationDefinition_1.sourceBranch)(text, localBodies[0]) === 'plain' && !(0, implementationMacroSearch_1.mayDefineMacro)(text, name)) {
        push(doc, localBodies[0], name, 'Function body in current file');
        return { results, query: name, capped: false };
    }
    const pei = indirect && !receiver && !getter && (0, implementationCore_2.peiServiceDereference)(text, offset);
    // Same provider that serves Go to Definition (F12). Use exact location
    // evidence, not a new workspace symbol search for the same declaration.
    const native = new Map();
    const nativeBudget = new implementationDefinition_1.DefinitionBudget();
    const useNative = vscode.workspace.getConfiguration?.('biosBuddy.implementation', doc.uri)
        ?.get('useDefinitionProvider', false) === true;
    const nativeAt = (uri, pos) => {
        if (!useNative)
            return Promise.resolve([]);
        const key = uri.toString() + ':' + pos.line + ':' + pos.character;
        let query = native.get(key);
        if (!query) {
            query = nativeBudget.run(() => definitions(uri, pos), token).then(items => items.length <= 16 ? items.map(location) : []);
            native.set(key, query);
        }
        return query;
    };
    const provider = guid || pei ? [] : await nativeAt(doc.uri, at);
    const nativeHeaders = new Map();
    const nativeMembers = new Map();
    const declaredLibraries = new Set();
    for (const def of provider) {
        const d = await source(def.uri);
        if (!d)
            continue;
        const nativeMember = (0, implementationCore_2.memberAt)(d.getText(), d.offsetAt(def.range.start), name);
        if (nativeMember) {
            nativeMembers.set(nativeMember.type + ':' + nativeMember.index, nativeMember);
            nativeHeaders.set(d.uri.toString(), d);
        }
        const lib = (0, implementationCallback_1.libraryHeaderClass)(d.uri);
        if (lib && (0, implementationCore_2.hasCPrototype)(d.getText(), name))
            declaredLibraries.add(lib);
        // A static definition in another translation unit cannot satisfy this C call.
        const same = d.uri.toString() === doc.uri.toString();
        const header = /\.(?:h|hpp|inc|inl)$/i.test(d.uri.toString());
        if (!indirect) {
            const body = (0, implementationDefinition_1.definitionBodyAt)(d.getText(), name, d.offsetAt(def.range.start), same || header);
            if (body !== undefined)
                push(d, body, name, 'C/C++ definition provider');
        }
        else {
            for (const offset of (0, implementationCore_2.findCBodies)(d.getText(), name, true)) {
                if (d.positionAt(offset).line === def.range.start.line)
                    push(d, offset, name, 'C/C++ definition provider');
            }
        }
    }
    if (!member && nativeMembers.size === 1)
        member = [...nativeMembers.values()][0];
    const verifiedLibraries = new Set(declaredLibraries);
    // A bare same-named definition is not proof of a C function-pointer binding.
    if (indirect && /\.(?:c|h|inc|inl)$/i.test(doc.uri.toString()))
        results.length = 0;
    const origin = getter ? (0, implementationCore_2.getterContext)(doc.getText(), getter) :
        receiver ? (0, implementationCore_2.receiverContext)(doc.getText(), receiver, offset, member?.type) : undefined;
    let inferredType = pei ? 'EFI_PEI_SERVICES' : origin?.type;
    if (!guid && !inferredType && !member && !origin?.guids.length && (0, implementationSystemTable_1.runtimeReceiver)(text, offset, name, access))
        inferredType = 'EFI_RUNTIME_SERVICES';
    if (inferredType && member?.type !== inferredType)
        member = undefined;
    if (!inferredType && !member && indirect && !guid && !getter && !pei && !token.isCancellationRequested) {
        const leaf = /\b([A-Za-z_]\w*)[ \t\r\n]*(?:->|\.)\s*$/.exec((0, implementationCore_2.code)(text).slice(0, offset));
        if (leaf) {
            const types = new Set();
            for (const def of await nativeAt(doc.uri, doc.positionAt(leaf.index))) {
                const target = await source(def.uri);
                if (!target)
                    continue;
                const contents = (0, implementationCore_2.code)(target.getText()), from = target.offsetAt(def.range.start);
                const nameAtTarget = new RegExp('^' + leaf[1] + '\\b').exec(contents.slice(from));
                const tail = contents.slice(from + leaf[1].length);
                if (!nameAtTarget || !/^\s*(?:[;=,)]|\[)/.test(tail))
                    continue;
                const type = /\b([A-Za-z_]\w*)\s*(?:(?:CONST|const|volatile|VOLATILE)\s+)*\*\s*(?:(?:CONST|const|volatile|VOLATILE)\s+)*$/.exec(contents.slice(Math.max(0, from - 360), from))?.[1];
                const handle = /\b([A-Za-z_]\w*_HANDLE)\s+$/.exec(contents.slice(Math.max(0, from - 240), from))?.[1];
                if (!type && !handle)
                    continue;
                const nativeType = type ?? handle;
                if (/^(?:VOID|void|const|CONST)$/i.test(nativeType))
                    continue;
                types.add(nativeType);
                nativeHeaders.set(target.uri.toString(), target);
            }
            if (types.size === 1)
                inferredType = [...types][0];
        }
    }
    // The conventional DXE global can still be resolved in workspaces without a C index.
    if (!inferredType && !member) {
        if (receiver === 'gBS')
            inferredType = 'EFI_BOOT_SERVICES';
        // Require the canonical declaration's library header rather than
        // guessing that a private same-named variable holds an SMM service table.
        if (receiver === 'gSmst' && /^\s*#\s*include\s*<Library\/SmmServicesTableLib\.h>/m.test((0, implementationCore_2.code)(text)))
            inferredType = 'EFI_SMM_SYSTEM_TABLE2';
        if (receiver === 'gMmst' && /^\s*#\s*include\s*<Library\/MmServicesTableLib\.h>/m.test((0, implementationCore_2.code)(text)))
            inferredType = 'EFI_MM_SYSTEM_TABLE';
    }
    const guids = origin?.guids ?? [];
    if (guids.length)
        results.length = 0;
    const modules = new uefiModules_1.ModuleIndex(token, cache.moduleDirs);
    const candidates = candidateSearch(token, cache);
    const includes = new Set(Array.from(text.matchAll(/^[ \t]*#[ \t]*include[ \t]*[<"]([^>"]+)[>"]/gm), m => m[1].split('/').pop()?.toLowerCase()));
    const ranked = (all, hint) => {
        const terms = hint?.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)
            .filter(t => t.length > 2 && !/^(efi|edkii|protocol|lenovo|uefi|interface|private)$/.test(t)) ?? [];
        const rank = (u) => {
            const path = u.toString().toLowerCase();
            const basename = path.split('/').pop();
            const bootService = hint === "EFI_BOOT_SERVICES" && /(?:uefispec\.h|dxemain\.c)$/i.test(path);
            return (includes.has(basename) ? 100 : 0) + (bootService ? 90 : 0) + terms.reduce((n, term) => n + (basename?.includes(term) ? 12 : path.includes(term) ? 3 : 0), 0);
        };
        return all.map(uri => ({ uri, score: rank(uri) })).sort((a, b) => b.score - a.score).map(x => x.uri);
    };
    let capped = false;
    let mapping;
    const guidMap = () => mapping ?? (mapping = (async () => {
        const hints = [guid ? name : guids[0], inferredType].filter((s) => !!s && /^[A-Za-z_]\w*$/.test(s));
        const result = cache.guids ?? await loadGuids(candidates, token, cache, hints);
        capped || (capped = result.capped);
        return result.db;
    })());
    const addDefinitions = (group) => {
        for (const def of group.definitions) {
            results.push({ file: def.file, position: new vscode.Position(def.line, def.column), name: def.name, reference: 'GUID definition',
                reason: group.ambiguous ? 'Conflicting GUID definitions. Check the platform configuration.' : group.value ?? def.target });
        }
    };
    const scanFor = async (needles, rankBy, fn, filter, relevant, prefilter = false, scope) => {
        const candidatesFound = await candidates(needles, false, scope);
        const ordered = ranked(filter ? candidatesFound.files.filter(filter) : candidatesFound.files, rankBy);
        const incomplete = await scan(ordered, needles, token, fn, candidatesFound.indexed, relevant, prefilter);
        capped || (capped = incomplete || candidatesFound.capped);
    };
    if (!inferredType && !member && !guid) {
        if (field) {
            const owner = (0, implementationCore_2.receiverContext)(text, field.owner, offset).type;
            if (owner)
                inferredType = await declaredInterface(doc, owner, scanFor, t => (0, implementationCore_1.interfaceFieldType)(t, owner, field.name));
        }
        else if (receiver && !origin?.parameter && /^g[A-Z]/.test(receiver)) {
            inferredType = await declaredInterface(doc, receiver, scanFor, t => (0, implementationCore_1.externInterfaceType)(t, receiver));
        }
    }
    let systemTableField;
    if (!inferredType && !member && !guid && field && (0, implementationSystemTable_1.isSystemTableReceiver)(text, offset, field.owner)) {
        // Prefetch only for a plausible system-table route; verification of the
        // actual declaration and assignment below is still required.
        if (field.owner === 'gST' || (0, implementationSystemTable_1.hasSystemTableDeclaration)(text, field.owner))
            await candidates.prime([field.owner, 'EFI_SYSTEM_TABLE', field.name]);
        if (await declaredInterface(doc, field.owner, scanFor, t => (0, implementationSystemTable_1.hasSystemTableDeclaration)(t, field.owner) ? 'EFI_SYSTEM_TABLE' : undefined)) {
            const types = new Set();
            await scanFor(['EFI_SYSTEM_TABLE'], 'EFI_SYSTEM_TABLE', d => {
                const type = (0, implementationCore_1.interfaceFieldType)(d.getText(), 'EFI_SYSTEM_TABLE', field.name);
                if (type)
                    types.add(type);
            }, u => /\.(?:h|hpp|inc|inl)$/i.test(u.toString()), t => t.includes(field.name) && t.includes('struct'), true);
            if (types.size === 1) {
                inferredType = [...types][0];
                systemTableField = { root: field.owner, field: field.name };
            }
        }
    }
    const runtime = (member?.type ?? inferredType) === 'EFI_RUNTIME_SERVICES';
    const nestedCall = !runtime && !guid && indirect ? (0, implementationNestedSlot_1.nestedProtocolCall)(text, offset, name) : undefined;
    let nestedNames;
    if (nestedCall) {
        const type = nestedCall.type ?? (nestedCall.receiver && await declaredInterface(doc, nestedCall.receiver.ownerType, scanFor, t => (0, implementationCore_1.resolveReceiverPath)(t, nestedCall.receiver)));
        if (type) {
            inferredType = type;
            member = undefined;
            nestedNames = nestedCall.fields;
        }
    }
    // Knowing the interface type is not the same as knowing its GUID.
    // When GUID provenance is still missing, follow the exact typed member
    // path even if ordinary declaration lookup already established the type.
    if (!runtime && !guid && indirect && !guids.length) {
        const path = nestedNames ? nestedCall?.receiver : (0, implementationCore_1.typedReceiverPath)(text, offset);
        if (path) {
            const expectedType = member?.type ?? inferredType;
            const pathType = await declaredInterface(doc, path.ownerType, scanFor, s => (0, implementationCore_1.resolveReceiverPath)(s, path));
            if (!expectedType && pathType)
                inferredType = pathType;
            if (pathType && (!expectedType || pathType === expectedType)) {
                const exact = new Set((0, implementationCore_1.receiverPathLookups)(text, path));
                if (!exact.size && await modules.owned(doc.uri)) {
                    const callerPhase = await modules.phase(doc.uri);
                    const siblings = await modules.siblings(doc.uri, callerPhase);
                    if (siblings.length <= 64) {
                        const leaf = path.fields[path.fields.length - 1].name;
                        const incomplete = await scan(siblings, [path.ownerType], token, async (d) => {
                            if (!await modules.link(doc.uri, d.uri, callerPhase))
                                return;
                            for (const value of (0, implementationCore_1.receiverPathLookups)(d.getText(), path))
                                exact.add(value);
                        }, false, s => s.includes(leaf) && /(?:Open|Handle|Locate)Protocol/.test(s));
                        if (incomplete)
                            exact.clear();
                    }
                }
                if (exact.size === 1)
                    guids.push([...exact][0]);
            }
        }
    }
    const ppiType = (0, implementationCore_2.isPpiType)(member?.type ?? inferredType);
    const tableTypes = new Set();
    const headerProtocolNames = new Set();
    const nestedLayouts = new Map();
    const fields = new Map();
    const descriptorFields = new Map();
    const isHeader = (uri) => /\.(?:h|hpp|inc|inl)$/i.test(uri.toString());
    const collectFields = (d, type) => {
        if (SERVICE[type] || !d.getText().includes('struct'))
            return;
        if (ppiType) {
            const descriptors = (0, implementationEmbedded_1.embeddedFields)(d.getText(), 'EFI_PEI_PPI_DESCRIPTOR');
            if (descriptors.length)
                descriptorFields.set(d.uri, descriptors);
        }
        const entries = (0, implementationEmbedded_1.embeddedFields)(d.getText(), type);
        if (entries.length)
            fields.set(d.uri, entries);
    };
    for (const header of nativeHeaders.values()) {
        const type = member?.type ?? inferredType;
        if (!type)
            continue;
        collectFields(header, type);
        if ((0, implementationCore_2.memberInType)(header.getText(), type, name))
            for (const guid of (0, implementationCore_2.code)(header.getText()).matchAll(/\bextern\s+(?:CONST\s+|const\s+)?EFI_GUID\s+([A-Za-z_]\w*)\s*;/g))
                headerProtocolNames.add(guid[1]);
    }
    // Runtime writes identify the slot by name. A positional lookup would
    // find the DXE core's temporary "not available yet" template instead.
    if (!runtime && !member && inferredType) {
        const type = inferredType;
        const bases = new Set();
        const matches = new Map();
        const inCaller = nestedNames ? undefined : (0, implementationCore_2.memberInType)(doc.getText(), type, name);
        if (inCaller)
            matches.set(inCaller.index, inCaller);
        const check = (d, t) => {
            collectFields(d, t);
            const candidate = nestedNames ? undefined : (0, implementationCore_2.memberInType)(d.getText(), t, name);
            const slot = nestedNames && (0, implementationNestedSlot_1.nestedProtocolSlot)(d.getText(), t, nestedNames);
            if (slot)
                nestedLayouts.set(slot.indexes.join(','), slot);
            if (candidate || slot) {
                if (candidate)
                    matches.set(candidate.index, candidate);
                for (const guid of (0, implementationCore_2.code)(d.getText()).matchAll(/\bextern\s+(?:CONST\s+|const\s+)?EFI_GUID\s+([A-Za-z_]\w*)\s*;/g))
                    headerProtocolNames.add(guid[1]);
            }
        };
        // Once the GUID is resolved, its providers and the header are independent.
        const known = guids.length === 1 ? (await guidMap()).resolve(guids[0], ppiType ? 'ppi' : 'protocol') : undefined;
        if (known && !known.ambiguous && known.names.length)
            await candidates.prime([type, ...known.names]);
        const headerSearch = scanFor([type], type, d => {
            const base = (0, implementationCore_2.interfaceAlias)(d.getText(), type);
            if (base)
                bases.add(base);
            check(d, type);
        }, isHeader, text => SERVICE[type] ? text.includes('struct') && text.includes(name)
            : text.includes('typedef') || text.includes('struct'));
        await Promise.all([headerSearch, known && !known.ambiguous && known.names.length ? candidates(known.names) : undefined]);
        if (bases.size === 1 && !matches.size) {
            const base = [...bases][0];
            tableTypes.add(base);
            await scanFor([base], base, d => check(d, base), isHeader, t => t.includes('struct'));
        }
        if (matches.size === 1)
            member = [...matches.values()][0];
    }
    const nestedSlot = nestedLayouts.size === 1 ? [...nestedLayouts.values()][0] : undefined;
    if (nestedNames && !nestedSlot)
        return { results: [], query: inferredType ?? name, capped,
            note: 'Nested interface identified; exact member layout was not verified.' };
    // A call expression cannot be the selected registration table, slot or
    // concrete body. Only those reverse selections need the registration scan.
    const reverse = runtime || guid || indirect || directCall ? [] : await reverseTables(doc, offset, name, selectedMember, modules, scanFor, token);
    const bindingType = reverse.length ? undefined : member?.type ?? inferredType;
    if (bindingType) {
        const type = bindingType, index = member?.index;
        tableTypes.add(type);
        if (inferredType)
            tableTypes.add(inferredType);
        const bindingsFor = (text, external = false) => [...tableTypes].flatMap(t => nestedSlot ?
            (0, implementationNestedSlot_1.nestedProtocolBindings)(text, t, nestedSlot, external) : (0, implementationCore_2.findBindings)(text, t, name, index, external));
        const service = SERVICE[type];
        const mmMode = service?.role === 'MM_CORE_STANDALONE' ? await modules.mmMode(doc.uri) : undefined;
        // Traditional SMM's MM library obtains this table through MmBase. Its ABI
        // bridge is not a native standalone-MM provider in this caller's build.
        if (mmMode === 'traditional')
            return { results: [], query: name, capped,
                note: 'Traditional SMM obtains gMmst through its MM Base provider; no native table binding verified.' };
        const phase = service?.phase ?? (ppiType ? 'PEI' : /(?:^|_)(?:SMM|MM)_/.test(type) ? 'SMM'
            : await modules.phase(doc.uri));
        const bootServices = type === 'EFI_BOOT_SERVICES';
        // The DXE core can define the boot services table and bodies in sibling folders.
        const relation = (table, body, install) => modules.link(table, body, phase, bootServices, install);
        const parameter = origin?.parameter;
        let route = origin?.forwardedFrom;
        if (!runtime && !guids.length && parameter) {
            const files = await modules.siblings(doc.uri, phase);
            const routes = new Set();
            const incomplete = await scan(files, [parameter.name], token, d => {
                for (const hit of (0, implementationCore_2.forwardedLookups)(d.getText(), parameter, type)) {
                    if (!guids.includes(hit.guid))
                        guids.push(hit.guid);
                    routes.add(hit.route);
                }
            });
            capped || (capped = incomplete);
            if (routes.size === 1)
                route = [...routes][0];
        }
        // If the receiver's provenance was not traced, an interface header,
        // caller INF dependency, and owning DEC can still identify the contract.
        // This is not evidence of which installed instance was returned.
        const declaredGuid = !guids.length && !ppiType && !service
            ? await modules.protocolContract(doc.uri, headerProtocolNames) : undefined;
        // For an exact nested slot the header and consuming INF can locate
        // the protocol's registrations without claiming instance selection.
        if (nestedSlot && declaredGuid)
            guids.push(declaredGuid);
        const lookupGuid = guids.length === 1 ? guids[0] : undefined;
        const ppiInstanceUnverified = ppiType && !guids.length;
        const aliases = new Map();
        for (const lookup of guids) {
            const group = (await guidMap()).resolve(lookup, ppiType ? 'ppi' : 'protocol');
            if (group.ambiguous) {
                addDefinitions(group);
                continue;
            }
            for (const symbol of group.names) {
                const prefix = group.value ? lookup + ' · ' + group.value + ' → ' : '';
                aliases.set(symbol, prefix + symbol);
            }
        }
        if (guids.length && !aliases.size)
            return { results, query: lookupGuid ?? type, capped };
        const bindings = [];
        const ownership = !ppiType && !service && receiver && lookupGuid ? (0, implementationCore_1.sameHandleOwnership)(text, receiver, offset) : undefined;
        const anchorFields = new Set();
        if (ownership && ownership.targetGuid === lookupGuid) {
            const local = (0, implementationCore_1.handleRecoveryField)(text, ownership);
            if (local)
                anchorFields.add(local);
            else
                await scanFor([ownership.recoveryMacro], ownership.recoveryMacro, async (header) => {
                    if (!await modules.link(doc.uri, header.uri, phase))
                        return;
                    const field = (0, implementationCore_1.handleRecoveryField)(header.getText(), ownership);
                    if (field)
                        anchorFields.add(field);
                }, isHeader);
        }
        const anchor = anchorFields.size === 1 ? [...anchorFields][0] : undefined;
        const anchorAliases = new Set();
        if (anchor && ownership) {
            const accepted = (await guidMap()).resolve(ownership.anchorGuid, 'protocol');
            if (!accepted.ambiguous)
                for (const name of accepted.names)
                    anchorAliases.add(name);
        }
        const scope = new implementationScope_1.ImplementationScope(modules, doc.uri, phase, service?.role);
        const providerEvidence = new Map();
        const tableDecl = service ? new RegExp('\\b' + type + '\\b\\s*(?:(?:const|CONST|volatile|VOLATILE)\\s+)*(?:\\*\\s*)?[A-Za-z_]\\w*\\s*(?=[=;])') : undefined;
        const pending = [];
        const variants = [];
        const variantGuids = new Set(aliases.keys());
        const hostCaller = await modules.hostOnly(doc.uri);
        const eligible = async (file) => {
            const evidence = await scope.provider(file);
            if (evidence)
                providerEvidence.set(file.toString(), evidence);
            return evidence;
        };
        const visibleFields = (d, fieldType, known) => {
            const visible = (0, implementationEmbedded_1.embeddedFields)(d.getText(), fieldType);
            const path = (u) => (u.path ?? u.toString()).replace(/\\/g, '/').toLowerCase();
            const dir = path(d.uri).replace(/[^/]*$/, '');
            for (const [header, entries] of known) {
                // Identically named private structs in other drivers are unrelated.
                if (path(header).replace(/[^/]*$/, '') === dir)
                    visible.push(...entries);
            }
            return visible;
        };
        const nested = async (d, ppi) => {
            if (nestedSlot)
                return;
            const text = d.getText();
            const hits = (0, implementationEmbedded_1.embeddedBindings)(text, visibleFields(d, type, fields), name, index, ppi);
            if (!hits.length || !await eligible(d.uri))
                return;
            const registrationList = anchor && ownership && anchorAliases.size ? (0, implementationCore_2.findProtocolRegistrations)(text) : [];
            const sameModule = registrationList.length > 0 && (doc.uri.toString() === d.uri.toString() || !!await modules.link(doc.uri, d.uri, phase));
            for (const c of hits) {
                if (guids.length && (!c.guid || !aliases.has(c.guid)))
                    continue;
                const ownedHandle = !!(anchor && ownership && sameModule && registrationList.some(reg => reg.guid === c.guid && reg.offset === c.registrationOffset &&
                    (0, implementationCore_1.sameHandleRegistration)(text, reg, ownership, anchor, anchorAliases)));
                const evidence = (c.guid ? (aliases.get(c.guid) ?? c.guid) + ' → ' : '') + c.instance;
                const contract = !!declaredGuid && c.guid === declaredGuid;
                bindings.push({ d, symbol: c.name, at: c.offset, evidence: contract ? 'Caller INF/DEC contract: ' + evidence : evidence,
                    handle: ownedHandle, contract, dynamicPpi: !!ppi });
            }
        };
        // A language server may have supplied the member index already. The
        // private struct containing this protocol can be in a different header.
        if (member && !service && !fields.size && (selectedMember || provider.length)) {
            await scanFor([type], type, d => collectFields(d, type), isHeader, t => t.includes('struct'));
        }
        if (systemTableField && !service && !ppiType) {
            const { root, field } = systemTableField;
            await scanFor([field], field, async (d) => {
                const providerText = d.getText();
                const writes = (0, implementationSystemTable_1.installedSystemTableFields)(providerText, root, field);
                if (!writes.length || !await eligible(d.uri))
                    return;
                const callbacks = (0, implementationEmbedded_1.embeddedBindings)(providerText, visibleFields(d, type, fields), name, index);
                const direct = bindingsFor(providerText);
                for (const write of writes) {
                    const symbol = (0, implementationCore_2.addressOf)(write.interfaceText);
                    const slots = symbol ? direct.filter(c => c.instance === symbol) :
                        callbacks.filter(c => c.guid === write.guid && c.registrationOffset === write.offset &&
                            c.instance === write.interfaceText.replace(/[\s&()]/g, ''));
                    for (const c of slots)
                        bindings.push({ d, symbol: c.name, at: c.offset,
                            evidence: 'System table assignment: ' + root + '->' + field + ' → ' + write.interfaceText + ' (' + write.guid + ')', contract: true });
                }
            }, u => !isHeader(u), t => (0, implementationSystemTable_1.setsSystemTableField)(t, root, field), true);
        }
        if (runtime) {
            // A driver can import gRT indirectly and never spell EFI_RUNTIME_SERVICES.
            const assignment = new RegExp('\\b' + name + '\\s*=(?!=)');
            await scanFor([name], name, async (d) => {
                const writes = (0, implementationSystemTable_1.runtimeBindings)(d.getText(), name);
                if (!writes.length || !await eligible(d.uri))
                    return;
                for (const write of writes)
                    bindings.push({ d, symbol: write.name, at: write.offset,
                        evidence: write.instance + ' assignment (active driver not verified)' });
            }, u => !isHeader(u), t => (t.includes('gRT') || t.includes('RuntimeServices')) &&
                t.includes('=') && assignment.test((0, implementationCore_2.code)(t)), true);
        }
        // Resolve a known GUID to an installed instance before considering its member.
        else if (!systemTableField || !bindings.length)
            await scanFor(guids.length ? [...aliases.keys()] : [...tableTypes], lookupGuid ? type + '_' + lookupGuid : type, async (d) => {
                const text = d.getText();
                if (!guids.length) {
                    const candidates = bindingsFor(text);
                    if (!candidates.length || !await eligible(d.uri))
                        return;
                    const owner = providerEvidence.get(d.uri.toString());
                    const evidence = service && (owner?.core ? service.role + ' table' : 'table owner not verified');
                    const registered = declaredGuid && mayRegister(text) ? new Set((0, implementationCore_2.findProtocolRegistrations)(text)
                        .filter(r => r.guid === declaredGuid && !r.marker).map(r => (0, implementationCore_2.addressOf)(r.interfaceText)).filter(Boolean)) : undefined;
                    candidates.forEach(c => {
                        const contract = !!registered?.has(c.instance);
                        bindings.push({ d, symbol: c.name, at: c.offset, evidence: contract ? 'Caller INF/DEC contract: ' + declaredGuid : evidence, contract });
                    });
                    return;
                }
                const dynamicPpis = ppiType && text.includes("InstallPpi") && text.includes("->")
                    ? (0, implementationEmbedded_1.embeddedPpiRegistrations)(text, visibleFields(d, "EFI_PEI_PPI_DESCRIPTOR", descriptorFields)).filter(r => aliases.has(r.guid)) : [];
                const installs = ppiType ? [
                    ...(0, implementationCore_2.findInstalledPpis)(text).map(hit => ({ ...hit, interfaceText: undefined, marker: !hit.instance, dynamicPpi: false })),
                    ...dynamicPpis.map(reg => ({ ...reg, instance: (0, implementationCore_2.addressOf)(reg.interfaceText), dynamicPpi: true })),
                ] :
                    (0, implementationCore_2.findProtocolRegistrations)(text).map(reg => ({ ...reg, instance: (0, implementationCore_2.addressOf)(reg.interfaceText), dynamicPpi: false }));
                const matching = installs.filter(install => aliases.has(install.guid));
                const dispatched = !ppiType && !service && !nestedSlot ? (0, implementationVariant_1.variantInstalls)(text, variantGuids, tableTypes, name) : [];
                if ((!matching.length && !dispatched.length) || !await eligible(d.uri))
                    return;
                if (dispatched.length && await modules.owned(d.uri))
                    variants.push(...dispatched.map(route => ({ d, route })));
                if (!matching.length)
                    return;
                const candidates = bindingsFor(text);
                if (!ppiType && matching.some(r => !r.instance))
                    await nested(d);
                if (dynamicPpis.length)
                    await nested(d, dynamicPpis);
                for (const install of matching) {
                    const guid = install.guid;
                    let instance = install.instance;
                    if (!instance && install.interfaceText && !install.marker) {
                        const expr = install.interfaceText;
                        if (!/(?:->|\.)/.test(expr))
                            continue;
                        instance = nestedSlot ? undefined : (0, implementationEmbedded_1.embeddedTemplate)(text, expr, install.offset, type, undefined, name);
                        if (!instance) {
                            pending.push({ file: d.uri, evidence: aliases.get(guid) + ' → ' + expr,
                                copy: { text, expr, offset: install.offset, routes: ppiType ? [] :
                                        (0, implementationPrivateInit_1.privateProtocolRoutes)(text, expr, install.offset, visibleFields(d, type, fields)),
                                    graph: !ppiType && nestedSlot ? (0, implementationPrivateInit_1.privateProtocolListAnchor)(text, expr, install.offset, visibleFields(d, type, fields), nestedSlot) : undefined }, dynamicPpi: install.dynamicPpi });
                            continue;
                        }
                    }
                    if (!instance) {
                        results.push({ file: d.uri, position: d.positionAt(install.offset), name: guid,
                            registration: true, marker: true, reason: ppiType ? 'PEI PPI descriptor: NULL interface, no function body'
                                : 'Protocol registration: NULL interface, no function body' });
                        continue;
                    }
                    const evidence = (route ? route + ' → ' : '') + aliases.get(guid) +
                        (ppiType ? ' → installed PPI ' : ' → installed protocol ') + instance;
                    const local = candidates.filter(c => c.instance === instance);
                    for (const c of local)
                        bindings.push({ d, symbol: c.name, at: c.offset, evidence, dynamicPpi: install.dynamicPpi });
                    if (!local.length)
                        pending.push({ file: d.uri, instance, evidence, dynamicPpi: install.dynamicPpi });
                }
            }, undefined, guids.length ? mayRegister : text => text.includes('=') &&
                (!tableDecl || tableDecl.test((0, implementationCore_2.code)(text))));
        if (!guids.length && !bindings.length && !ppiType && !service) {
            const owners = [...new Set([...fields.values()].flat().map(f => f.owner))];
            if (owners.length)
                await scanFor(owners, type, nested, u => !isHeader(u), t => t.includes('=') && t.includes('{'), true);
        }
        if (pending.length) {
            const files = new Map();
            for (const item of pending) {
                if (token.isCancellationRequested)
                    break;
                for (const file of await modules.siblings(item.file, phase))
                    files.set(file.toString(), file);
            }
            const incomplete = await scan([...files.values()], [...tableTypes], token, async (d) => {
                const external = bindingsFor(d.getText(), true);
                for (const item of pending) {
                    const copy = item.copy;
                    const target = copy ? (nestedSlot ? undefined : (0, implementationEmbedded_1.embeddedTemplate)(copy.text, copy.expr, copy.offset, type, d.getText(), name)) : item.instance;
                    if (!target || !await eligible(d.uri) || !await modules.link(item.file, d.uri, phase))
                        continue;
                    const candidates = copy ? bindingsFor(d.getText()) : external;
                    for (const c of candidates)
                        if (c.instance === target)
                            bindings.push({ d, symbol: c.name, at: c.offset, evidence: item.evidence, install: item.file, dynamicPpi: item.dynamicPpi });
                }
            });
            capped || (capped = incomplete);
        }
        // The installer may pass its exact private object to an initializer
        // in the same INF. Keep the helper and the concrete table in the
        // same compatible build context; a conditional copy is evidence of
        // a source binding, not evidence of the selected runtime instance.
        for (const item of pending) {
            if (token.isCancellationRequested)
                break;
            const copy = item.copy;
            if (!copy || ppiType || service || !await modules.owned(item.file))
                continue;
            const plans = (0, implementationInitializer_1.initializerCalls)(copy.text, copy.expr, copy.offset, name);
            if (!plans.length && !copy.routes.length && !copy.graph)
                continue;
            const siblings = await modules.siblings(item.file, phase);
            const docs = new Map();
            const sameFile = (u, v) => u.toString() === v.toString();
            capped = await scan([item.file, ...siblings.slice(0, 63)], [...plans.map(p => p.name), ...copy.routes.map(r => r.name), ...tableTypes, ...(copy.graph ? [copy.graph.owner, copy.graph.installer] : [])], token, d => { docs.set(d.uri.toString(), d); }) || siblings.length > 63 || capped;
            const headers = [];
            if (copy.graph || copy.routes.some(r => r.list)) {
                for (const uri of fields.keys()) {
                    if (!await modules.link(item.file, uri, phase))
                        continue;
                    const header = await source(uri);
                    if (header)
                        headers.push(header.getText());
                }
            }
            if (copy.graph && nestedSlot) {
                const graphDocs = [...docs.values()].map(d => ({ d, name: d.uri.toString(), text: d.getText() }));
                const installer = graphDocs.find(f => sameFile(f.d.uri, item.file));
                if (installer)
                    for (const table of tableTypes) {
                        const linked = new Map(graphDocs.map(f => [f.name, f.d]));
                        for (const slot of (0, implementationPrivateInit_1.privateProtocolListBindings)(copy.graph, installer, graphDocs, headers, table, name, nestedSlot)) {
                            if (token.isCancellationRequested)
                                break;
                            const target = linked.get(slot.file.name);
                            const via = slot.via.map(f => linked.get(f.name)?.uri);
                            if (!target || !via.every((u) => !!u) ||
                                !await eligible(target.uri) || !await modules.link(item.file, target.uri, phase, false, undefined, via))
                                continue;
                            bindings.push({ d: target, symbol: slot.name, at: slot.offset, install: item.file,
                                evidence: item.evidence + ' -> ' + nestedSlot.fields.join('.') + ' -> ' + slot.route });
                        }
                    }
            }
            for (const helper of docs.values()) {
                if (token.isCancellationRequested)
                    break;
                const helperText = helper.getText();
                for (const route of copy.routes) {
                    const slots = [...tableTypes].flatMap(t => (0, implementationPrivateInit_1.privateProtocolRouteBindings)(route, helperText, t, name, index, headers, !sameFile(item.file, helper.uri), nestedSlot));
                    if (!slots.length || !await eligible(helper.uri) || !await modules.link(item.file, helper.uri, phase))
                        continue;
                    for (const slot of slots)
                        bindings.push({ d: helper, symbol: slot.name, at: slot.offset,
                            install: item.file, evidence: item.evidence + ' -> ' + slot.route });
                }
                const templates = nestedSlot ? [] : (0, implementationInitializer_1.initializerTemplates)(plans, helperText, tableTypes, sameFile(helper.uri, item.file));
                for (const template of templates)
                    for (const d of docs.values()) {
                        if (!d.getText().includes(template.instance))
                            continue;
                        const slots = bindingsFor(d.getText(), !sameFile(d.uri, helper.uri)).filter(c => c.instance === template.instance);
                        if (!slots.length || !await eligible(d.uri) ||
                            !await modules.link(item.file, d.uri, phase, false, helper.uri))
                            continue;
                        const evidence = item.evidence + ' -> ' + template.helper + ' -> ' + template.instance +
                            (template.guard ? ' (when ' + template.guard + ')' : '');
                        for (const slot of slots)
                            bindings.push({ d, symbol: slot.name, at: slot.offset, evidence, install: item.file });
                    }
            }
        }
        // A provider may select both GUID and table size at runtime, then
        // copy a typed template forwarded through a creation record.
        if (variants.length > 8)
            capped = true;
        for (const { d: installer, route: variant } of variants.slice(0, 8)) {
            if (token.isCancellationRequested)
                break;
            const files = await modules.siblings(installer.uri, phase);
            const id = installer.uri.toString();
            const docs = new Map([[id, installer]]);
            capped = await scan(files.slice(0, 64), [variant.name, variant.owner, ...tableTypes], token, d => { docs.set(d.uri.toString(), d); }) || files.length > 64 || capped;
            const sources = [...docs].map(([key, d]) => ({ key, text: d.getText() }));
            for (const hit of (0, implementationVariant_1.variantTemplates)(sources, id, variant)) {
                const seed = docs.get(hit.key);
                const via = hit.via ? [docs.get(hit.via.key).uri] : [];
                for (const d of docs.values()) {
                    if (!d.getText().includes(hit.instance))
                        continue;
                    const candidates = bindingsFor(d.getText(), d !== seed).filter(c => c.instance === hit.instance);
                    if (!candidates.length || !await eligible(d.uri) ||
                        !await modules.link(installer.uri, d.uri, phase, false, seed.uri, via))
                        continue;
                    const evidence = (route ? route + " -> " : "") + aliases.get(variant.guid) +
                        " -> installed " + variant.interfaceText + " via " + variant.name +
                        (hit.via ? " / " + hit.via.name : "") + " -> template " + hit.instance;
                    for (const c of candidates)
                        bindings.push({ d, symbol: c.name, at: c.offset, evidence, install: installer.uri });
                }
            }
        }
        // Every discovery path feeds the same evidence ranking. Paths are
        // only a stable tie-breaker, never evidence of a matching build.
        const compare = (a, b) => (0, implementationScope_1.compareProviderEvidence)(a && providerEvidence.get(a.toString()), b && providerEvidence.get(b.toString()));
        bindings.sort((a, b) => Number(!!b.handle) - Number(!!a.handle) || compare(a.d.uri, b.d.uri) || Number(!!b.contract) - Number(!!a.contract) || a.d.uri.toString().localeCompare(b.d.uri.toString()) || a.at - b.at);
        const contractBindings = new Set(bindings.filter(b => b.contract).map(b => b.d.uri.toString() + ':' + b.d.positionAt(b.at).line));
        const contractRank = (loc) => Number(!!loc && contractBindings.has(loc.uri.toString() + ':' + loc.range.start.line));
        const unresolved = new Map();
        const callbackBodies = (d, symbol, includeStatic = true) => {
            const bodies = (0, implementationCore_2.findCBodies)(d.getText(), symbol, includeStatic);
            return runtime ? bodies.filter(pos => (0, implementationDefinition_1.sourceBranch)(d.getText(), pos) !== 'disabled') : bodies;
        };
        let bindingQueries = 0;
        for (const { d, symbol, at: bindingOffset, evidence, install, handle, dynamicPpi } of bindings.slice(0, MAX_BINDINGS)) {
            if (token.isCancellationRequested)
                break;
            const binding = new vscode.Location(d.uri, d.positionAt(bindingOffset));
            const reason = (handle ? 'Connected Handle and owning module: ' : '') + (phase ? phase + ' · ' : '') + (evidence ? evidence + ' → ' : '') + type + '.' + name + ' → ' + symbol +
                (dynamicPpi ? ' (active build / runtime PPI instance not verified)' :
                    ppiInstanceUnverified ? ' (runtime PPI instance not verified)' :
                        !ppiType && !service && !handle ? ' (runtime instance not verified)' :
                            service?.role === 'MM_CORE_STANDALONE' && !mmMode ? ' (native MM table; caller MM environment not verified)' : '');
            const resolution = handle ? 'handle-binding' : runtime || (!ppiType && !service) ? 'interface-candidate' : undefined;
            const local = callbackBodies(d, symbol);
            if (local.length) {
                local.forEach(offset => push(d, offset, symbol, reason, binding, ppiType && !ppiInstanceUnverified && !dynamicPpi, resolution));
                continue;
            }
            let verified = false;
            const defs = bindingQueries++ < MAX_BINDING_QUERIES ? await nativeAt(d.uri, binding.range.start) : [];
            for (const def of defs) {
                const link = await relation(d.uri, def.uri, install);
                if (!link)
                    continue;
                const target = await source(def.uri);
                if (!target)
                    continue;
                for (const offset of callbackBodies(target, symbol, false)) {
                    if (target.positionAt(offset).line === def.range.start.line) {
                        push(target, offset, symbol, link + ' · ' + reason, binding, ppiType && !ppiInstanceUnverified && !dynamicPpi, resolution);
                        verified = true;
                    }
                }
            }
            if (!verified)
                unresolved.set(symbol, [...(unresolved.get(symbol) ?? []), { binding, reason, install, resolution, dynamicPpi }]);
        }
        const checkBody = async (d) => {
            for (const [symbol, locations] of unresolved) {
                if (!d.getText().includes(symbol))
                    continue;
                for (const offset of callbackBodies(d, symbol, false)) {
                    for (const { binding, reason, install, resolution, dynamicPpi } of locations) {
                        const link = await relation(binding.uri, d.uri, install);
                        if (link)
                            push(d, offset, symbol, 'Workspace candidate: ' + link + ' · ' + reason, binding, ppiType && !ppiInstanceUnverified && !dynamicPpi, resolution);
                    }
                }
            }
        };
        if (unresolved.size) {
            const files = new Map();
            let needWorkspace = false;
            for (const locations of unresolved.values()) {
                for (const { binding } of locations) {
                    if (!await modules.owned(binding.uri)) {
                        needWorkspace = true;
                        break;
                    }
                    for (const uri of await modules.siblings(binding.uri, phase))
                        files.set(uri.toString(), uri);
                }
                if (needWorkspace)
                    break;
            }
            const names = [...unresolved.keys()];
            if (needWorkspace)
                await scanFor(names, names.join('_'), checkBody);
            else
                capped = await scan([...files.values()], names, token, checkBody) || capped;
            // Some protocols delegate slots to a LibraryClass linked by the
            // installing driver. Only try these for slots missing a module body.
            if (!ppiType && !service && !capped) {
                const resolved = new Set(results.map(hit => hit.binding));
                const missing = new Map();
                for (const [symbol, locations] of unresolved)
                    for (const { binding } of locations) {
                        if (resolved.has(binding))
                            continue;
                        const key = binding.uri.toString();
                        if (!missing.has(key))
                            missing.set(key, { uri: binding.uri, symbols: new Set() });
                        missing.get(key).symbols.add(symbol);
                    }
                for (const { uri, symbols } of missing.values()) {
                    if (token.isCancellationRequested)
                        break;
                    for (const hit of await (0, implementationCallback_1.libraryCallbacks)(modules, uri, doc.uri, [...symbols], scanFor)) {
                        if (!hostCaller && await modules.hostOnly(hit.d.uri))
                            continue;
                        for (const { binding, reason } of unresolved.get(hit.symbol) ?? []) {
                            if (binding.uri.toString() === uri.toString() && !resolved.has(binding))
                                push(hit.d, hit.offset, hit.symbol, hit.evidence + ' · ' + reason, binding, false, 'interface-candidate');
                        }
                    }
                }
            }
        }
        // External bodies can be discovered later than local bodies. Preserve
        // the same ordering on the final hits and keep marker rows below methods.
        results.sort((a, b) => Number(b.resolution === 'handle-binding') - Number(a.resolution === 'handle-binding') ||
            Number(!!b.binding) - Number(!!a.binding) || compare(a.binding?.uri, b.binding?.uri) || contractRank(b.binding) - contractRank(a.binding) ||
            a.file.toString().localeCompare(b.file.toString()) || a.position.line - b.position.line || a.position.character - b.position.character);
        const unresolvedTarget = unresolved.size === 1 ? [...unresolved.keys()][0] : undefined;
        return { results, query: unresolvedTarget ?? lookupGuid ?? (runtime ? name : type), capped: capped || bindings.length > MAX_BINDINGS,
            note: results.length ? undefined : !bindings.length
                ? (lookupGuid ? (ppiType ? 'PPI GUID traced; no matching installed source binding verified in this workspace.' :
                    'GUID traced; no eligible installed member binding verified.') : 'Interface identified; receiver or provider binding not verified.')
                : 'Member binding found; no matching function body verified.' };
    }
    if (guid || reverse.length) {
        results.length = 0;
        const db = await guidMap();
        const hint = /_PPI_GUID$/i.test(name) ? 'ppi' : /_PROTOCOL_GUID$/i.test(name) ? 'protocol' : undefined;
        const groupKeys = new Map(reverse.map(r => [r.kind + ':' + r.guid, r]));
        const groups = guid ? [db.resolve(name, hint)] : [...groupKeys.values()].map(r => db.resolve(r.guid, r.kind));
        const registrations = [];
        const consumers = [];
        const symbols = new Map();
        const accept = (symbol, kind) => symbols.has(kind + ':' + symbol);
        const valueOf = (symbol, kind) => symbols.get(kind + ':' + symbol) ?? '';
        for (const group of groups) {
            if (group.ambiguous)
                continue;
            for (const kind of ['ppi', 'protocol']) {
                if (group.domain && group.domain !== kind)
                    continue;
                for (const symbol of group.names)
                    symbols.set(kind + ':' + symbol, group.value ? ' · ' + group.value : '');
            }
        }
        const words = [...new Set(groups.filter(g => !g.ambiguous).flatMap(g => g.names))];
        if (!words.length) {
            groups.forEach(addDefinitions);
            return { results, query: name, capped };
        }
        const relevant = (d, kind, symbol, instance) => accept(symbol, kind) && (guid || reverse.some(r => r.guid === symbol && r.kind === kind &&
            r.instance === instance && r.doc.uri.toString() === d.uri.toString()));
        const hostCaller = await modules.hostOnly(doc.uri);
        // CallerId is module-specific. Only treat a marker in this translation unit as evidence.
        await scanFor(words, name, async (d) => {
            const text = d.getText();
            for (const hit of (0, implementationCore_2.findGuidLookups)(text)) {
                const kind = hit.ppi ? 'ppi' : 'protocol';
                if (!accept(hit.guid, kind))
                    continue;
                consumers.push({ file: d.uri, position: d.positionAt(hit.offset), name: hit.guid, reference: 'lookup',
                    reason: hit.api + valueOf(hit.guid, kind) });
            }
            if (!mayRegister(text) || (!hostCaller && await modules.hostOnly(d.uri)))
                return;
            for (const hit of (0, implementationCore_2.findInstalledPpis)(text)) {
                if (!relevant(d, 'ppi', hit.guid, hit.instance) || !await modules.accepts(d.uri, 'PEI'))
                    continue;
                if (hit.instance)
                    registrations.push({ doc: d, instance: hit.instance, guid: hit.guid, kind: 'ppi' });
                results.push({ file: d.uri, position: d.positionAt(hit.offset), name: hit.guid, registration: true, marker: !hit.instance,
                    reason: (hit.instance ? 'PEI PPI registration; interface: ' + hit.instance
                        : 'PEI PPI descriptor: NULL interface, no function body') + valueOf(hit.guid, 'ppi') });
            }
            for (const hit of (0, implementationCore_2.findProtocolRegistrations)(text)) {
                const instance = (0, implementationCore_2.addressOf)(hit.interfaceText);
                if (!relevant(d, 'protocol', hit.guid, instance))
                    continue;
                if (instance)
                    registrations.push({ doc: d, instance, guid: hit.guid, kind: 'protocol' });
                results.push({ file: d.uri, position: d.positionAt(hit.guidOffset), name: hit.guid, registration: true,
                    reason: hit.marker ? 'Marker registration: NULL interface, no function body'
                        : 'Registration by GUID symbol; interface: ' + hit.interfaceText.replace(/\s+/g, ' ').slice(0, 180) + valueOf(hit.guid, 'protocol'),
                    marker: hit.marker });
            }
        }, name === 'gEfiCallerIdGuid' ? uri => uri.toString() === doc.uri.toString() : undefined, text => mayRegister(text) || /LocatePpi|(?:Locate|Open|Handle)Protocol/.test(text));
        const targets = [];
        const fields = new Map();
        const seen = new Set();
        for (const { doc: entry, instance, guid: installed, kind } of registrations) {
            const id = entry.uri.toString() + ':' + instance + ':' + installed;
            if (seen.has(id) || token.isCancellationRequested)
                continue;
            seen.add(id);
            const phase = kind === 'ppi' ? 'PEI' : await modules.phase(entry.uri);
            const owned = await modules.owned(entry.uri);
            // Only enumerate siblings if a table or implementation actually lives elsewhere.
            let siblings;
            // Never use a different module's copy of an identically named table.
            const inProvider = async (words, visit) => {
                if (owned)
                    capped = await scan(await (siblings ?? (siblings = modules.siblings(entry.uri, phase))), words, token, visit) || capped;
                else
                    await scanFor(words, instance, async (d) => {
                        if (d.uri.toString() !== entry.uri.toString() && await modules.link(entry.uri, d.uri, phase))
                            visit(d);
                    });
            };
            // reverseTables already proved the exact installed table, including its
            // selected slot. Do not re-open/reparse it or enumerate siblings again.
            const matches = reverse.filter(r => r.kind === kind && r.guid === installed && r.instance === instance &&
                r.doc.uri.toString() === entry.uri.toString());
            const tables = matches.map(r => ({ d: r.tableDoc, table: r.table, callback: r.callback }));
            const collect = (d) => {
                for (const table of (0, implementationCore_2.protocolTables)(d.getText(), instance, d !== entry))
                    tables.push({ d, table });
            };
            if (guid) {
                collect(entry);
                if (!tables.length)
                    await inProvider([instance], collect);
            }
            for (const { d, table, callback } of tables) {
                const reason = (phase ? phase + ' · ' : '') + installed + ' → ' + instance + ' (' + table.type + ')' + valueOf(installed, kind);
                targets.push({ file: d.uri, position: d.positionAt(table.offset), name: instance, reason, table: true });
                const names = new Set(callback ? [callback] : table.slots.map(slot => slot.name));
                if (!names.size || token.isCancellationRequested)
                    continue;
                if (!selectedMember && !fields.has(table.type) && table.slots.some(slot => slot.index !== undefined)) {
                    const candidates = new Set();
                    const readLayout = (src) => {
                        for (const l of (0, implementationCore_2.layouts)(src.getText(), table.type))
                            candidates.add(l.fields.map(f => f.name).join(','));
                    };
                    readLayout(d);
                    await scanFor([table.type], table.type, readLayout, u => /\.(?:h|hpp|inc|inl)$/i.test(u.toString()), text => text.includes('struct'));
                    fields.set(table.type, candidates.size === 1 ? [...candidates][0].split(',') : []);
                }
                const addBodies = (src, symbols, external) => {
                    for (const fn of (0, implementationCore_2.functionBodies)(src.getText(), symbols, external)) {
                        const slots = table.slots.filter(x => x.name === fn.name && (!selectedMember ||
                            (x.member ? x.member === name : x.index === selectedMember.index)));
                        if (!slots.length)
                            continue;
                        const members = slots.map(x => x.member ?? fields.get(table.type)?.[x.index]).filter(Boolean);
                        targets.push({ file: src.uri, position: src.positionAt(fn.offset), name: fn.name,
                            member: selectedMember ? name : members.join(', '),
                            bindingSites: slots.map(slot => ({
                                location: new vscode.Location(d.uri, d.positionAt(slot.offset)),
                                label: slot.member ?? fields.get(table.type)?.[slot.index] ?? (selectedMember ? name : fn.name),
                                reason: reason + ' → ' + fn.name,
                            })),
                            reason: selectedMember ? reason + ' · source binding; runtime instance not verified' : reason });
                        if (!external)
                            names.delete(fn.name);
                    }
                };
                addBodies(d, names, false);
                if (names.size) {
                    if (d !== entry && await modules.link(d.uri, entry.uri, phase))
                        addBodies(entry, names, true);
                    const external = [];
                    await inProvider([...names], src => {
                        if (src.uri.toString() !== d.uri.toString())
                            external.push(src);
                    });
                    for (const src of external) {
                        if (await modules.link(d.uri, src.uri, phase, false, entry.uri))
                            addBodies(src, names, true);
                    }
                }
            }
        }
        // The selected token determines the primary result, not whether the
        // provider happened to register a PEI PPI or a DXE protocol.
        if (selectedMember) {
            const methods = targets.filter(hit => !hit.table);
            results.unshift(...methods);
            results.push(...targets.filter(hit => hit.table));
        }
        else if (!guid && registrations.some(r => r.kind === 'protocol'))
            results.unshift(...targets);
        else
            results.push(...targets);
        groups.forEach(addDefinitions);
        results.push(...consumers);
        return { results, query: name, capped };
    }
    else if (!indirect) {
        const macroHeaders = cache.macroHeaders ?? (cache.macroHeaders = new implementationMacroSearch_1.MacroHeaderCache());
        const inlines = new Map();
        const macros = await (0, implementationMacroSearch_1.macroTargets)(doc, offset, name, modules, scanFor, u => macroHeaders.read(u, token), token, directCall ? d => {
            const bodies = (0, implementationDefinition_1.inlineHeaderBodies)(d.getText(), name);
            if (bodies.length)
                inlines.set(d, bodies);
        } : undefined);
        if (macros.length)
            return { results: macros.map(m => ({ file: m.d.uri, position: m.d.positionAt(m.offset),
                    name: m.name, reason: m.reason, reference: m.definition ? 'macro definition' : undefined })), query: name, capped };
        const local = callSyntax ? localBodies : (0, implementationCore_2.findCBodies)(text, name).filter(pos => (0, implementationDefinition_1.sourceBranch)(text, pos) !== 'disabled');
        if (local.length) {
            results.length = 0;
            local.forEach(pos => push(doc, pos, name, (0, implementationDefinition_1.sourceBranch)(text, pos) === 'plain' ? 'Function body in current file' :
                'Workspace candidate: body in current file; active preprocessor branch not verified'));
        }
        else {
            const inlineCount = [...inlines.values()].reduce((n, body) => n + body.length, 0);
            if (inlineCount) {
                results.length = 0;
                for (const [d, positions] of inlines)
                    for (const pos of positions)
                        push(d, pos, name, inlineCount === 1 ?
                            'Static inline definition in a directly included header' :
                            'Workspace candidate: multiple directly included inline bodies');
                return { results, query: name, capped };
            }
            const phase = await modules.phase(doc.uri);
            const owned = await modules.owned(doc.uri);
            const definitions = results.splice(0);
            const nativeHits = [...new Map(definitions.map(h => [h.file.toString() + ':' + h.position.line + ':' + h.position.character, h])).values()];
            const nativeLocations = new Set(provider.map(definitionLocationKey));
            // F12 can open a unique verified ordinary body early only when
            // the same INF independently covers both [Sources]. A known
            // library declaration and a foreign INF must take the library lane.
            const fast = nativeHits.length === 1 && nativeLocations.size === 1 && directCall && !declaredLibraries.size &&
                owned && !token.isCancellationRequested && await sameCallingSources(modules, doc.uri, nativeHits[0].file);
            if (fast)
                return { results: [{ ...nativeHits[0], reason: 'VS Code definition; function body in the calling INF' }], query: name, capped: false };
            let unresolvedLibraryNote;
            const target = !owned && await (0, implementationNativeTarget_1.nativeMakeTarget)(doc.uri, token);
            if (target) {
                await scanFor([name], name, d => {
                    for (const body of (0, implementationCore_2.findCBodies)(d.getText(), name, false))
                        if ((0, implementationDefinition_1.sourceBranch)(d.getText(), body) !== 'disabled')
                            push(d, body, name, 'Workspace candidate: ' + target.provenance(d.uri) + '; host build not verified');
                }, u => target.accepts(u));
                return { results, query: name, capped, note: !results.length ?
                        'No function body found in the make target. An external library or a conditional macro may supply it; unrelated firmware bodies excluded.' :
                        undefined };
            }
            if (owned) {
                const files = await modules.siblings(doc.uri, phase);
                capped = await scan(files, [name], token, d => {
                    const text = d.getText();
                    for (const body of (0, implementationCore_2.findCBodies)(text, name, false)) {
                        const state = (0, implementationDefinition_1.sourceBranch)(text, body);
                        if (state !== 'disabled')
                            push(d, body, name, state === 'plain' ? 'Function body in the calling module' :
                                'Workspace candidate: body in calling INF; active preprocessor branch not verified');
                    }
                });
            }
            // A reported library instance outranks a same-named language-server
            // target only when the enabled report still matches the calling INF,
            // its architecture, the selected library INF, and one callable body.
            if (!results.length && owned && !capped && vscode.workspace.isTrusted &&
                doc.uri.scheme === 'file' && callSyntax) {
                const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
                const setting = folder?.uri.scheme === 'file' &&
                    vscode.workspace.getConfiguration('biosBuddy.implementation', doc.uri).get('buildReport', '');
                if (setting && typeof setting === 'string') {
                    const owners = await modules.sourceOwners(doc.uri);
                    const dirtyFiles = vscode.workspace.textDocuments.filter(d => d.isDirty && d.uri.scheme === 'file').map(d => d.uri.fsPath);
                    const hit = await (0, implementationBuildReport_1.resolveBuildLibrary)({
                        root: folder.uri.fsPath, report: setting, caller: doc.uri.fsPath, callerText: doc.getText(),
                        verifiedLibraryClasses: verifiedLibraries,
                        ownerFiles: owners.filter(u => u.scheme === 'file').map(u => u.fsPath), name,
                        dirtyFiles, cache: cache.buildReport ?? (cache.buildReport = new implementationBuildReport_1.BuildReportCache()),
                        cancelled: () => token.isCancellationRequested,
                    });
                    if (hit) {
                        const target = await source(vscode.Uri.file(hit.file));
                        if (target && !target.isDirty && (0, implementationCore_2.findCBodies)(target.getText(), name, false).includes(hit.offset)) {
                            const display = (file) => vscode.workspace.asRelativePath(vscode.Uri.file(file));
                            push(target, hit.offset, name, 'Configured EDK II build report [' + hit.arch + ']: ' + hit.library +
                                ' → ' + display(hit.provider) + '; caller ' + display(hit.owner) + '; report ' + display(hit.report), undefined, false, 'build-library');
                        }
                    }
                }
            }
            // A LibraryClass gives source candidates even without a selected
            // platform build. Check declaration, exact provider INF ownership,
            // caller module type and any architecture evidence we actually have.
            if (!results.length && callSyntax) {
                const wanted = (0, implementationBuildReport_1.includedLibraryClasses)(text);
                const directlyIncluded = new Set(wanted);
                const fromHeader = (0, implementationCallback_1.libraryHeaderClass)(doc.uri);
                if (fromHeader && (0, implementationCore_2.hasCPrototype)(text, name))
                    declaredLibraries.add(fromHeader);
                if (owned)
                    for (const lib of await modules.libraryDependencies(doc.uri))
                        wanted.add(lib);
                const canonicalHeaders = new Map();
                for (const contract of await modules.libraryContracts(doc.uri, wanted)) {
                    const header = await source(contract.header);
                    canonicalHeaders.set(contract.library, !!header && (canonicalHeaders.get(contract.library) ?? true));
                    if (header && (0, implementationCore_2.hasCPrototype)(header.getText(), name))
                        declaredLibraries.add(contract.library);
                }
                // A read DEC header without the symbol rules out this class
                // unless the caller explicitly included an alternate header.
                const directPending = new Set([...directlyIncluded].filter(lib => !declaredLibraries.has(lib)));
                const directDeclarations = owned && directPending.size
                    ? await modules.libraryDirectDeclarations(doc.uri, text, directPending, s => (0, implementationCore_2.hasCPrototype)(s, name)) : undefined;
                for (const lib of directDeclarations?.declared ?? [])
                    declaredLibraries.add(lib);
                const missingDeclaration = (lib) => wanted.has(lib) && !declaredLibraries.has(lib) && !directDeclarations?.covered.has(lib) &&
                    (directlyIncluded.has(lib) || canonicalHeaders.get(lib) !== true);
                const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
                const inFolder = (u) => !folder ||
                    vscode.workspace.getWorkspaceFolder(u)?.uri.toString() === folder.uri.toString();
                if ([...wanted].some(missingDeclaration)) {
                    await scanFor([name], name, d => {
                        const lib = (0, implementationCallback_1.libraryHeaderClass)(d.uri);
                        if (lib && (0, implementationCore_2.hasCPrototype)(d.getText(), name))
                            declaredLibraries.add(lib);
                    }, u => {
                        const lib = (0, implementationCallback_1.libraryHeaderClass)(u);
                        return !!lib && missingDeclaration(lib) && inFolder(u);
                    });
                }
                const inferred = new Map();
                if (!declaredLibraries.size && owned && !token.isCancellationRequested) {
                    const includes = await modules.libraryIncludes(doc.uri, text, s => (0, implementationCore_2.hasCPrototype)(s, name));
                    if (includes.length && !await modules.libraryConsumerScope(doc.uri)) {
                        const traced = includes.map(m => m.library + ' (' +
                            vscode.workspace.asRelativePath(m.chain[m.chain.length - 1]) + ')');
                        unresolvedLibraryNote = 'Declaration traced to ' + traced.join(', ') +
                            '; consuming module and compatible library instance not verified.';
                    }
                    else
                        for (const match of includes) {
                            inferred.set(match.library, match);
                            declaredLibraries.add(match.library);
                        }
                }
                if (declaredLibraries.size) {
                    const parsed = new Map();
                    const sourceBodies = (t) => {
                        if (!parsed.has(t)) {
                            // Keep the immediate prefilter result, not every file's text.
                            if (parsed.size >= 12)
                                parsed.delete(parsed.keys().next().value);
                            parsed.set(t, (0, implementationCore_2.findCBodies)(t, name, false).filter(pos => (0, implementationDefinition_1.sourceBranch)(t, pos) !== 'disabled'));
                        }
                        return parsed.get(t);
                    };
                    const libraryScores = new Map();
                    const sourceScope = owned ? await modules.librarySources(doc.uri, declaredLibraries) : undefined;
                    await scanFor([name], name, async (d) => {
                        const providers = await modules.libraryProviders(d.uri, doc.uri, declaredLibraries, inferred);
                        if (!providers.length)
                            return;
                        libraryScores.set(d.uri.toString(), Math.max(...providers.map(p => p.score)));
                        const evidence = providers.sort((a, b) => a.file.toString().localeCompare(b.file.toString())).map(p => p.library + ' → ' + vscode.workspace.asRelativePath(p.file) +
                            (p.arches.includes('COMMON') ? '' : ' [' + p.arches.join('/') + ']') +
                            (inferred.has(p.library) ? ' (declaration via ' +
                                inferred.get(p.library).chain.slice(1).map(u => vscode.workspace.asRelativePath(u)).join(' -> ') +
                                '; dependency not verified)' : ''));
                        for (const at of sourceBodies(d.getText()))
                            push(d, at, name, 'Library candidate: ' + evidence.join('; ') + ' · active build not verified');
                    }, u => /\.(?:c|cc|cpp|cxx)$/i.test(u.path ?? u.toString()) && inFolder(u), t => sourceBodies(t).length > 0, true, sourceScope);
                    results.sort((a, b) => (libraryScores.get(b.file.toString()) ?? 0) - (libraryScores.get(a.file.toString()) ?? 0) ||
                        a.file.toString().localeCompare(b.file.toString()) || a.position.line - b.position.line ||
                        a.position.character - b.position.character);
                }
            }
            // A loose C/C++ project may have no INF map. Keep exact F12 bodies
            // as candidates only, not proof that cross-file linkage is active.
            // An EDK II caller never inherits a foreign INF from F12.
            if (!results.length && !owned && !declaredLibraries.size && !unresolvedLibraryNote)
                for (const hit of nativeHits) {
                    if (!await modules.owned(hit.file) && await modules.accepts(hit.file, phase))
                        results.push({ ...hit, reason: 'Workspace candidate: VS Code definition; build context not verified' });
                }
            if (!results.length && unresolvedLibraryNote)
                return { results, query: name, capped, note: unresolvedLibraryNote };
            if (!results.length && !owned)
                await scanFor([name], name, async (d) => {
                    const bodies = (0, implementationCore_2.findCBodies)(d.getText(), name, false).filter(pos => (0, implementationDefinition_1.sourceBranch)(d.getText(), pos) !== 'disabled');
                    if (!bodies.length || !await modules.accepts(d.uri, phase) || await modules.owned(d.uri))
                        return;
                    for (const offset of bodies)
                        push(d, offset, name, 'Workspace candidate: build context not verified');
                });
        }
    }
    return { results, query: guids.length === 1 ? guids[0] : inferredType ?? name, capped,
        note: indirect && !results.length ? 'Could not verify the receiver interface from F12 or source.' : undefined };
}
function registerImplementationFinder(ctx) {
    const snapshot = searchCache(ctx);
    const retained = (0, implementationResults_1.retainedImplementationResults)(ctx, jump, searchNative);
    ctx.subscriptions.push(vscode.commands.registerCommand(COMMAND, async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor)
            return;
        const doc = editor.document;
        const caret = editor.selection.active;
        let word = editor.selection.isEmpty
            ? doc.getWordRangeAtPosition(caret, /[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}|[a-z_]\w*/i)
            : editor.selection;
        if (editor.selection.isEmpty && (!word || /^x[\da-f]+[ul]*$/i.test(doc.getText(word)) || /^0x/i.test(doc.getText(word)))) {
            const offset = doc.offsetAt(caret);
            for (const def of (0, guidMapping_1.guidDefinitions)(doc.uri, doc.getText())) {
                if (def.start > offset)
                    break;
                if (offset >= def.end)
                    continue;
                word = new vscode.Range(doc.positionAt(def.start), doc.positionAt(def.start + def.name.length));
                break;
            }
        }
        let name = word && doc.getText(word).trim();
        const symbol = name?.match(/^(?:&\s*|[A-Za-z_]\w*\s*->\s*(?:RuntimeServices\s*->\s*)?)?([A-Za-z_]\w*)\s*,?$/);
        if (word && name && symbol) {
            const offset = doc.offsetAt(word.start) + doc.getText(word).lastIndexOf(symbol[1]);
            name = symbol[1];
            word = new vscode.Range(doc.positionAt(offset), doc.positionAt(offset + name.length));
        }
        if (name)
            name = (0, guidMapping_1.guidValue)(name) ?? name;
        if (!word || !name || (!/^[A-Za-z_]\w*$/.test(name) && !(0, guidMapping_1.guidValue)(name))) {
            await vscode.window.showInformationMessage('Put the cursor on a C function, member, or GUID.');
            return;
        }
        const searchId = retained.begin();
        const found = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification, title: 'BIOS Buddy: Finding ' + name, cancellable: true,
        }, async (_progress, token) => {
            const cache = snapshot();
            const forwards = new Map();
            const value = await locate(doc, doc.offsetAt(word.start), name, token, cache, forwards);
            // Reuse the same module and service-table checks as a click inside
            // the wrapper. Do not replace the original library result or recurse.
            for (const hit of value.results) {
                const call = forwards.get(hit);
                if (token.isCancellationRequested)
                    return;
                if (!call)
                    continue;
                try {
                    const services = await locate(call.doc, call.offset, call.member, token, cache);
                    hit.bindingSites = services.results.flatMap(service => service.binding ? [{
                            location: service.binding, label: call.member, reason: hit.name + ' → ' + service.reason,
                        }] : []);
                }
                catch (error) {
                    console.warn('BIOS Buddy could not resolve the forwarded service binding', error);
                }
            }
            return token.isCancellationRequested ? undefined : value;
        });
        if (!found)
            return;
        const { results, query, capped } = found;
        const unique = new Map();
        for (const hit of results) {
            const key = hit.file.toString() + ':' + hit.position.line + ':' + hit.position.character;
            const existing = unique.get(key);
            if (!existing)
                unique.set(key, hit);
            else {
                // A single callback can occupy several slots or tables.
                const additional = hit.bindingSites ?? [];
                if (additional.length)
                    (existing.bindingSites ?? (existing.bindingSites = [])).push(...additional);
                if (hit.binding)
                    (existing.bindingSites ?? (existing.bindingSites = [])).push({
                        location: hit.binding, label: hit.name, reason: hit.reason,
                    });
            }
        }
        const hits = [...unique.values()];
        const saved = retained.publish(searchId, name, query, hits, capped ? 'Scan limit reached. Native Search can show more results.'
            : hits.some(hit => hit.table) ? 'Filter by interface, member, or implementation name.'
                : hits[0]?.resolution === 'handle-binding' ? 'First result matches the Handle and owning module.'
                    : hits.some(h => h.resolution === 'interface-candidate') ? 'Source bindings; runtime instance not verified.'
                        : hits.filter(h => h.binding).length > 1 ? 'Multiple source bindings; active build or runtime instance not verified.'
                            : hits.some(h => h.reason.startsWith('Library candidate:')) ? 'Library source candidates. Active build not verified.'
                                : hits.some(h => h.reference === 'macro definition') ? 'Choose a macro definition, forwarded function body, or search.'
                                    : 'Choose a function body, binding, or search.');
        if (hits.length === 1 && !hits[0].reference && !hits[0].registration && !hits[0].table && !capped &&
            hits[0].resolution !== 'interface-candidate' &&
            (hits[0].resolution === 'handle-binding' || !/^(?:Workspace|Library) candidate/.test(hits[0].reason) &&
                (!hits[0].binding || hits[0].ppiBinding))) {
            await jump(hits[0].file, hits[0].position);
            if (hits[0].ppiBinding || hits[0].reason.startsWith('Configured EDK II build report '))
                void vscode.window.showInformationMessage(hits[0].reason);
            return;
        }
        if (!hits.length) {
            void vscode.window.showInformationMessage(found.note ? found.note + ' Opening native Search.' : capped ? 'No implementation verified within the scan limit. Opening native Search.'
                : 'No implementation verified. Opening native Search.');
            await searchNative(query);
            return;
        }
        await retained.show(saved);
    }));
    return retained;
}
//# sourceMappingURL=implementationFinder.js.map