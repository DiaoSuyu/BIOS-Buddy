import * as vscode from 'vscode';
import { SearchDocument, utf8SearchDocument } from './implementationSource';
import { readFile, stat } from 'fs/promises';
import { ImplementationScope, compareProviderEvidence, ProviderEvidence } from './implementationScope';
import { ModuleDirectoryCache, ModuleIndex, Phase, ServiceRole } from './uefiModules';
import { GuidMap, guidDefinitions, guidValue, Domain } from './guidMapping';
import { bundledRipgrep, searchSourceFiles, searchSourceFilesByTerm } from './implementationTextSearch';
import { BuildReportCache, includedLibraryClasses, resolveBuildLibrary } from './implementationBuildReport';
import { libraryHeaderClass, libraryCallbacks } from './implementationCallback';
import { DefinitionBudget, definitionBodyAt, inlineHeaderBodies, sourceBranch } from './implementationDefinition';
import { retainedImplementationResults } from './implementationResults';
import { embeddedFields, embeddedBindings, embeddedTemplate, embeddedPpiRegistrations, EmbeddedField } from './implementationEmbedded';
import { variantInstalls, VariantInstall, variantTemplates } from './implementationVariant';
import { initializerCalls, initializerTemplates } from './implementationInitializer';
import { privateProtocolRoutes, privateProtocolRouteBindings, privateProtocolListAnchor, privateProtocolListBindings } from './implementationPrivateInit';
import { nativeMakeTarget } from './implementationNativeTarget';
import { nestedProtocolBindings, nestedProtocolCall, nestedProtocolSlot } from './implementationNestedSlot';
import type { NestedProtocolSlot } from './implementationNestedSlot';
import { hasSystemTableDeclaration, installedSystemTableFields, isSystemTableReceiver, setsSystemTableField,
    runtimeBindings, runtimeReceiver } from './implementationSystemTable';
import { MacroHeaderCache, macroTargets, mayDefineMacro } from './implementationMacroSearch';
import { externInterfaceType, interfaceFieldType, sameHandleOwnership, handleRecoveryField, sameHandleRegistration,
    typedReceiverPath, resolveReceiverPath, receiverPathLookups } from './implementationCore';
import { code, peiServiceDereference, findCBodies, hasCPrototype, memberAt, findBindings, findProtocolRegistrations, receiverType, memberInType,
    functionBodies, layouts, protocolTables, ProtocolTable, findGuidLookups, interfaceAlias,
    getterContext, receiverContext, forwardedLookups, memberAccess, isPpiType, addressOf, findInstalledPpis } from './implementationCore';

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

export interface Hit {
    file: vscode.Uri;
    position: vscode.Position;
    name: string;
    reason: string;
    binding?: vscode.Location;
    // Additional table slots retained by the sidebar, independent of the
    // primary navigation target and the quick pick's automatic jump rules.
    bindingSites?: {location:vscode.Location; label:string; reason:string}[];
    marker?: boolean;
    registration?: boolean;
    table?: boolean;
    member?: string;
    reference?: 'GUID definition' | 'lookup' | 'macro definition';
    ppiBinding?: boolean;
    resolution?: 'interface-candidate' | 'handle-binding' | 'build-library';
}
type Definition = vscode.Location | vscode.LocationLink;

const SERVICE: Record<string, {phase:Phase; role?:ServiceRole}> = Object.assign(Object.create(null), {
    EFI_BOOT_SERVICES: {phase:'DXE',role:'DXE_CORE'},
    EFI_RUNTIME_SERVICES: {phase:'DXE'}, // Installed by drivers, not restricted to DXE_CORE.
    EFI_PEI_SERVICES: {phase:'PEI',role:'PEI_CORE'},
    EFI_SMM_SYSTEM_TABLE2: {phase:'SMM',role:'SMM_CORE'},
    EFI_MM_SYSTEM_TABLE: {phase:'SMM',role:'MM_CORE_STANDALONE'},
});

async function definitions(uri: vscode.Uri, at: vscode.Position): Promise<Definition[]> {
    try {
        return await vscode.commands.executeCommand<Definition[]>('vscode.executeDefinitionProvider', uri, at) ?? [];
    } catch {
        return [];
    }
}

function location(def: Definition): vscode.Location {
    return 'targetUri' in def
        ? new vscode.Location(def.targetUri, def.targetSelectionRange ?? def.targetRange)
        : def;
}

async function source(uri: vscode.Uri): Promise<vscode.TextDocument | undefined> {
    try {
        const open = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
        if (open) return open.getText().length <= MAX_SIZE ? open : undefined;
        if ((await vscode.workspace.fs.stat(uri)).size <= MAX_SIZE) return await vscode.workspace.openTextDocument(uri);
    } catch {
        // Files can disappear during a search.
    }
    return undefined;
}

async function searchNative(query: string): Promise<void> {
    await vscode.commands.executeCommand('workbench.action.findInFiles', {
        query, filesToInclude: '**/*.{c,h,cc,cpp,hpp,inc,inl,C,H,inf,dec}', isRegex: false,
        matchWholeWord: true, isCaseSensitive: true, triggerSearch: true, showIncludesExcludes: true,
    });
}

async function jump(file: vscode.Uri, at: vscode.Position): Promise<void> {
    await vscode.window.showTextDocument(file, { selection: new vscode.Range(at, at) });
}

async function scopedFiles(token: vscode.CancellationToken): Promise<vscode.Uri[]> {
    return vscode.workspace.findFiles(SOURCES, OMIT, MAX_LISTED, token);
}

function identifierPattern(words: string[]): RegExp {
    // Only parsed C identifiers reach this path. Match ripgrep's whole-word semantics.
    return new RegExp('\\b(?:' + words.join('|') + ')\\b');
}

function mayRegister(text: string): boolean {
    return /[Ii]nstall(?:MultipleProtocolInterfaces|ProtocolInterface|Ppi)/.test(text);
}

// Cache file locations and parsed GUIDs, never final jumps. Caller context,
// module ownership and function bodies are checked again on every invocation.
interface SearchSnapshot {
    files: Map<string,vscode.Uri[]>;
    moduleDirs: ModuleDirectoryCache;
    buildReport?: BuildReportCache;
    macroHeaders?: MacroHeaderCache;
    guids?: {db:GuidMap; capped:boolean};
}

function rememberFiles(cache:SearchSnapshot, key:string, files:vscode.Uri[]) {
    if (files.length > MAX_MATCHES) return;
    // One Protocol call can touch several keys (handle, table type, GUID,
    // provider). Bound both the number of searches and their combined size.
    cache.files.delete(key);
    let count = files.length;
    for (const list of cache.files.values()) count += list.length;
    for (const [old,list] of cache.files) {
        if (cache.files.size < MAX_CACHED_SEARCHES && count <= MAX_CACHED_PATHS) break;
        cache.files.delete(old);
        count -= list.length;
    }
    cache.files.set(key,files);
}

function searchCache(ctx:vscode.ExtensionContext) {
    let current: SearchSnapshot | undefined;
    let expires = 0;
    let watching = false;
    // Detach the entire snapshot. An older in-flight query can only populate
    // its own snapshot after an edit, never the new one.
    const invalidate = () => { current = undefined; };
    const relevant = (uri:vscode.Uri) => /\.(?:c|h|cc|cpp|hpp|inc|inl|inf|dec)$/i.test(uri.path);
    return (): SearchSnapshot => {
        if (!watching && vscode.workspace.createFileSystemWatcher) {
            const watcher = vscode.workspace.createFileSystemWatcher('**/*.{c,h,cc,cpp,hpp,inc,inl,C,H,inf,INF,dec,DEC}');
            ctx.subscriptions.push(watcher, watcher.onDidCreate(invalidate), watcher.onDidChange(invalidate),
                watcher.onDidDelete(invalidate), vscode.workspace.onDidChangeWorkspaceFolders(invalidate),
                vscode.workspace.onDidGrantWorkspaceTrust(invalidate),
                vscode.workspace.onDidChangeConfiguration(e=>{
                    if (e.affectsConfiguration('files.exclude') || e.affectsConfiguration('search.exclude')) invalidate();
                }),
                vscode.workspace.onDidChangeTextDocument(e=>{
                    if (e.contentChanges.length && relevant(e.document.uri)) invalidate();
                }),
                vscode.workspace.onDidCloseTextDocument(d=>{ if (d.isDirty && relevant(d.uri)) invalidate(); }));
            watching = true;
        }
        // Bound staleness even if the build directory is excluded from watchers.
        if (!current || !watching || Date.now() >= expires) {
            current = {files:new Map(),moduleDirs:new ModuleDirectoryCache()};
            expires = Date.now() + 60_000;
        }
        return current;
    };
}

function candidateSearch(token: vscode.CancellationToken, cache: SearchSnapshot) {
    const roots = vscode.workspace.workspaceFolders ?? [];
    const local = roots.length > 0 && roots.every(r => r.uri.scheme === 'file') && vscode.workspace.isTrusted;
    let binary: ReturnType<typeof bundledRipgrep> | undefined;
    let listed: Promise<vscode.Uri[]> | undefined;
    const running = new Map<string, Promise<{files: vscode.Uri[]; capped: boolean; indexed?: boolean}>>();
    const normalized=(u:vscode.Uri)=>process.platform==='win32' ? u.toString().toLowerCase() : u.toString();
    const exclusions=(uri:vscode.Uri)=>{
        const excludes=['**/{.git,.svn,node_modules,Build,build,out}/**'];
        for (const section of ['files','search']) {
            const config=vscode.workspace.getConfiguration(section,uri).get<Record<string,unknown>>('exclude',{});
            for (const [glob,value] of Object.entries(config))
                if (value===true) excludes.push(glob);
        }
        return excludes;
    };
    // Build exact term-to-file slices together, with the same invalidation
    // and open-buffer overlay as independent symbol searches.
    const prime=async (words:readonly string[])=>{
        const terms=[...new Set(words)].filter(term=>!cache.files.has(term) && !running.has(term));
        if (!local || terms.length<2 || terms.length>8 || token.isCancellationRequested) return;
        const rg=await (binary ??= bundledRipgrep(vscode.env?.appRoot));
        if (!rg || token.isCancellationRequested) return;
        const controller=new AbortController();
        const subscription=token.onCancellationRequested?.(()=>controller.abort());
        try {
            const matches=await Promise.all(roots.map(root=>
                searchSourceFilesByTerm(rg,root.uri.fsPath,terms,exclusions(root.uri),controller.signal)));
            if (token.isCancellationRequested || !matches.every(m=>m!==undefined)) return;
            for (const term of terms) {
                // Never use a partial result, including a missing map entry.
                if (matches.every(m=>m!.has(term)))
                    rememberFiles(cache,term,matches.flatMap(m=>m!.get(term)!.map(f=>vscode.Uri.file(f))));
            }
        } catch { /* Keep independent searches as the fallback. */ }
        finally { subscription?.dispose(); }
    };
    const query=(words: string[],metadata = false,scope?:readonly vscode.Uri[]):Promise<{files:vscode.Uri[];capped:boolean;indexed?:boolean}> => {
        const terms = [...new Set(words)].sort();
        const baseKey=metadata ? '#definitions' : terms.join(' ');
        const restricted=scope && new Set(scope.map(normalized));
        const key=restricted ? baseKey+'\n'+[...restricted].sort().join('\n') : baseKey;
        if (!running.has(key)) running.set(key,(async () => {
            const withBuffers = (disk:vscode.Uri[]) => {
                const files = new Map(disk.filter(uri=>!restricted || restricted.has(normalized(uri))).map(uri=>[uri.toString(),uri]));
                const pattern = metadata ? null : identifierPattern(terms);
                for (const d of vscode.workspace.textDocuments) {
                    if (files.has(d.uri.toString()) || restricted && !restricted.has(normalized(d.uri))) continue;
                    if (/\.(?:c|h|cc|cpp|hpp|inc|inl|dec)$/i.test(d.uri.path) && vscode.workspace.getWorkspaceFolder(d.uri) &&
                        (!pattern || pattern.test(d.getText()))) files.set(d.uri.toString(),d.uri);
                }
                return {files:[...files.values()], capped:false,indexed:true};
            };
            const cached = local && (cache.files.get(key) ?? (restricted ? cache.files.get(baseKey) : undefined));
            if (cached) {
                if (cache.files.has(key)) {
                    cache.files.delete(key);
                    cache.files.set(key,cached);
                }
                return withBuffers(cached);
            }
            // Header lookup has often searched each alias separately already.
            // The union is complete only when every individual scan succeeded.
            if (local && !metadata && terms.length>1 && terms.every(term=>cache.files.has(term))) {
                return withBuffers(terms.flatMap(term=>cache.files.get(term)!));
            }
            const rg = local && await (binary ??= bundledRipgrep(vscode.env?.appRoot));
            if (rg && !token.isCancellationRequested) {
                const controller = new AbortController();
                const subscription = token.onCancellationRequested?.(() => controller.abort());
                try {
                    const matches = await Promise.all(roots.map(async root => {
                        const paths=scope?.filter(u=>vscode.workspace.getWorkspaceFolder(u)?.uri.toString()===root.uri.toString())
                            .map(u=>u.fsPath);
                        return searchSourceFiles(rg,root.uri.fsPath,terms,exclusions(root.uri),controller.signal,metadata,paths);
                    }));
                    if (matches.every(m => m !== undefined)) {
                        const disk = matches.flatMap(m=>m!.map(file=>vscode.Uri.file(file)));
                        if (!metadata && !token.isCancellationRequested) rememberFiles(cache,key,disk);
                        return withBuffers(disk);
                    }
                } catch {
                    // The editor bundle or configuration may differ; use the portable scanner.
                } finally { subscription?.dispose(); }
            }
            if (token.isCancellationRequested) return {files:[], capped:true};
            if (restricted) {
                const fallback=await query(words,metadata);
                return {...fallback,files:fallback.files.filter(u=>restricted.has(normalized(u)))};
            }
            const files = metadata ? await vscode.workspace.findFiles('**/*.{c,h,C,H,cpp,hpp,inc,dec,DEC}',OMIT,MAX_LISTED,token)
                : await (listed ??= scopedFiles(token));
            return {files, capped:files.length >= MAX_LISTED};
        })());
        return running.get(key)!;
    };
    return Object.assign(query,{prime});
}

// Load only declaration candidates. Generated GUIDs are metadata, never providers.
async function loadGuids(candidates:ReturnType<typeof candidateSearch>, token:vscode.CancellationToken,
    cache:SearchSnapshot, hints:string[]) {
    const db = new GuidMap();
    const generatedFiles = async () => {
        try { return await vscode.workspace.findFiles('**/AutoGen.c','**/{.git,.svn,node_modules}/**',2048,token); }
        catch { return []; }
    };
    // The first scan can collect the caller's type and GUID at the same time.
    // If the GUID has additional aliases, those still get a full symbol search.
    const [found,generated] = await Promise.all([candidates(hints,true),generatedFiles()]);
    const keywords = found.indexed ? hints.map(word=>({word,pattern:identifierPattern([word]),files:[] as vscode.Uri[]})) : [];
    const files = new Map(found.files.map(u=>[u.toString(),u]));
    for (const u of generated) if (/(?:^|[\\/])AutoGen\.c$/i.test(u.toString())) files.set(u.toString(),u);
    const opened = new Map(vscode.workspace.textDocuments.map(d=>[d.uri.toString(),d]));
    const list = [...files.values()].sort((a,b)=>Number(/\.dec$/i.test(b.toString()))-Number(/\.dec$/i.test(a.toString())));
    const deadline = Date.now()+MAX_SCAN_MS;
    for (let i=0; i<list.length; i+=16) {
        if (token.isCancellationRequested || Date.now() >= deadline) { found.capped = true; break; }
        await Promise.all(list.slice(i,i+16).map(async file=>{
            try {
                const doc = opened.get(file.toString());
                let text:string;
                if (doc) text = doc.getText();
                else if (file.scheme === 'file' && vscode.workspace.isTrusted) {
                    // Local metadata never needs a VS Code document or a round trip to the editor.
                    const info = await stat(file.fsPath);
                    if (!info.isFile() || info.size > MAX_SIZE) return;
                    text = await readFile(file.fsPath,'utf8');
                } else {
                    if ((await vscode.workspace.fs.stat(file)).size > MAX_SIZE) return;
                    text = Buffer.from(await vscode.workspace.fs.readFile(file)).toString('utf8');
                }
                if (text.length > MAX_SIZE) return;
                if (keywords.length && !/(?:\.dec|[\\/]AutoGen\.c)$/i.test(file.path)) {
                    for (const entry of keywords) if (entry.pattern.test(text)) entry.files.push(file);
                }
                if (/guid|#\s*define|\[(?:ppis|protocols)/i.test(text)) db.add(file,text);
            } catch { found.capped = true; }
        }));
    }
    // A fixed AutoGen listing limit does not truncate the source-file pass.
    // Keep its warning on every use. Never cache a timed-out or cancelled pass.
    const result = {db,capped:found.capped || generated.length >= 2048};
    if (!found.capped && !token.isCancellationRequested) {
        for (const entry of keywords) rememberFiles(cache,entry.word,entry.files);
        cache.guids = result;
    }
    return result;
}

// Limit actual semantic matches and time, not how many alphabetically early names we can see.
async function scan(
    files: vscode.Uri[], needles: string[], token: vscode.CancellationToken,
    fn: (doc: SearchDocument) => void | Promise<void>, indexed = false, relevant?: (text:string) => boolean,
    prefilter = false,
): Promise<boolean> {
    const deadline = Date.now() + MAX_SCAN_MS;
    const pattern = identifierPattern(needles);
    const matchesSource = (text: string) => pattern.test(text) && (!relevant || relevant(text));
    const opened = new Map(vscode.workspace.textDocuments.map(d => [d.uri.toString(),d]));
    let matches = 0;
    let skipped = false;
    let i = 0;
    for (; i < files.length && matches < MAX_MATCHES && Date.now() < deadline && !token.isCancellationRequested; i += 24) {
        await Promise.all(files.slice(i, i + 24).map(async file => {
            if (token.isCancellationRequested) return;
            try {
                let doc:SearchDocument|undefined = opened.get(file.toString());
                if (!doc) {
                    // Negative candidates never need an editor RPC on a trusted local
                    // workspace. Check open buffers above first so unsaved edits win.
                    const direct = file.scheme === 'file' && vscode.workspace.isTrusted;
                    const info = direct ? await stat(file.fsPath) : await vscode.workspace.fs.stat(file);
                    if (info.size > MAX_SIZE) { skipped = true; return; }
                    const encoding = direct && vscode.workspace.getConfiguration?.('files',file).get<string>('encoding','utf8');
                    if (direct && (encoding==='utf8' || encoding==='utf8bom')) {
                        const bytes=await readFile(file.fsPath);
                        if (bytes.length>MAX_SIZE) {skipped=true;return;}
                        doc=utf8SearchDocument(file,bytes);
                    }
                    if (!doc && (!indexed || (relevant && (prefilter || files.length > 100)))) {
                        const data = direct ? await readFile(file.fsPath,'utf8')
                            : Buffer.from(await vscode.workspace.fs.readFile(file)).toString('utf8');
                        if (!matchesSource(data) || token.isCancellationRequested) return;
                    }
                    doc = vscode.workspace.textDocuments.find(open=>open.uri.toString()===file.toString()) ??
                        doc ?? await vscode.workspace.openTextDocument(file);
                }
                const text = doc.getText();
                if (text.length > MAX_SIZE) { skipped = true; return; }
                if (matchesSource(text)) {
                    if (matches >= MAX_MATCHES) { skipped = true; return; }
                    matches++;
                    await fn(doc);
                }
            } catch {
                skipped = true;
            }
        }));
    }
    return skipped || i < files.length;
}

export type ScanFor = (needles:string[], rankBy:string, fn:(d:SearchDocument)=>void|Promise<void>,
    filter?:(u:vscode.Uri)=>boolean, relevant?:(text:string)=>boolean, prefilter?:boolean)=>Promise<void>;
type Registration = {doc:SearchDocument; instance:string; guid:string; kind:Domain};
type Reverse = Registration & {tableDoc:SearchDocument; table:ProtocolTable; callback?:string};

// Only consult declarations visible through this file's includes. EDK II
// callers commonly include a local header that imports a library's globals.
async function declaredInterface(doc:SearchDocument, key:string, scanFor:ScanFor,
    read:(text:string)=>string|undefined) {
    const headers = new Set<string>();
    const locals = new Set<string>();
    const collect = (text:string, direct:boolean) => {
        const masked = code(text);
        for (const match of masked.matchAll(/^[ \t]*#\s*include\b/gm)) {
            const path = /^[ \t]*([<"])([\w./\\-]+)[>"]/.exec(text.slice(match.index!+match[0].length));
            if (!path) continue;
            const name = path[2].replace(/\\/g,'/').toLowerCase();
            headers.add(name);
            if (direct && path[1]==='"' && !/[\\/]/.test(path[2])) locals.add(path[2]);
        }
    };
    const local = read(doc.getText());
    if (local) return local;
    collect(doc.getText(),true);
    if (!headers.size) return;
    const normalize = (u:vscode.Uri)=>(u.path ?? u.toString()).replace(/\\/g,'/').toLowerCase();
    const directory = normalize(doc.uri).replace(/[^/]*$/,'');
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.toString();
    for (const file of [...locals].slice(0,12)) {
        const header = vscode.workspace.textDocuments.find(d=>normalize(d.uri)===directory+file.toLowerCase()) ??
            (doc.uri.scheme && await source(vscode.Uri.joinPath(doc.uri,'..',file)));
        if (header) collect(header.getText(),false);
    }
    const types = new Set<string>();
    await scanFor([key],key,d=>{
        const type = read(d.getText());
        if (type) types.add(type);
    },uri=>{
        if (folder && vscode.workspace.getWorkspaceFolder(uri)?.uri.toString()!==folder) return false;
        const path = normalize(uri);
        return [...headers].some(h=>h.includes('/') ? path.endsWith('/'+h) || path===h : path===directory+h);
    });
    return types.size===1 ? [...types][0] : undefined;
}

// Walk from the selected declaration to its actual table, then require a matching
// installation. Nearby GUID macros and similar spellings are not evidence.
async function reverseTables(doc:SearchDocument, at:number, name:string,
    member:{type:string;index:number}|undefined, modules:ModuleIndex, scanFor:ScanFor,
    token:vscode.CancellationToken): Promise<Reverse[]> {
    const text = doc.getText();
    const isType = !!member || /(?:^|_)(?:PPI|PROTOCOL)(?:_|$)/i.test(name) ||
        [...layouts(text,name)].length > 0;
    const local = isType ? [] : protocolTables(text,undefined,false);
    const instance = local.some(t=>t.instance===name);
    const body = !isType && !instance && findCBodies(text,name).some(pos=>pos===at);
    const selectedSlot = local.some(t=>t.slots.some(s=>s.offset===at && s.name===name));
    if (!isType && !instance && !body && !selectedSlot) return [];
    const type = member?.type ?? name;
    const base = isType ? interfaceAlias(text,type) : undefined;
    const found:Reverse[] = [];
    const inspect = async (d:SearchDocument)=>{
        const same = d.uri.toString()===doc.uri.toString();
        if (!same && body && (!await modules.link(d.uri,doc.uri) || !findCBodies(text,name,false).length)) return;
        const source = d.getText();
        let exported: Set<number> | undefined;
        for (const table of same && !isType ? local : protocolTables(source,undefined,false)) {
            if (token.isCancellationRequested) return;
            if (isType && table.type !== type && table.type !== base) continue;
            if (instance && table.instance !== name) continue;
            const slot = table.slots.find(s=>member ? s.member===name || s.index===member.index :
                s.name===name && (!selectedSlot || s.offset===at));
            if ((member || (!isType && !instance)) && !slot) continue;
            const phase = isPpiType(table.type) || (isType && isPpiType(type)) ? 'PEI' : await modules.phase(d.uri);
            if (!await modules.accepts(d.uri,phase)) continue;
            const visit = (entry:SearchDocument)=>{
                const add = (kind:Domain,guid:string,installed?:string)=>{
                    if (installed!==table.instance || (kind==='ppi' && phase && phase!=='PEI')) return;
                    found.push({doc:entry,instance:installed,guid,kind,tableDoc:d,table,
                        callback:member || (!isType && !instance) ? slot?.name : undefined});
                };
                const code = entry.getText();
                for (const hit of findInstalledPpis(code)) add('ppi',hit.guid,hit.instance);
                for (const hit of findProtocolRegistrations(code)) add('protocol',hit.guid,addressOf(hit.interfaceText));
            };
            visit(d);
            exported ??= new Set(protocolTables(source,undefined,true).map(t=>t.offset));
            if (!exported.has(table.offset)) continue;
            const siblings = await modules.siblings(d.uri,phase);
            await scan(siblings,[table.instance],token,visit,false,mayRegister);
        }
    };
    if (instance || selectedSlot) await inspect(doc);
    else await scanFor(base ? [type,base] : [type],type,inspect,undefined,t=>t.includes('=') && t.includes('{'));
    return found;
}

function definitionLocationKey(p:vscode.Location) {
    return p.uri.toString()+':'+p.range.start.line+':'+p.range.start.character;
}

async function sameCallingSources(modules:ModuleIndex,caller:vscode.Uri,body:vscode.Uri) {
    if (!/\.(?:c|cc|cpp|cxx)$/i.test(body.toString())) return false;
    const [a,b,ac,bc]=await Promise.all([
        modules.sourceOwners(caller),modules.sourceOwners(body),
        modules.sourceArchitecture(caller),modules.sourceArchitecture(body),
    ]);
    // A shared source file may be in different INFs or arch-specific sets.
    // Demand the same sole owner, and that every caller arch has this body.
    return a.length===1 && b.length===1 && a[0].toString()===b[0].toString() &&
        (!bc.exact || !!ac.exact && [...ac.exact].every(arch=>bc.exact!.has(arch)));
}

type ForwardedService = {doc:SearchDocument; offset:number; member:string};

// Only follow a direct return through a verified PEI services pointer. A
// library stub with the same name need not dispatch through a table at all.
function forwardedService(doc:SearchDocument, body:number, name:string):ForwardedService|undefined {
    const text=doc.getText();
    if (!text.includes('EFI_PEI_SERVICES')) return;
    const fn=functionBodies(text,new Set([name]),false).find(f=>f.offset===body);
    if (!fn) return;
    const source=code(text).slice(fn.start,fn.end);
    if (source.includes('#') || (source.match(/\breturn\b/g) ?? []).length!==1) return;
    const call=/\breturn\s*\(\s*\*\s*\w+\s*\)\s*->\s*([A-Za-z_]\w*)\s*\(/.exec(source);
    if (!call) return;
    const offset=fn.start+call.index+call[0].lastIndexOf(call[1]);
    if (peiServiceDereference(text,offset)) return {doc,offset,member:call[1]};
}

async function locate(doc: SearchDocument, offset: number, name: string, token: vscode.CancellationToken,
    cache: SearchSnapshot, forwards?:Map<Hit,ForwardedService>):Promise<{results:Hit[]; query:string; capped:boolean; note?:string}> {
    const results: Hit[] = [];
    const push = (d: SearchDocument, body: number, symbol: string, reason: string, binding?: vscode.Location, ppiBinding?: boolean, resolution?:Hit['resolution']) => {
        const hit={file:d.uri,position:d.positionAt(body),name:symbol,reason,binding,ppiBinding,resolution};
        results.push(hit);
        if (forwards && directCall && !binding && symbol===name) {
            const service=forwardedService(d,body,symbol);
            if (service) forwards.set(hit,service);
        }
    };
    const guid = !!guidValue(name) || /^(?:g\w+Guid|\w+_GUID)$/i.test(name) ||
        ((/\.dec$/i.test(doc.uri.toString()) || /\bGUID\b|EFI_GUID|#\s*define/.test(doc.getText())) &&
            [...guidDefinitions(doc.uri,doc.getText())].some(d=>d.name===name));
    const text = doc.getText(), at = doc.positionAt(offset);
    const access = memberAccess(text,offset);
    const {indirect, receiver, getter, field} = access;
    let member = guid ? undefined : memberAt(text,offset,name);
    const selectedMember = member;
    const callSyntax=!guid && !indirect && !member && /^\s*\(/.test(code(text).slice(offset+name.length));
    const localBodies=callSyntax ? findCBodies(text,name).filter(pos=>sourceBranch(text,pos)!=='disabled') : [];
    const directCall=callSyntax && !localBodies.includes(offset);
    // A call to a body in this translation unit does not need workspace discovery
    // or an uncancellable language-server round trip. A click on the body itself
    // is different: keep reverse lookup of the tables that install that callback.
    if (directCall && localBodies.length===1 && sourceBranch(text,localBodies[0])==='plain' && !mayDefineMacro(text,name)) {
        push(doc,localBodies[0],name,'Function body in current file');
        return {results,query:name,capped:false};
    }
    const pei = indirect && !receiver && !getter && peiServiceDereference(text,offset);
    // Same provider that serves Go to Definition (F12). Use exact location
    // evidence, not a new workspace symbol search for the same declaration.
    const native = new Map<string,Promise<vscode.Location[]>>();
    const nativeBudget = new DefinitionBudget();
    const useNative=vscode.workspace.getConfiguration?.('biosBuddy.implementation',doc.uri)
        ?.get<boolean>('useDefinitionProvider',false)===true;
    const nativeAt = (uri:vscode.Uri,pos:vscode.Position) => {
        if (!useNative) return Promise.resolve([] as vscode.Location[]);
        const key=uri.toString()+':'+pos.line+':'+pos.character;
        let query=native.get(key);
        if (!query) {
            query=nativeBudget.run(()=>definitions(uri,pos),token).then(items=>items.length<=16 ? items.map(location) : []);
            native.set(key,query);
        }
        return query;
    };
    const provider = guid || pei ? [] : await nativeAt(doc.uri,at);
    const nativeHeaders = new Map<string,vscode.TextDocument>();
    const nativeMembers = new Map<string,{type:string;index:number}>();
    const declaredLibraries=new Set<string>();
    for (const def of provider) {
        const d = await source(def.uri);
        if (!d) continue;
        const nativeMember = memberAt(d.getText(),d.offsetAt(def.range.start),name);
        if (nativeMember) {
            nativeMembers.set(nativeMember.type+':'+nativeMember.index,nativeMember);
            nativeHeaders.set(d.uri.toString(),d);
        }
        const lib=libraryHeaderClass(d.uri);
        if (lib && hasCPrototype(d.getText(),name)) declaredLibraries.add(lib);
        // A static definition in another translation unit cannot satisfy this C call.
        const same = d.uri.toString() === doc.uri.toString();
        const header = /\.(?:h|hpp|inc|inl)$/i.test(d.uri.toString());
        if (!indirect) {
            const body=definitionBodyAt(d.getText(),name,d.offsetAt(def.range.start),same || header);
            if (body!==undefined) push(d,body,name,'C/C++ definition provider');
        } else {
            for (const offset of findCBodies(d.getText(), name, true)) {
                if (d.positionAt(offset).line === def.range.start.line)
                    push(d, offset, name, 'C/C++ definition provider');
            }
        }
    }
    if (!member && nativeMembers.size===1) member=[...nativeMembers.values()][0];
    const verifiedLibraries = new Set(declaredLibraries);
    // A bare same-named definition is not proof of a C function-pointer binding.
    if (indirect && /\.(?:c|h|inc|inl)$/i.test(doc.uri.toString())) results.length = 0;
    const origin = getter ? getterContext(doc.getText(),getter) :
        receiver ? receiverContext(doc.getText(), receiver, offset, member?.type) : undefined;
    let inferredType = pei ? 'EFI_PEI_SERVICES' : origin?.type;
    if (!guid && !inferredType && !member && !origin?.guids.length && runtimeReceiver(text,offset,name,access))
        inferredType='EFI_RUNTIME_SERVICES';
    if (inferredType && member?.type !== inferredType) member = undefined;
    if (!inferredType && !member && indirect && !guid && !getter && !pei && !token.isCancellationRequested) {
        const leaf=/\b([A-Za-z_]\w*)[ \t\r\n]*(?:->|\.)\s*$/.exec(code(text).slice(0,offset));
        if (leaf) {
            const types=new Set<string>();
            for (const def of await nativeAt(doc.uri,doc.positionAt(leaf.index))) {
                const target=await source(def.uri);
                if (!target) continue;
                const contents=code(target.getText()), from=target.offsetAt(def.range.start);
                const nameAtTarget=new RegExp('^'+leaf[1]+'\\b').exec(contents.slice(from));
                const tail=contents.slice(from+leaf[1].length);
                if (!nameAtTarget || !/^\s*(?:[;=,)]|\[)/.test(tail)) continue;
                const type=/\b([A-Za-z_]\w*)\s*(?:(?:CONST|const|volatile|VOLATILE)\s+)*\*\s*(?:(?:CONST|const|volatile|VOLATILE)\s+)*$/.exec(contents.slice(Math.max(0,from-360),from))?.[1];
                const handle=/\b([A-Za-z_]\w*_HANDLE)\s+$/.exec(contents.slice(Math.max(0,from-240),from))?.[1];
                if (!type && !handle) continue;
                const nativeType=type ?? handle!;
                if (/^(?:VOID|void|const|CONST)$/i.test(nativeType)) continue;
                types.add(nativeType);
                nativeHeaders.set(target.uri.toString(),target);
            }
            if (types.size===1) inferredType=[...types][0];
        }
    }
    // The conventional DXE global can still be resolved in workspaces without a C index.
    if (!inferredType && !member) {
        if (receiver === 'gBS') inferredType = 'EFI_BOOT_SERVICES';
        // Require the canonical declaration's library header rather than
        // guessing that a private same-named variable holds an SMM service table.
        if (receiver === 'gSmst' && /^\s*#\s*include\s*<Library\/SmmServicesTableLib\.h>/m.test(code(text)))
            inferredType = 'EFI_SMM_SYSTEM_TABLE2';
        if (receiver === 'gMmst' && /^\s*#\s*include\s*<Library\/MmServicesTableLib\.h>/m.test(code(text)))
            inferredType = 'EFI_MM_SYSTEM_TABLE';
    }
    const guids = origin?.guids ?? [];
    if (guids.length) results.length = 0;
    const modules = new ModuleIndex(token,cache.moduleDirs);

    const candidates = candidateSearch(token,cache);
    const includes = new Set(Array.from(text.matchAll(/^[ \t]*#[ \t]*include[ \t]*[<"]([^>"]+)[>"]/gm),
        m => m[1].split('/').pop()?.toLowerCase()));
    const ranked = (all: vscode.Uri[], hint?: string) => {
        const terms = hint?.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/)
            .filter(t => t.length > 2 && !/^(efi|edkii|protocol|lenovo|uefi|interface|private)$/.test(t)) ?? [];
        const rank = (u: vscode.Uri) => {
            const path = u.toString().toLowerCase();
            const basename = path.split('/').pop();
            const bootService = hint === "EFI_BOOT_SERVICES" && /(?:uefispec\.h|dxemain\.c)$/i.test(path);
            return (includes.has(basename) ? 100 : 0) + (bootService ? 90 : 0) + terms.reduce((n, term) =>
                n + (basename?.includes(term) ? 12 : path.includes(term) ? 3 : 0), 0);
        };
        return all.map(uri => ({uri,score:rank(uri)})).sort((a,b)=>b.score-a.score).map(x=>x.uri);
    };
    let capped = false;
    let mapping: Promise<GuidMap> | undefined;
    const guidMap = () => mapping ??= (async () => {
        const hints = [guid ? name : guids[0],inferredType].filter((s):s is string=>!!s && /^[A-Za-z_]\w*$/.test(s));
        const result = cache.guids ?? await loadGuids(candidates,token,cache,hints);
        capped ||= result.capped;
        return result.db;
    })();
    const addDefinitions = (group:ReturnType<GuidMap['resolve']>)=>{
        for (const def of group.definitions) {
            results.push({file:def.file,position:new vscode.Position(def.line,def.column),name:def.name,reference:'GUID definition',
                reason:group.ambiguous ? 'Conflicting GUID definitions. Check the platform configuration.' : group.value ?? def.target});
        }
    };
    const scanFor = async (needles: string[], rankBy: string, fn: (d: SearchDocument) => void | Promise<void>,
        filter?: (u: vscode.Uri) => boolean, relevant?: (text:string) => boolean, prefilter = false,
        scope?:readonly vscode.Uri[]) => {
        const candidatesFound = await candidates(needles,false,scope);
        const ordered = ranked(filter ? candidatesFound.files.filter(filter) : candidatesFound.files, rankBy);
        const incomplete = await scan(ordered,needles,token,fn,candidatesFound.indexed,relevant,prefilter);
        capped ||= incomplete || candidatesFound.capped;
    };
    if (!inferredType && !member && !guid) {
        if (field) {
            const owner = receiverContext(text,field.owner,offset).type;
            if (owner) inferredType = await declaredInterface(doc,owner,scanFor,t=>interfaceFieldType(t,owner,field.name));
        } else if (receiver && !origin?.parameter && /^g[A-Z]/.test(receiver)) {
            inferredType = await declaredInterface(doc,receiver,scanFor,t=>externInterfaceType(t,receiver));
        }
    }
    let systemTableField: {root:string; field:string}|undefined;
    if (!inferredType && !member && !guid && field && isSystemTableReceiver(text,offset,field.owner)) {
        // Prefetch only for a plausible system-table route; verification of the
        // actual declaration and assignment below is still required.
        if (field.owner==='gST' || hasSystemTableDeclaration(text,field.owner))
            await candidates.prime([field.owner,'EFI_SYSTEM_TABLE',field.name]);
        if (await declaredInterface(doc,field.owner,scanFor,t=>hasSystemTableDeclaration(t,field.owner) ? 'EFI_SYSTEM_TABLE' : undefined)) {
            const types=new Set<string>();
            await scanFor(['EFI_SYSTEM_TABLE'],'EFI_SYSTEM_TABLE',d=>{
                const type=interfaceFieldType(d.getText(),'EFI_SYSTEM_TABLE',field.name);
                if (type) types.add(type);
            },u=>/\.(?:h|hpp|inc|inl)$/i.test(u.toString()),t=>t.includes(field.name) && t.includes('struct'),true);
            if (types.size===1) {
                inferredType=[...types][0];
                systemTableField={root:field.owner,field:field.name};
            }
        }
    }
    const runtime=(member?.type ?? inferredType)==='EFI_RUNTIME_SERVICES';
    const nestedCall=!runtime && !guid && indirect ? nestedProtocolCall(text,offset,name) : undefined;
    let nestedNames: string[]|undefined;
    if (nestedCall) {
        const type=nestedCall.type ?? (nestedCall.receiver && await declaredInterface(
            doc,nestedCall.receiver.ownerType,scanFor,t=>resolveReceiverPath(t,nestedCall.receiver!)));
        if (type) { inferredType=type; member=undefined; nestedNames=nestedCall.fields; }
    }
    // Knowing the interface type is not the same as knowing its GUID.
    // When GUID provenance is still missing, follow the exact typed member
    // path even if ordinary declaration lookup already established the type.
    if (!runtime && !guid && indirect && !guids.length) {
        const path = nestedNames ? nestedCall?.receiver : typedReceiverPath(text,offset);
        if (path) {
            const expectedType = member?.type ?? inferredType;
            const pathType = await declaredInterface(doc,path.ownerType,scanFor,s=>resolveReceiverPath(s,path));
            if (!expectedType && pathType) inferredType = pathType;
            if (pathType && (!expectedType || pathType===expectedType)) {
                const exact = new Set(receiverPathLookups(text,path));
                if (!exact.size && await modules.owned(doc.uri)) {
                    const callerPhase = await modules.phase(doc.uri);
                    const siblings = await modules.siblings(doc.uri,callerPhase);
                    if (siblings.length<=64) {
                        const leaf = path.fields[path.fields.length-1].name;
                        const incomplete = await scan(siblings,[path.ownerType],token,async d=>{
                            if (!await modules.link(doc.uri,d.uri,callerPhase)) return;
                            for (const value of receiverPathLookups(d.getText(),path)) exact.add(value);
                        },false,s=>s.includes(leaf) && /(?:Open|Handle|Locate)Protocol/.test(s));
                        if (incomplete) exact.clear();
                    }
                }
                if (exact.size===1) guids.push([...exact][0]);
            }
        }
    }
    const ppiType = isPpiType(member?.type ?? inferredType);
    const tableTypes = new Set<string>();
    const headerProtocolNames = new Set<string>();
    const nestedLayouts = new Map<string,NestedProtocolSlot>();
    const fields = new Map<vscode.Uri,EmbeddedField[]>();
    const descriptorFields = new Map<vscode.Uri,EmbeddedField[]>();
    const isHeader = (uri:vscode.Uri)=>/\.(?:h|hpp|inc|inl)$/i.test(uri.toString());
    const collectFields = (d:SearchDocument, type:string) => {
        if (SERVICE[type] || !d.getText().includes('struct')) return;
        if (ppiType) {
            const descriptors=embeddedFields(d.getText(),'EFI_PEI_PPI_DESCRIPTOR');
            if (descriptors.length) descriptorFields.set(d.uri,descriptors);
        }
        const entries = embeddedFields(d.getText(),type);
        if (entries.length) fields.set(d.uri,entries);
    };
    for (const header of nativeHeaders.values()) {
        const type=member?.type ?? inferredType;
        if (!type) continue;
        collectFields(header,type);
        if (memberInType(header.getText(),type,name)) for (const guid of code(header.getText()).matchAll(/\bextern\s+(?:CONST\s+|const\s+)?EFI_GUID\s+([A-Za-z_]\w*)\s*;/g))
            headerProtocolNames.add(guid[1]);
    }
    // Runtime writes identify the slot by name. A positional lookup would
    // find the DXE core's temporary "not available yet" template instead.
    if (!runtime && !member && inferredType) {
        const type = inferredType;
        const bases = new Set<string>();
        const matches = new Map<number,{type:string;index:number}>();
        const inCaller = nestedNames ? undefined : memberInType(doc.getText(),type,name);
        if (inCaller) matches.set(inCaller.index,inCaller);
        const check = (d:SearchDocument, t:string)=>{
            collectFields(d,t);
            const candidate = nestedNames ? undefined : memberInType(d.getText(),t,name);
            const slot = nestedNames && nestedProtocolSlot(d.getText(),t,nestedNames);
            if (slot) nestedLayouts.set(slot.indexes.join(','),slot);
            if (candidate || slot) {
                if (candidate) matches.set(candidate.index,candidate);
                for (const guid of code(d.getText()).matchAll(/\bextern\s+(?:CONST\s+|const\s+)?EFI_GUID\s+([A-Za-z_]\w*)\s*;/g)) headerProtocolNames.add(guid[1]);
            }
        };
        // Once the GUID is resolved, its providers and the header are independent.
        const known = guids.length === 1 ? (await guidMap()).resolve(guids[0],ppiType ? 'ppi' : 'protocol') : undefined;
        if (known && !known.ambiguous && known.names.length)
            await candidates.prime([type,...known.names]);
        const headerSearch = scanFor([type], type, d => {
            const base = interfaceAlias(d.getText(),type);
            if (base) bases.add(base);
            check(d,type);
        }, isHeader, text=>SERVICE[type] ? text.includes('struct') && text.includes(name)
            : text.includes('typedef') || text.includes('struct'));
        await Promise.all([headerSearch, known && !known.ambiguous && known.names.length ? candidates(known.names) : undefined]);
        if (bases.size===1 && !matches.size) {
            const base = [...bases][0];
            tableTypes.add(base);
            await scanFor([base],base,d=>check(d,base),isHeader,t=>t.includes('struct'));
        }
        if (matches.size === 1) member = [...matches.values()][0];
    }
    const nestedSlot=nestedLayouts.size===1 ? [...nestedLayouts.values()][0] : undefined;
    if (nestedNames && !nestedSlot) return {results:[],query:inferredType ?? name,capped,
        note:'Nested interface identified; exact member layout was not verified.'};
    // A call expression cannot be the selected registration table, slot or
    // concrete body. Only those reverse selections need the registration scan.
    const reverse = runtime || guid || indirect || directCall ? [] : await reverseTables(doc,offset,name,selectedMember,modules,scanFor,token);
    const bindingType = reverse.length ? undefined : member?.type ?? inferredType;
    if (bindingType) {
        const type = bindingType, index = member?.index;
        tableTypes.add(type);
        if (inferredType) tableTypes.add(inferredType);
        const bindingsFor = (text:string,external=false)=>[...tableTypes].flatMap(t=>nestedSlot ?
            nestedProtocolBindings(text,t,nestedSlot,external) : findBindings(text,t,name,index,external));
        const service = SERVICE[type];
        const mmMode = service?.role === 'MM_CORE_STANDALONE' ? await modules.mmMode(doc.uri) : undefined;
        // Traditional SMM's MM library obtains this table through MmBase. Its ABI
        // bridge is not a native standalone-MM provider in this caller's build.
        if (mmMode === 'traditional') return {results:[],query:name,capped,
            note:'Traditional SMM obtains gMmst through its MM Base provider; no native table binding verified.'};
        const phase: Phase | undefined = service?.phase ?? (ppiType ? 'PEI' : /(?:^|_)(?:SMM|MM)_/.test(type) ? 'SMM'
            : await modules.phase(doc.uri));
        const bootServices = type === 'EFI_BOOT_SERVICES';
        // The DXE core can define the boot services table and bodies in sibling folders.
        const relation = (table: vscode.Uri, body: vscode.Uri, install?: vscode.Uri) =>
            modules.link(table,body,phase,bootServices,install);
        const parameter = origin?.parameter;
        let route = origin?.forwardedFrom;
        if (!runtime && !guids.length && parameter) {
            const files = await modules.siblings(doc.uri,phase);
            const routes = new Set<string>();
            const incomplete = await scan(files,[parameter.name],token,d=>{
                for (const hit of forwardedLookups(d.getText(),parameter,type)) {
                    if (!guids.includes(hit.guid)) guids.push(hit.guid);
                    routes.add(hit.route);
                }
            });
            capped ||= incomplete;
            if (routes.size === 1) route = [...routes][0];
        }
        // If the receiver's provenance was not traced, an interface header,
        // caller INF dependency, and owning DEC can still identify the contract.
        // This is not evidence of which installed instance was returned.
        const declaredGuid = !guids.length && !ppiType && !service
            ? await modules.protocolContract(doc.uri,headerProtocolNames) : undefined;
        // For an exact nested slot the header and consuming INF can locate
        // the protocol's registrations without claiming instance selection.
        if (nestedSlot && declaredGuid) guids.push(declaredGuid);
        const lookupGuid = guids.length === 1 ? guids[0] : undefined;
        const ppiInstanceUnverified = ppiType && !guids.length;
        const aliases = new Map<string,string>();
        for (const lookup of guids) {
            const group = (await guidMap()).resolve(lookup,ppiType ? 'ppi' : 'protocol');
            if (group.ambiguous) { addDefinitions(group); continue; }
            for (const symbol of group.names) {
                const prefix = group.value ? lookup + ' · ' + group.value + ' → ' : '';
                aliases.set(symbol,prefix+symbol);
            }
        }
        if (guids.length && !aliases.size) return {results,query:lookupGuid ?? type,capped};
        const bindings: { d: SearchDocument; symbol: string; at: number; evidence?: string; install?: vscode.Uri; handle?: boolean; contract?:boolean; dynamicPpi?:boolean }[] = [];
        const ownership = !ppiType && !service && receiver && lookupGuid ? sameHandleOwnership(text,receiver,offset) : undefined;
        const anchorFields=new Set<string>();
        if (ownership && ownership.targetGuid===lookupGuid) {
            const local=handleRecoveryField(text,ownership);
            if (local) anchorFields.add(local);
            else await scanFor([ownership.recoveryMacro],ownership.recoveryMacro,async header=>{
                if (!await modules.link(doc.uri,header.uri,phase)) return;
                const field=handleRecoveryField(header.getText(),ownership);
                if (field) anchorFields.add(field);
            }, isHeader);
        }
        const anchor=anchorFields.size===1 ? [...anchorFields][0] : undefined;
        const anchorAliases = new Set<string>();
        if (anchor && ownership) {
            const accepted=(await guidMap()).resolve(ownership.anchorGuid,'protocol');
            if (!accepted.ambiguous) for (const name of accepted.names) anchorAliases.add(name);
        }
        const scope = new ImplementationScope(modules,doc.uri,phase,service?.role);
        const providerEvidence = new Map<string,ProviderEvidence>();
        const tableDecl = service ? new RegExp('\\b'+type+'\\b\\s*(?:(?:const|CONST|volatile|VOLATILE)\\s+)*(?:\\*\\s*)?[A-Za-z_]\\w*\\s*(?=[=;])') : undefined;
        const pending: {file:vscode.Uri; instance?:string; evidence:string; dynamicPpi?:boolean;
            copy?:{text:string; expr:string; offset:number; routes:ReturnType<typeof privateProtocolRoutes>; graph?:ReturnType<typeof privateProtocolListAnchor>}}[] = [];
        const variants: { d:SearchDocument; route:VariantInstall }[] = [];
        const variantGuids = new Set(aliases.keys());
        const hostCaller = await modules.hostOnly(doc.uri);
        const eligible = async (file:vscode.Uri) => {
            const evidence = await scope.provider(file);
            if (evidence) providerEvidence.set(file.toString(),evidence);
            return evidence;
        };
        const visibleFields = (d:SearchDocument,fieldType:string,known:Map<vscode.Uri,EmbeddedField[]>) => {
            const visible = embeddedFields(d.getText(),fieldType);
            const path = (u:vscode.Uri)=>(u.path ?? u.toString()).replace(/\\/g,'/').toLowerCase();
            const dir = path(d.uri).replace(/[^/]*$/,'');
            for (const [header,entries] of known) {
                // Identically named private structs in other drivers are unrelated.
                if (path(header).replace(/[^/]*$/,'')===dir) visible.push(...entries);
            }
            return visible;
        };
        const nested = async (d:SearchDocument,ppi?:ReturnType<typeof embeddedPpiRegistrations>) => {
            if (nestedSlot) return;
            const text=d.getText();
            const hits = embeddedBindings(text,visibleFields(d,type,fields),name,index,ppi);
            if (!hits.length || !await eligible(d.uri)) return;
            const registrationList=anchor && ownership && anchorAliases.size ? findProtocolRegistrations(text) : [];
            const sameModule=registrationList.length>0 && (doc.uri.toString()===d.uri.toString() || !!await modules.link(doc.uri,d.uri,phase));
            for (const c of hits) {
                if (guids.length && (!c.guid || !aliases.has(c.guid))) continue;
                const ownedHandle=!!(anchor && ownership && sameModule && registrationList.some(reg=>
                    reg.guid===c.guid && reg.offset===(c as typeof c & {registrationOffset?:number}).registrationOffset &&
                    sameHandleRegistration(text,reg,ownership,anchor,anchorAliases)));
                const evidence = (c.guid ? (aliases.get(c.guid) ?? c.guid)+' → ' : '') + c.instance;
                const contract = !!declaredGuid && c.guid===declaredGuid;
                bindings.push({d,symbol:c.name,at:c.offset,evidence:contract ? 'Caller INF/DEC contract: '+evidence : evidence,
                    handle:ownedHandle,contract,dynamicPpi:!!ppi});
            }
        };
        // A language server may have supplied the member index already. The
        // private struct containing this protocol can be in a different header.
        if (member && !service && !fields.size && (selectedMember || provider.length)) {
            await scanFor([type],type,d=>collectFields(d,type),isHeader,t=>t.includes('struct'));
        }
        if (systemTableField && !service && !ppiType) {
            const {root,field}=systemTableField;
            await scanFor([field],field,async d=>{
                const providerText=d.getText();
                const writes=installedSystemTableFields(providerText,root,field);
                if (!writes.length || !await eligible(d.uri)) return;
                const callbacks=embeddedBindings(providerText,visibleFields(d,type,fields),name,index);
                const direct=bindingsFor(providerText);
                for (const write of writes) {
                    const symbol=addressOf(write.interfaceText);
                    const slots=symbol ? direct.filter(c=>c.instance===symbol) :
                        callbacks.filter(c=>c.guid===write.guid && c.registrationOffset===write.offset &&
                            c.instance===write.interfaceText.replace(/[\s&()]/g,''));
                    for (const c of slots) bindings.push({d,symbol:c.name,at:c.offset,
                        evidence:'System table assignment: '+root+'->'+field+' → '+write.interfaceText+' ('+write.guid+')',contract:true});
                }
            },u=>!isHeader(u),t=>setsSystemTableField(t,root,field),true);
        }
        if (runtime) {
            // A driver can import gRT indirectly and never spell EFI_RUNTIME_SERVICES.
            const assignment=new RegExp('\\b'+name+'\\s*=(?!=)');
            await scanFor([name],name,async d=>{
                const writes=runtimeBindings(d.getText(),name);
                if (!writes.length || !await eligible(d.uri)) return;
                for (const write of writes) bindings.push({d,symbol:write.name,at:write.offset,
                    evidence:write.instance+' assignment (active driver not verified)'});
            },u=>!isHeader(u),t=>(t.includes('gRT') || t.includes('RuntimeServices')) &&
                t.includes('=') && assignment.test(code(t)),true);
        }
        // Resolve a known GUID to an installed instance before considering its member.
        else if (!systemTableField || !bindings.length) await scanFor(guids.length ? [...aliases.keys()] : [...tableTypes], lookupGuid ? type + '_' + lookupGuid : type, async d => {
            const text = d.getText();
            if (!guids.length) {
                const candidates = bindingsFor(text);
                if (!candidates.length || !await eligible(d.uri)) return;
                const owner = providerEvidence.get(d.uri.toString());
                const evidence = service && (owner?.core ? service.role+' table' : 'table owner not verified');
                const registered=declaredGuid && mayRegister(text) ? new Set(findProtocolRegistrations(text)
                    .filter(r=>r.guid===declaredGuid && !r.marker).map(r=>addressOf(r.interfaceText)).filter(Boolean)) : undefined;
                candidates.forEach(c => {
                    const contract=!!registered?.has(c.instance);
                    bindings.push({d, symbol:c.name, at:c.offset, evidence:contract ? 'Caller INF/DEC contract: '+declaredGuid : evidence,contract});
                });
                return;
            }
            const dynamicPpis = ppiType && text.includes("InstallPpi") && text.includes("->")
                ? embeddedPpiRegistrations(text,visibleFields(d,"EFI_PEI_PPI_DESCRIPTOR",descriptorFields)).filter(r=>aliases.has(r.guid)) : [];
            const installs = ppiType ? [
                ...findInstalledPpis(text).map(hit=>({...hit,interfaceText:undefined,marker:!hit.instance,dynamicPpi:false})),
                ...dynamicPpis.map(reg=>({...reg,instance:addressOf(reg.interfaceText),dynamicPpi:true})),
            ] :
                findProtocolRegistrations(text).map(reg => ({...reg,instance:addressOf(reg.interfaceText),dynamicPpi:false}));
            const matching = installs.filter(install=>aliases.has(install.guid));
            const dispatched = !ppiType && !service && !nestedSlot ? variantInstalls(text,variantGuids,tableTypes,name) : [];
            if ((!matching.length && !dispatched.length) || !await eligible(d.uri)) return;
            if (dispatched.length && await modules.owned(d.uri)) variants.push(...dispatched.map(route=>({d,route})));
            if (!matching.length) return;
            const candidates = bindingsFor(text);
            if (!ppiType && matching.some(r=>!r.instance)) await nested(d);
            if (dynamicPpis.length) await nested(d,dynamicPpis);
            for (const install of matching) {
                const guid = install.guid;
                let instance = install.instance;
                if (!instance && install.interfaceText && !install.marker) {
                    const expr = install.interfaceText;
                    if (!/(?:->|\.)/.test(expr)) continue;
                    instance = nestedSlot ? undefined : embeddedTemplate(text,expr,install.offset,type,undefined,name);
                    if (!instance) {
                        pending.push({file:d.uri,evidence:aliases.get(guid)+' → '+expr,
                            copy:{text,expr,offset:install.offset,routes:ppiType ? [] :
                                privateProtocolRoutes(text,expr,install.offset,visibleFields(d,type,fields)),
                                graph:!ppiType && nestedSlot ? privateProtocolListAnchor(text,expr,install.offset,visibleFields(d,type,fields),nestedSlot) : undefined},dynamicPpi:install.dynamicPpi});
                        continue;
                    }
                }
                if (!instance) {
                    results.push({file: d.uri, position: d.positionAt(install.offset), name: guid,
                        registration: true, marker: true, reason: ppiType ? 'PEI PPI descriptor: NULL interface, no function body'
                            : 'Protocol registration: NULL interface, no function body'});
                    continue;
                }
                const evidence = (route ? route + ' → ' : '') + aliases.get(guid) +
                    (ppiType ? ' → installed PPI ' : ' → installed protocol ') + instance;
                const local = candidates.filter(c => c.instance === instance);
                for (const c of local) bindings.push({d, symbol:c.name, at:c.offset, evidence,dynamicPpi:install.dynamicPpi});
                if (!local.length) pending.push({file:d.uri, instance, evidence,dynamicPpi:install.dynamicPpi});
            }
        }, undefined, guids.length ? mayRegister : text => text.includes('=') &&
            (!tableDecl || tableDecl.test(code(text))));
        if (!guids.length && !bindings.length && !ppiType && !service) {
            const owners = [...new Set([...fields.values()].flat().map(f=>f.owner))];
            if (owners.length) await scanFor(owners,type,nested,u=>!isHeader(u),
                t=>t.includes('=') && t.includes('{'),true);
        }
        if (pending.length) {
            const files = new Map<string,vscode.Uri>();
            for (const item of pending) {
                if (token.isCancellationRequested) break;
                for (const file of await modules.siblings(item.file,phase)) files.set(file.toString(),file);
            }
            const incomplete = await scan([...files.values()],[...tableTypes],token,async d=>{
                const external = bindingsFor(d.getText(),true);
                for (const item of pending) {
                    const copy = item.copy;
                    const target = copy ? (nestedSlot ? undefined : embeddedTemplate(copy.text,copy.expr,copy.offset,type,d.getText(),name)) : item.instance;
                    if (!target || !await eligible(d.uri) || !await modules.link(item.file,d.uri,phase)) continue;
                    const candidates = copy ? bindingsFor(d.getText()) : external;
                    for (const c of candidates) if (c.instance===target)
                        bindings.push({d,symbol:c.name,at:c.offset,evidence:item.evidence,install:item.file,dynamicPpi:item.dynamicPpi});
                }
            });
            capped ||= incomplete;
        }
        // The installer may pass its exact private object to an initializer
        // in the same INF. Keep the helper and the concrete table in the
        // same compatible build context; a conditional copy is evidence of
        // a source binding, not evidence of the selected runtime instance.
        for (const item of pending) {
            if (token.isCancellationRequested) break;
            const copy = item.copy;
            if (!copy || ppiType || service || !await modules.owned(item.file)) continue;
            const plans = initializerCalls(copy.text,copy.expr,copy.offset,name);
            if (!plans.length && !copy.routes.length && !copy.graph) continue;
            const siblings = await modules.siblings(item.file,phase);
            const docs = new Map<string,SearchDocument>();
            const sameFile = (u:vscode.Uri,v:vscode.Uri)=>u.toString()===v.toString();
            capped = await scan([item.file,...siblings.slice(0,63)],
                [...plans.map(p=>p.name),...copy.routes.map(r=>r.name),...tableTypes,...(copy.graph ? [copy.graph.owner,copy.graph.installer] : [])],token,
                d=>{docs.set(d.uri.toString(),d);}) || siblings.length>63 || capped;
            const headers:string[] = [];
            if (copy.graph || copy.routes.some(r=>r.list)) {
                for (const uri of fields.keys()) {
                    if (!await modules.link(item.file,uri,phase)) continue;
                    const header = await source(uri);
                    if (header) headers.push(header.getText());
                }
            }
            if (copy.graph && nestedSlot) {
                const graphDocs=[...docs.values()].map(d=>({d,name:d.uri.toString(),text:d.getText()}));
                const installer=graphDocs.find(f=>sameFile(f.d.uri,item.file));
                if (installer) for (const table of tableTypes) {
                    const linked=new Map(graphDocs.map(f=>[f.name,f.d]));
                    for (const slot of privateProtocolListBindings(copy.graph,installer,graphDocs,headers,table,name,nestedSlot)) {
                        if (token.isCancellationRequested) break;
                        const target=linked.get(slot.file.name);
                        const via=slot.via.map(f=>linked.get(f.name)?.uri);
                        if (!target || !via.every((u):u is vscode.Uri=>!!u) ||
                            !await eligible(target.uri) || !await modules.link(item.file,target.uri,phase,false,undefined,via)) continue;
                        bindings.push({d:target,symbol:slot.name,at:slot.offset,install:item.file,
                            evidence:item.evidence+' -> '+nestedSlot.fields.join('.')+' -> '+slot.route});
                    }
                }
            }
            for (const helper of docs.values()) {
                if (token.isCancellationRequested) break;
                const helperText = helper.getText();
                for (const route of copy.routes) {
                    const slots = [...tableTypes].flatMap(t=>privateProtocolRouteBindings(
                        route,helperText,t,name,index,headers,!sameFile(item.file,helper.uri),nestedSlot));
                    if (!slots.length || !await eligible(helper.uri) || !await modules.link(item.file,helper.uri,phase)) continue;
                    for (const slot of slots) bindings.push({d:helper,symbol:slot.name,at:slot.offset,
                        install:item.file,evidence:item.evidence+' -> '+slot.route});
                }
                const templates = nestedSlot ? [] : initializerTemplates(plans,helperText,tableTypes,sameFile(helper.uri,item.file));
                for (const template of templates) for (const d of docs.values()) {
                    if (!d.getText().includes(template.instance)) continue;
                    const slots = bindingsFor(d.getText(),!sameFile(d.uri,helper.uri)).filter(c=>c.instance===template.instance);
                    if (!slots.length || !await eligible(d.uri) ||
                        !await modules.link(item.file,d.uri,phase,false,helper.uri)) continue;
                    const evidence = item.evidence + ' -> ' + template.helper + ' -> ' + template.instance +
                        (template.guard ? ' (when '+template.guard+')' : '');
                    for (const slot of slots) bindings.push({d,symbol:slot.name,at:slot.offset,evidence,install:item.file});
                }
            }
        }

        // A provider may select both GUID and table size at runtime, then
        // copy a typed template forwarded through a creation record.
        if (variants.length > 8) capped = true;
        for (const {d:installer,route:variant} of variants.slice(0,8)) {
            if (token.isCancellationRequested) break;
            const files = await modules.siblings(installer.uri,phase);
            const id = installer.uri.toString();
            const docs = new Map<string,SearchDocument>([[id,installer]]);
            capped = await scan(files.slice(0,64),[variant.name,variant.owner,...tableTypes],token,
                d=>{docs.set(d.uri.toString(),d);}) || files.length>64 || capped;
            const sources = [...docs].map(([key,d])=>({key,text:d.getText()}));
            for (const hit of variantTemplates(sources,id,variant)) {
                const seed = docs.get(hit.key)!;
                const via = hit.via ? [docs.get(hit.via.key)!.uri] : [];
                for (const d of docs.values()) {
                    if (!d.getText().includes(hit.instance)) continue;
                    const candidates = bindingsFor(d.getText(),d!==seed).filter(c=>c.instance===hit.instance);
                    if (!candidates.length || !await eligible(d.uri) ||
                        !await modules.link(installer.uri,d.uri,phase,false,seed.uri,via)) continue;
                    const evidence = (route ? route + " -> " : "") + aliases.get(variant.guid) +
                        " -> installed " + variant.interfaceText + " via " + variant.name +
                        (hit.via ? " / " + hit.via.name : "") + " -> template " + hit.instance;
                    for (const c of candidates) bindings.push({d,symbol:c.name,at:c.offset,evidence,install:installer.uri});
                }
            }
        }
        // Every discovery path feeds the same evidence ranking. Paths are
        // only a stable tie-breaker, never evidence of a matching build.
        const compare = (a?:vscode.Uri,b?:vscode.Uri) => compareProviderEvidence(
            a && providerEvidence.get(a.toString()),b && providerEvidence.get(b.toString()));
        bindings.sort((a,b)=>Number(!!b.handle)-Number(!!a.handle) || compare(a.d.uri,b.d.uri) || Number(!!b.contract)-Number(!!a.contract) || a.d.uri.toString().localeCompare(b.d.uri.toString()) || a.at-b.at);
        const contractBindings=new Set(bindings.filter(b=>b.contract).map(b=>b.d.uri.toString()+':'+b.d.positionAt(b.at).line));
        const contractRank=(loc?:vscode.Location)=>Number(!!loc && contractBindings.has(loc.uri.toString()+':'+loc.range.start.line));
        const unresolved = new Map<string, {binding: vscode.Location; reason: string; install?:vscode.Uri; resolution?:Hit['resolution']; dynamicPpi?:boolean}[]>();
        const callbackBodies = (d:SearchDocument,symbol:string,includeStatic=true) => {
            const bodies=findCBodies(d.getText(),symbol,includeStatic);
            return runtime ? bodies.filter(pos=>sourceBranch(d.getText(),pos)!=='disabled') : bodies;
        };
        let bindingQueries = 0;
        for (const { d, symbol, at: bindingOffset, evidence, install, handle, dynamicPpi } of bindings.slice(0, MAX_BINDINGS)) {
            if (token.isCancellationRequested) break;
            const binding = new vscode.Location(d.uri, d.positionAt(bindingOffset));
            const reason = (handle ? 'Connected Handle and owning module: ' : '') + (phase ? phase + ' · ' : '') + (evidence ? evidence + ' → ' : '') + type + '.' + name + ' → ' + symbol +
                (dynamicPpi ? ' (active build / runtime PPI instance not verified)' :
                    ppiInstanceUnverified ? ' (runtime PPI instance not verified)' :
                    !ppiType && !service && !handle ? ' (runtime instance not verified)' :
                    service?.role === 'MM_CORE_STANDALONE' && !mmMode ? ' (native MM table; caller MM environment not verified)' : '');
            const resolution = handle ? 'handle-binding' : runtime || (!ppiType && !service) ? 'interface-candidate' : undefined;
            const local = callbackBodies(d,symbol);
            if (local.length) {
                local.forEach(offset => push(d, offset, symbol, reason, binding, ppiType && !ppiInstanceUnverified && !dynamicPpi, resolution));
                continue;
            }
            let verified = false;
            const defs = bindingQueries++ < MAX_BINDING_QUERIES ? await nativeAt(d.uri,binding.range.start) : [];
            for (const def of defs) {
                const link = await relation(d.uri,def.uri,install);
                if (!link) continue;
                const target = await source(def.uri);
                if (!target) continue;
                for (const offset of callbackBodies(target,symbol,false)) {
                    if (target.positionAt(offset).line === def.range.start.line) {
                        push(target, offset, symbol, link + ' · ' + reason, binding, ppiType && !ppiInstanceUnverified && !dynamicPpi, resolution);
                        verified = true;
                    }
                }
            }
            if (!verified) unresolved.set(symbol, [...(unresolved.get(symbol) ?? []), {binding, reason, install, resolution,dynamicPpi}]);
        }
        const checkBody = async (d: SearchDocument) => {
            for (const [symbol, locations] of unresolved) {
                if (!d.getText().includes(symbol)) continue;
                for (const offset of callbackBodies(d,symbol,false)) {
                    for (const {binding, reason, install, resolution,dynamicPpi} of locations) {
                        const link = await relation(binding.uri,d.uri,install);
                        if (link) push(d, offset, symbol, 'Workspace candidate: ' + link + ' · ' + reason, binding, ppiType && !ppiInstanceUnverified && !dynamicPpi, resolution);
                    }
                }
            }
        };
        if (unresolved.size) {
            const files = new Map<string,vscode.Uri>();
            let needWorkspace = false;
            for (const locations of unresolved.values()) {
                for (const {binding} of locations) {
                    if (!await modules.owned(binding.uri)) { needWorkspace = true; break; }
                    for (const uri of await modules.siblings(binding.uri,phase)) files.set(uri.toString(),uri);
                }
                if (needWorkspace) break;
            }
            const names = [...unresolved.keys()];
            if (needWorkspace) await scanFor(names,names.join('_'),checkBody);
            else capped = await scan([...files.values()],names,token,checkBody) || capped;
            // Some protocols delegate slots to a LibraryClass linked by the
            // installing driver. Only try these for slots missing a module body.
            if (!ppiType && !service && !capped) {
                const resolved = new Set(results.map(hit=>hit.binding));
                const missing = new Map<string,{uri:vscode.Uri;symbols:Set<string>}>();
                for (const [symbol,locations] of unresolved) for (const {binding} of locations) {
                    if (resolved.has(binding)) continue;
                    const key = binding.uri.toString();
                    if (!missing.has(key)) missing.set(key,{uri:binding.uri,symbols:new Set()});
                    missing.get(key)!.symbols.add(symbol);
                }
                for (const {uri,symbols} of missing.values()) {
                    if (token.isCancellationRequested) break;
                    for (const hit of await libraryCallbacks(modules,uri,doc.uri,[...symbols],scanFor)) {
                        if (!hostCaller && await modules.hostOnly(hit.d.uri)) continue;
                        for (const {binding,reason} of unresolved.get(hit.symbol) ?? []) {
                            if (binding.uri.toString()===uri.toString() && !resolved.has(binding))
                                push(hit.d,hit.offset,hit.symbol,hit.evidence+' · '+reason,binding,false,'interface-candidate');
                        }
                    }
                }
            }
        }
        // External bodies can be discovered later than local bodies. Preserve
        // the same ordering on the final hits and keep marker rows below methods.
        results.sort((a,b)=>Number(b.resolution==='handle-binding')-Number(a.resolution==='handle-binding') ||
            Number(!!b.binding)-Number(!!a.binding) || compare(a.binding?.uri,b.binding?.uri) || contractRank(b.binding)-contractRank(a.binding) ||
            a.file.toString().localeCompare(b.file.toString()) || a.position.line-b.position.line || a.position.character-b.position.character);
        const unresolvedTarget = unresolved.size === 1 ? [...unresolved.keys()][0] : undefined;
        return { results, query: unresolvedTarget ?? lookupGuid ?? (runtime ? name : type), capped: capped || bindings.length > MAX_BINDINGS,
            note:results.length ? undefined : !bindings.length
                ? (lookupGuid ? (ppiType ? 'PPI GUID traced; no matching installed source binding verified in this workspace.' :
                    'GUID traced; no eligible installed member binding verified.') : 'Interface identified; receiver or provider binding not verified.')
                : 'Member binding found; no matching function body verified.' };
    }
    if (guid || reverse.length) {
        results.length = 0;
        const db = await guidMap();
        const hint = /_PPI_GUID$/i.test(name) ? 'ppi' : /_PROTOCOL_GUID$/i.test(name) ? 'protocol' : undefined;
        const groupKeys = new Map(reverse.map(r=>[r.kind+':'+r.guid,r]));
        const groups = guid ? [db.resolve(name,hint)] : [...groupKeys.values()].map(r=>db.resolve(r.guid,r.kind));
        const registrations: Registration[] = [];
        const consumers: Hit[] = [];
        const symbols = new Map<string,string>();
        const accept = (symbol:string,kind:Domain) => symbols.has(kind+':'+symbol);
        const valueOf = (symbol:string,kind:Domain) => symbols.get(kind+':'+symbol) ?? '';
        for (const group of groups) {
            if (group.ambiguous) continue;
            for (const kind of ['ppi','protocol'] as const) {
                if (group.domain && group.domain !== kind) continue;
                for (const symbol of group.names) symbols.set(kind+':'+symbol,group.value ? ' · '+group.value : '');
            }
        }
        const words = [...new Set(groups.filter(g=>!g.ambiguous).flatMap(g=>g.names))];
        if (!words.length) {
            groups.forEach(addDefinitions);
            return {results,query:name,capped};
        }
        const relevant = (d:SearchDocument,kind:Domain,symbol:string,instance?:string) =>
            accept(symbol,kind) && (guid || reverse.some(r=>r.guid===symbol && r.kind===kind &&
                r.instance===instance && r.doc.uri.toString()===d.uri.toString()));
        const hostCaller = await modules.hostOnly(doc.uri);
        // CallerId is module-specific. Only treat a marker in this translation unit as evidence.
        await scanFor(words, name, async d => {
            const text = d.getText();
            for (const hit of findGuidLookups(text)) {
                const kind = hit.ppi ? 'ppi' : 'protocol';
                if (!accept(hit.guid,kind)) continue;
                consumers.push({file:d.uri,position:d.positionAt(hit.offset),name:hit.guid,reference:'lookup',
                    reason:hit.api+valueOf(hit.guid,kind)});
            }
            if (!mayRegister(text) || (!hostCaller && await modules.hostOnly(d.uri))) return;
            for (const hit of findInstalledPpis(text)) {
                if (!relevant(d,'ppi',hit.guid,hit.instance) || !await modules.accepts(d.uri,'PEI')) continue;
                if (hit.instance) registrations.push({doc:d,instance:hit.instance,guid:hit.guid,kind:'ppi'});
                results.push({file: d.uri, position: d.positionAt(hit.offset), name:hit.guid, registration: true, marker: !hit.instance,
                    reason: (hit.instance ? 'PEI PPI registration; interface: ' + hit.instance
                        : 'PEI PPI descriptor: NULL interface, no function body') + valueOf(hit.guid,'ppi')});
            }
            for (const hit of findProtocolRegistrations(text)) {
                const instance = addressOf(hit.interfaceText);
                if (!relevant(d,'protocol',hit.guid,instance)) continue;
                if (instance) registrations.push({doc:d,instance,guid:hit.guid,kind:'protocol'});
                results.push({ file: d.uri, position: d.positionAt(hit.guidOffset), name:hit.guid, registration: true,
                    reason: hit.marker ? 'Marker registration: NULL interface, no function body'
                        : 'Registration by GUID symbol; interface: ' + hit.interfaceText.replace(/\s+/g,' ').slice(0,180)+valueOf(hit.guid,'protocol'),
                    marker: hit.marker });
            }
        }, name === 'gEfiCallerIdGuid' ? uri => uri.toString() === doc.uri.toString() : undefined,
            text=>mayRegister(text) || /LocatePpi|(?:Locate|Open|Handle)Protocol/.test(text));
        const targets: Hit[] = [];
        const fields = new Map<string,string[]>();
        const seen = new Set<string>();
        for (const {doc:entry,instance,guid:installed,kind} of registrations) {
            const id = entry.uri.toString() + ':' + instance + ':' + installed;
            if (seen.has(id) || token.isCancellationRequested) continue;
            seen.add(id);
            const phase = kind === 'ppi' ? 'PEI' : await modules.phase(entry.uri);
            const owned = await modules.owned(entry.uri);
            // Only enumerate siblings if a table or implementation actually lives elsewhere.
            let siblings: Promise<vscode.Uri[]> | undefined;
            // Never use a different module's copy of an identically named table.
            const inProvider = async (words:string[],visit:(d:SearchDocument)=>void) => {
                if (owned) capped = await scan(await (siblings ??= modules.siblings(entry.uri,phase)),words,token,visit) || capped;
                else await scanFor(words,instance,async d=>{
                    if (d.uri.toString() !== entry.uri.toString() && await modules.link(entry.uri,d.uri,phase)) visit(d);
                });
            };
            // reverseTables already proved the exact installed table, including its
            // selected slot. Do not re-open/reparse it or enumerate siblings again.
            const matches = reverse.filter(r=>r.kind===kind && r.guid===installed && r.instance===instance &&
                r.doc.uri.toString()===entry.uri.toString());
            const tables: {d:SearchDocument; table:ProtocolTable; callback?:string}[] =
                matches.map(r=>({d:r.tableDoc,table:r.table,callback:r.callback}));
            const collect = (d:SearchDocument) => {
                for (const table of protocolTables(d.getText(),instance,d !== entry)) tables.push({d,table});
            };
            if (guid) {
                collect(entry);
                if (!tables.length) await inProvider([instance],collect);
            }
            for (const {d,table,callback} of tables) {
                const reason = (phase ? phase + ' · ' : '') + installed + ' → ' + instance + ' (' + table.type + ')' + valueOf(installed,kind);
                targets.push({file:d.uri,position:d.positionAt(table.offset),name:instance,reason,table:true});
                const names = new Set(callback ? [callback] : table.slots.map(slot=>slot.name));
                if (!names.size || token.isCancellationRequested) continue;
                if (!selectedMember && !fields.has(table.type) && table.slots.some(slot=>slot.index !== undefined)) {
                    const candidates = new Set<string>();
                    const readLayout = (src:SearchDocument) => {
                        for (const l of layouts(src.getText(),table.type)) candidates.add(l.fields.map(f=>f.name).join(','));
                    };
                    readLayout(d);
                    await scanFor([table.type],table.type,readLayout,u=>/\.(?:h|hpp|inc|inl)$/i.test(u.toString()),
                        text=>text.includes('struct'));
                    fields.set(table.type,candidates.size === 1 ? [...candidates][0].split(',') : []);
                }
                const addBodies = (src:SearchDocument, symbols:Set<string>, external:boolean) => {
                    for (const fn of functionBodies(src.getText(),symbols,external)) {
                        const slots = table.slots.filter(x=>x.name===fn.name && (!selectedMember ||
                            (x.member ? x.member===name : x.index===selectedMember.index)));
                        if (!slots.length) continue;
                        const members = slots.map(x=>x.member ?? fields.get(table.type)?.[x.index!]).filter(Boolean);
                        targets.push({file:src.uri,position:src.positionAt(fn.offset),name:fn.name,
                            member:selectedMember ? name : members.join(', '),
                            bindingSites:slots.map(slot=>({
                                location:new vscode.Location(d.uri,d.positionAt(slot.offset)),
                                label:slot.member ?? fields.get(table.type)?.[slot.index!] ?? (selectedMember ? name : fn.name),
                                reason:reason+' → '+fn.name,
                            })),
                            reason:selectedMember ? reason + ' · source binding; runtime instance not verified' : reason});
                        if (!external) names.delete(fn.name);
                    }
                };
                addBodies(d,names,false);
                if (names.size) {
                    if (d !== entry && await modules.link(d.uri,entry.uri,phase)) addBodies(entry,names,true);
                    const external:SearchDocument[] = [];
                    await inProvider([...names],src=>{
                        if (src.uri.toString() !== d.uri.toString()) external.push(src);
                    });
                    for (const src of external) {
                        if (await modules.link(d.uri,src.uri,phase,false,entry.uri)) addBodies(src,names,true);
                    }
                }
            }
        }
        // The selected token determines the primary result, not whether the
        // provider happened to register a PEI PPI or a DXE protocol.
        if (selectedMember) {
            const methods = targets.filter(hit=>!hit.table);
            results.unshift(...methods);
            results.push(...targets.filter(hit=>hit.table));
        } else if (!guid && registrations.some(r=>r.kind==='protocol')) results.unshift(...targets);
        else results.push(...targets);
        groups.forEach(addDefinitions);
        results.push(...consumers);
        return {results,query:name,capped};
    } else if (!indirect) {
        const macroHeaders=cache.macroHeaders ??= new MacroHeaderCache();
        const inlines=new Map<SearchDocument,number[]>();
        const macros=await macroTargets(doc,offset,name,modules,scanFor,u=>macroHeaders.read(u,token),token,
            directCall ? d=>{
                const bodies=inlineHeaderBodies(d.getText(),name);
                if (bodies.length) inlines.set(d,bodies);
            } : undefined);
        if (macros.length) return {results:macros.map(m=>({file:m.d.uri,position:m.d.positionAt(m.offset),
            name:m.name,reason:m.reason,reference:m.definition ? 'macro definition' as const : undefined})),query:name,capped};
        const local = callSyntax ? localBodies : findCBodies(text,name).filter(pos=>sourceBranch(text,pos)!=='disabled');
        if (local.length) {
            results.length = 0;
            local.forEach(pos=>push(doc,pos,name,sourceBranch(text,pos)==='plain' ? 'Function body in current file' :
                'Workspace candidate: body in current file; active preprocessor branch not verified'));
        } else {
            const inlineCount=[...inlines.values()].reduce((n,body)=>n+body.length,0);
            if (inlineCount) {
                results.length=0;
                for (const [d,positions] of inlines) for (const pos of positions) push(d,pos,name,inlineCount===1 ?
                    'Static inline definition in a directly included header' :
                    'Workspace candidate: multiple directly included inline bodies');
                return {results,query:name,capped};
            }
            const phase = await modules.phase(doc.uri);
            const owned = await modules.owned(doc.uri);
            const definitions = results.splice(0);
            const nativeHits=[...new Map(definitions.map(h=>[h.file.toString()+':'+h.position.line+':'+h.position.character,h])).values()];
            const nativeLocations=new Set(provider.map(definitionLocationKey));
            // F12 can open a unique verified ordinary body early only when
            // the same INF independently covers both [Sources]. A known
            // library declaration and a foreign INF must take the library lane.
            const fast=nativeHits.length===1 && nativeLocations.size===1 && directCall && !declaredLibraries.size &&
                owned && !token.isCancellationRequested && await sameCallingSources(modules,doc.uri,nativeHits[0].file);
            if (fast) return {results:[{...nativeHits[0],reason:'VS Code definition; function body in the calling INF'}],query:name,capped:false};
            let unresolvedLibraryNote:string|undefined;
            const target = !owned && await nativeMakeTarget(doc.uri,token);
            if (target) {
                await scanFor([name],name,d=>{
                    for (const body of findCBodies(d.getText(),name,false)) if (sourceBranch(d.getText(),body)!=='disabled')
                        push(d,body,name,'Workspace candidate: '+target.provenance(d.uri)+'; host build not verified');
                },u=>target.accepts(u));
                return {results,query:name,capped,note:!results.length ?
                    'No function body found in the make target. An external library or a conditional macro may supply it; unrelated firmware bodies excluded.' :
                    undefined};
            }
            if (owned) {
                const files = await modules.siblings(doc.uri,phase);
                capped = await scan(files,[name],token,d=>{
                    const text=d.getText();
                    for (const body of findCBodies(text,name,false)) {
                        const state=sourceBranch(text,body);
                        if (state!=='disabled') push(d,body,name,state==='plain' ? 'Function body in the calling module' :
                            'Workspace candidate: body in calling INF; active preprocessor branch not verified');
                    }
                });
            }
            // A reported library instance outranks a same-named language-server
            // target only when the enabled report still matches the calling INF,
            // its architecture, the selected library INF, and one callable body.
            if (!results.length && owned && !capped && vscode.workspace.isTrusted &&
                doc.uri.scheme === 'file' && callSyntax) {
                const folder=vscode.workspace.getWorkspaceFolder(doc.uri);
                const setting=folder?.uri.scheme==='file' &&
                    vscode.workspace.getConfiguration('biosBuddy.implementation',doc.uri).get<string>('buildReport','');
                if (setting && typeof setting==='string') {
                    const owners=await modules.sourceOwners(doc.uri);
                    const dirtyFiles=vscode.workspace.textDocuments.filter(d=>d.isDirty && d.uri.scheme==='file').map(d=>d.uri.fsPath);
                    const hit=await resolveBuildLibrary({
                        root:folder!.uri.fsPath,report:setting,caller:doc.uri.fsPath,callerText:doc.getText(),
                        verifiedLibraryClasses: verifiedLibraries,
                        ownerFiles:owners.filter(u=>u.scheme==='file').map(u=>u.fsPath),name,
                        dirtyFiles,cache:cache.buildReport ??= new BuildReportCache(),
                        cancelled:()=>token.isCancellationRequested,
                    });
                    if (hit) {
                        const target=await source(vscode.Uri.file(hit.file));
                        if (target && !target.isDirty && findCBodies(target.getText(),name,false).includes(hit.offset)) {
                            const display=(file:string)=>vscode.workspace.asRelativePath(vscode.Uri.file(file));
                            push(target,hit.offset,name,'Configured EDK II build report ['+hit.arch+']: '+hit.library+
                                ' → '+display(hit.provider)+'; caller '+display(hit.owner)+'; report '+display(hit.report),undefined,false,'build-library');
                        }
                    }
                }
            }
            // A LibraryClass gives source candidates even without a selected
            // platform build. Check declaration, exact provider INF ownership,
            // caller module type and any architecture evidence we actually have.
            if (!results.length && callSyntax) {
                const wanted=includedLibraryClasses(text);
                const directlyIncluded=new Set(wanted);
                const fromHeader=libraryHeaderClass(doc.uri);
                if (fromHeader && hasCPrototype(text,name)) declaredLibraries.add(fromHeader);
                if (owned) for (const lib of await modules.libraryDependencies(doc.uri)) wanted.add(lib);
                const canonicalHeaders=new Map<string,boolean>();
                for (const contract of await modules.libraryContracts(doc.uri,wanted)) {
                    const header=await source(contract.header);
                    canonicalHeaders.set(contract.library,!!header && (canonicalHeaders.get(contract.library) ?? true));
                    if (header && hasCPrototype(header.getText(),name)) declaredLibraries.add(contract.library);
                }
                // A read DEC header without the symbol rules out this class
                // unless the caller explicitly included an alternate header.
                const directPending=new Set([...directlyIncluded].filter(lib=>!declaredLibraries.has(lib)));
                const directDeclarations=owned && directPending.size
                    ? await modules.libraryDirectDeclarations(doc.uri,text,directPending,s=>hasCPrototype(s,name)) : undefined;
                for (const lib of directDeclarations?.declared ?? []) declaredLibraries.add(lib);
                const missingDeclaration=(lib:string)=>wanted.has(lib) && !declaredLibraries.has(lib) && !directDeclarations?.covered.has(lib) &&
                    (directlyIncluded.has(lib) || canonicalHeaders.get(lib)!==true);
                const folder=vscode.workspace.getWorkspaceFolder(doc.uri);
                const inFolder=(u:vscode.Uri)=>!folder ||
                    vscode.workspace.getWorkspaceFolder(u)?.uri.toString()===folder.uri.toString();
                if ([...wanted].some(missingDeclaration)) {
                    await scanFor([name],name,d=>{
                        const lib=libraryHeaderClass(d.uri);
                        if (lib && hasCPrototype(d.getText(),name)) declaredLibraries.add(lib);
                    }, u=>{
                        const lib=libraryHeaderClass(u);
                        return !!lib && missingDeclaration(lib) && inFolder(u);
                    });
                }
                const inferred = new Map<string,import('./uefiModules').LibraryInclude>();
                if (!declaredLibraries.size && owned && !token.isCancellationRequested) {
                    const includes=await modules.libraryIncludes(doc.uri,text,s=>hasCPrototype(s,name));
                    if (includes.length && !await modules.libraryConsumerScope(doc.uri)) {
                        const traced=includes.map(m=>m.library+' ('+
                            vscode.workspace.asRelativePath(m.chain[m.chain.length-1])+')');
                        unresolvedLibraryNote='Declaration traced to '+traced.join(', ')+
                            '; consuming module and compatible library instance not verified.';
                    } else for (const match of includes) {
                        inferred.set(match.library,match);
                        declaredLibraries.add(match.library);
                    }
                }
                if (declaredLibraries.size) {
                    const parsed=new Map<string,number[]>();
                    const sourceBodies = (t:string)=>{
                        if (!parsed.has(t)) {
                            // Keep the immediate prefilter result, not every file's text.
                            if (parsed.size>=12) parsed.delete(parsed.keys().next().value!);
                            parsed.set(t,findCBodies(t,name,false).filter(pos=>sourceBranch(t,pos)!=='disabled'));
                        }
                        return parsed.get(t)!;
                    };
                    const libraryScores = new Map<string,number>();
                    const sourceScope=owned ? await modules.librarySources(doc.uri,declaredLibraries) : undefined;
                    await scanFor([name],name,async d=>{
                        const providers=await modules.libraryProviders(d.uri,doc.uri,declaredLibraries,inferred);
                        if (!providers.length) return;
                        libraryScores.set(d.uri.toString(),Math.max(...providers.map(p=>p.score)));
                        const evidence=providers.sort((a,b)=>a.file.toString().localeCompare(b.file.toString())).map(p=>
                            p.library+' → '+vscode.workspace.asRelativePath(p.file)+
                            (p.arches.includes('COMMON') ? '' : ' ['+p.arches.join('/')+']')+
                            (inferred.has(p.library) ? ' (declaration via '+
                                inferred.get(p.library)!.chain.slice(1).map(u=>vscode.workspace.asRelativePath(u)).join(' -> ')+
                                '; dependency not verified)' : ''));
                        for (const at of sourceBodies(d.getText()))
                            push(d,at,name,'Library candidate: '+evidence.join('; ')+' · active build not verified');
                    },u=>/\.(?:c|cc|cpp|cxx)$/i.test(u.path ?? u.toString()) && inFolder(u),
                    t=>sourceBodies(t).length>0,true,sourceScope);
                    results.sort((a,b)=>(libraryScores.get(b.file.toString())??0)-(libraryScores.get(a.file.toString())??0) ||
                        a.file.toString().localeCompare(b.file.toString()) || a.position.line-b.position.line ||
                        a.position.character-b.position.character);
                }
            }
            // A loose C/C++ project may have no INF map. Keep exact F12 bodies
            // as candidates only, not proof that cross-file linkage is active.
            // An EDK II caller never inherits a foreign INF from F12.
            if (!results.length && !owned && !declaredLibraries.size && !unresolvedLibraryNote) for (const hit of nativeHits) {
                if (!await modules.owned(hit.file) && await modules.accepts(hit.file,phase))
                    results.push({...hit,reason:'Workspace candidate: VS Code definition; build context not verified'});
            }
            if (!results.length && unresolvedLibraryNote) return {results,query:name,capped,note:unresolvedLibraryNote};
            if (!results.length && !owned) await scanFor([name], name, async d => {
                const bodies = findCBodies(d.getText(),name,false).filter(pos=>sourceBranch(d.getText(),pos)!=='disabled');
                if (!bodies.length || !await modules.accepts(d.uri,phase) || await modules.owned(d.uri)) return;
                for (const offset of bodies) push(d, offset, name, 'Workspace candidate: build context not verified');
            });
        }
    }
    return { results, query: guids.length === 1 ? guids[0] : inferredType ?? name, capped,
        note:indirect && !results.length ? 'Could not verify the receiver interface from F12 or source.' : undefined };
}

export function registerImplementationFinder(ctx: vscode.ExtensionContext) {
    const snapshot = searchCache(ctx);
    const retained=retainedImplementationResults(ctx,jump,searchNative);
    ctx.subscriptions.push(vscode.commands.registerCommand(COMMAND, async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;
        const doc = editor.document;
        const caret = editor.selection.active;
        let word = editor.selection.isEmpty
            ? doc.getWordRangeAtPosition(caret, /[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}|[a-z_]\w*/i)
            : editor.selection;
        if (editor.selection.isEmpty && (!word || /^x[\da-f]+[ul]*$/i.test(doc.getText(word)) || /^0x/i.test(doc.getText(word)))) {
            const offset = doc.offsetAt(caret);
            for (const def of guidDefinitions(doc.uri,doc.getText())) {
                if (def.start > offset) break;
                if (offset >= def.end) continue;
                word = new vscode.Range(doc.positionAt(def.start),doc.positionAt(def.start+def.name.length));
                break;
            }
        }
        let name = word && doc.getText(word).trim();
        const symbol = name?.match(/^(?:&\s*|[A-Za-z_]\w*\s*->\s*(?:RuntimeServices\s*->\s*)?)?([A-Za-z_]\w*)\s*,?$/);
        if (word && name && symbol) {
            const offset = doc.offsetAt(word.start) + doc.getText(word).lastIndexOf(symbol[1]);
            name = symbol[1];
            word = new vscode.Range(doc.positionAt(offset),doc.positionAt(offset+name.length));
        }
        if (name) name = guidValue(name) ?? name;
        if (!word || !name || (!/^[A-Za-z_]\w*$/.test(name) && !guidValue(name))) {
            await vscode.window.showInformationMessage('Put the cursor on a C function, member, or GUID.');
            return;
        }
        const searchId=retained.begin();
        const found = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification, title: 'BIOS Buddy: Finding ' + name, cancellable: true,
        }, async (_progress, token) => {
            const cache=snapshot();
            const forwards=new Map<Hit,ForwardedService>();
            const value = await locate(doc,doc.offsetAt(word.start),name,token,cache,forwards);
            // Reuse the same module and service-table checks as a click inside
            // the wrapper. Do not replace the original library result or recurse.
            for (const hit of value.results) {
                const call=forwards.get(hit);
                if (token.isCancellationRequested) return;
                if (!call) continue;
                try {
                    const services=await locate(call.doc,call.offset,call.member,token,cache);
                    hit.bindingSites=services.results.flatMap(service=>service.binding ? [{
                        location:service.binding,label:call.member,reason:hit.name+' → '+service.reason,
                    }] : []);
                } catch (error) {
                    console.warn('BIOS Buddy could not resolve the forwarded service binding',error);
                }
            }
            return token.isCancellationRequested ? undefined : value;
        });
        if (!found) return;
        const { results, query, capped } = found;
        const unique = new Map<string, Hit>();
        for (const hit of results) {
            const key = hit.file.toString() + ':' + hit.position.line + ':' + hit.position.character;
            const existing=unique.get(key);
            if (!existing) unique.set(key,hit);
            else {
                // A single callback can occupy several slots or tables.
                const additional=hit.bindingSites ?? [];
                if (additional.length) (existing.bindingSites ??= []).push(...additional);
                if (hit.binding) (existing.bindingSites ??= []).push({
                    location:hit.binding,label:hit.name,reason:hit.reason,
                });
            }
        }
        const hits = [...unique.values()];
        const saved=retained.publish(searchId,name,query,hits,
            capped ? 'Scan limit reached. Native Search can show more results.'
                : hits.some(hit=>hit.table) ? 'Filter by interface, member, or implementation name.'
                : hits[0]?.resolution==='handle-binding' ? 'First result matches the Handle and owning module.'
                : hits.some(h=>h.resolution==='interface-candidate') ? 'Source bindings; runtime instance not verified.'
                : hits.filter(h=>h.binding).length > 1 ? 'Multiple source bindings; active build or runtime instance not verified.'
                : hits.some(h=>h.reason.startsWith('Library candidate:')) ? 'Library source candidates. Active build not verified.'
                : hits.some(h=>h.reference==='macro definition') ? 'Choose a macro definition, forwarded function body, or search.'
                : 'Choose a function body, binding, or search.');
        if (hits.length === 1 && !hits[0].reference && !hits[0].registration && !hits[0].table && !capped &&
            hits[0].resolution!=='interface-candidate' &&
            (hits[0].resolution==='handle-binding' || !/^(?:Workspace|Library) candidate/.test(hits[0].reason) &&
                (!hits[0].binding || hits[0].ppiBinding))) {
            await jump(hits[0].file, hits[0].position);
            if (hits[0].ppiBinding || hits[0].reason.startsWith('Configured EDK II build report ')) void vscode.window.showInformationMessage(
                hits[0].reason,
            );
            return;
        }
        if (!hits.length) {
            void vscode.window.showInformationMessage(
                found.note ? found.note + ' Opening native Search.' : capped ? 'No implementation verified within the scan limit. Opening native Search.'
                    : 'No implementation verified. Opening native Search.',
            );
            await searchNative(query);
            return;
        }
        await retained.show(saved);
    }));
    return retained;
}
