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
exports.ModuleIndex = exports.ModuleDirectoryCache = void 0;
const vscode = __importStar(require("vscode"));
const path_1 = require("path");
const promises_1 = require("fs/promises");
const implementationTextSearch_1 = require("./implementationTextSearch");
function key(uri, relative) {
    let value = (uri.path ?? uri.toString()).replace(/\\/g, '/');
    if (relative)
        value = path_1.posix.join(path_1.posix.dirname(value), relative);
    const file = (process.platform === 'win32' || /^\/[a-z]:\//i.test(value)) && (!uri.scheme || uri.scheme === 'file');
    return (uri.scheme ?? '') + '://' + (uri.authority ?? '') + (file ? value.toLowerCase() : value);
}
// Cache only complete disk reads. The search snapshot owns invalidation; open buffers
// are layered over the disk results afresh on every command.
class ModuleDirectoryCache {
    constructor() {
        this.entries = new Map();
        this.packages = new Map();
        this.libraries = new Map();
    }
    getLibraries(id) { return this.libraries.get(id); }
    putLibraries(id, entries) {
        if (entries.length > 64 || entries.reduce((n, inf) => n + inf.sources.size, 0) > 4096)
            return;
        if (this.libraries.size >= 24 && !this.libraries.has(id))
            this.libraries.delete(this.libraries.keys().next().value);
        this.libraries.set(id, entries);
    }
    getPackage(id) { return this.packages.get(id); }
    putPackage(id, entry) {
        if (this.packages.size >= 64 && !this.packages.has(id))
            this.packages.delete(this.packages.keys().next().value);
        this.packages.set(id, entry);
    }
    get(id) { return this.entries.get(id); }
    put(id, entries) {
        if (entries.length > 128)
            return;
        if (this.entries.size >= 256 && !this.entries.has(id)) {
            this.entries.delete(this.entries.keys().next().value);
        }
        this.entries.set(id, entries);
    }
}
exports.ModuleDirectoryCache = ModuleDirectoryCache;
function parseInf(uri, text) {
    const inf = { uri, name: path_1.posix.basename(uri.path ?? uri.toString()),
        sources: new Map(), paths: new Map(), libraryDependencies: new Map(), packages: new Set(), protocols: new Set() };
    let sections = [];
    for (const raw of text.split(/\r?\n/)) {
        const hint = /^\s*#\s*VALID_ARCHITECTURES\s*=\s*((?:[A-Z0-9_]+[ \t|,]*)+)\s*$/i.exec(raw);
        if (hint && sections.includes('DEFINES')) {
            const values = hint[1].toUpperCase().split(/[\s|,]+/).filter(a => /^(IA32|X64|ARM|AARCH64|EBC|RISCV64|LOONGARCH64|IPF)$/.test(a));
            if (values.length)
                inf.architectureHint = new Set(values);
        }
        const line = raw.split('#', 1)[0].trim();
        if (!line)
            continue;
        if (line.startsWith('[')) {
            sections = line.slice(1, -1).toUpperCase().split(',').map(s => s.trim());
            continue;
        }
        if (sections.includes('DEFINES')) {
            const library = /^LIBRARY_CLASS\s*=\s*([A-Za-z_][\w-]*)(?:\s*\|\s*([A-Za-z0-9_ \t]+))?\s*$/i.exec(line);
            if (library)
                inf.library = { name: library[1], types: new Set(library[2]?.trim().toUpperCase().split(/\s+/).filter(Boolean) ?? []) };
            const type = /^MODULE_TYPE\s*=\s*(\w+)/i.exec(line)?.[1].toUpperCase();
            if (type) {
                inf.moduleType = type;
                if (['PEIM', 'PEI_CORE'].includes(type))
                    inf.phase = 'PEI';
                else if (/(?:^|_)(?:SMM|MM)(?:_|$)/.test(type))
                    inf.phase = 'SMM';
                else if (/^(?:DXE_|UEFI_)/.test(type))
                    inf.phase = 'DXE';
            }
        }
        for (const section of sections) {
            if (/^PACKAGES(?:\.\w+)?$/.test(section)) {
                const rel = line.split('|', 1)[0].trim().replace(/\\/g, '/');
                if (safeMetadataPath(rel, /\.dec$/i))
                    inf.packages.add(rel);
            }
            if (/^PROTOCOLS(?:\.\w+)?$/.test(section)) {
                const symbol = /^([A-Za-z_]\w*)\s*(?=\||$)/.exec(line)?.[1];
                if (symbol)
                    inf.protocols.add(symbol);
            }
            const library = /^LIBRARYCLASSES(?:\.(\w+)(?:\.\w+)?)?$/.exec(section);
            const dep = library && /^([A-Za-z_][\w-]*)\s*(?=\||$)/.exec(line);
            if (library && dep) {
                const arches = inf.libraryDependencies.get(dep[1]) ?? new Set();
                arches.add(library[1] ?? 'COMMON');
                inf.libraryDependencies.set(dep[1], arches);
            }
            const source = /^SOURCES(?:\.(\w+))?$/.exec(section);
            if (!source)
                continue;
            const file = line.split('|', 1)[0].trim().replace(/\\/g, '/');
            if (!file || file.includes('$') || path_1.posix.isAbsolute(file) || file.split('/').includes('..'))
                continue;
            const id = key(uri, file);
            inf.paths.set(id, file);
            const arches = inf.sources.get(id) ?? new Set();
            arches.add(source[1] ?? 'COMMON');
            inf.sources.set(id, arches);
        }
    }
    return inf;
}
function safeMetadataPath(file, extension) {
    return extension.test(file) && /^[\w./-]+$/.test(file) && !path_1.posix.isAbsolute(file) && !file.split('/').includes('..');
}
function parseDec(uri, text) {
    let groups = [];
    const libs = new Map(), protocols = new Set(), includes = [];
    const includeOptions = [];
    let includesComplete = true;
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.split('#', 1)[0].trim();
        if (line.startsWith('[')) {
            groups = line.slice(1, -1).toUpperCase().split(',').map(s => s.trim());
            continue;
        }
        for (const group of groups.filter(g => g === 'INCLUDES' || g.startsWith('INCLUDES.'))) {
            if (!line)
                continue;
            const rel = line.replace(/\\/g, '/');
            if (!safeMetadataPath(rel, /./)) {
                includesComplete = false;
                continue;
            }
            const dir = vscode.Uri.joinPath(uri, '..', rel);
            if (group === 'INCLUDES' || group === 'INCLUDES.COMMON')
                includes.push(dir);
            includeOptions.push({ dir, private: group.split('.').includes('PRIVATE') });
        }
        if (groups.some(g => g.split('.')[0] === 'LIBRARYCLASSES')) {
            const row = /^([A-Za-z_][\w-]*)\s*\|\s*([^|]+)$/.exec(line);
            const rel = row?.[2].trim().replace(/\\/g, '/');
            if (row && rel && safeMetadataPath(rel, /\.(?:h|hpp)$/i))
                libs.set(row[1], vscode.Uri.joinPath(uri, '..', rel));
        }
        if (groups.some(g => g.split('.')[0] === 'PROTOCOLS')) {
            const name = /^([A-Za-z_]\w*)\s*=/.exec(line)?.[1];
            if (name)
                protocols.add(name);
        }
    }
    return { libraries: libs, protocols, includes, includeOptions, includesComplete, file: uri };
}
function literalIncludes(text) {
    const result = [];
    // Never interpret macros, or treat literal #if 0 includes as reachable.
    // Other conditions remain possible alternatives, not active build evidence.
    const conditions = [];
    const noComments = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, m => m.replace(/[^\r\n]/g, ' '));
    for (const row of noComments.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
        const d = /^\s*#\s*(\w+)\b(.*)$/.exec(row);
        if (!d)
            continue;
        const [, tag, arg] = d;
        if (tag === 'if' || tag === 'ifdef' || tag === 'ifndef') {
            conditions.push(tag === 'if' && /^\s*0\s*$/.test(arg));
        }
        else if ((tag === 'else' || tag === 'elif') && conditions.length) {
            conditions[conditions.length - 1] = tag === 'elif' && /^\s*0\s*$/.test(arg);
        }
        else if (tag === 'endif') {
            conditions.pop();
        }
        else if (tag === 'include' && !conditions.includes(true)) {
            const quoted = /^\s*"([^"]+)"\s*$/.exec(arg), angle = /^\s*<([^>]+)>\s*$/.exec(arg);
            const name = (quoted?.[1] ?? angle?.[1])?.replace(/\\/g, '/');
            if (name && safeMetadataPath(name, /\.(?:h|hpp|inc|inl)$/i))
                result.push({ name, quoted: !!quoted });
        }
    }
    return result;
}
function compatible(left, right) {
    return left.has('COMMON') || right.has('COMMON') || [...left].some(arch => right.has(arch));
}
function phaseOf(uri) {
    const dirs = path_1.posix.dirname(key(uri)).split('/').reverse();
    for (const dir of dirs) {
        if (/^(pei|peim|peicore)$/i.test(dir))
            return 'PEI';
        if (/^(smm|mm|smmcore|standalonemm)$/i.test(dir))
            return 'SMM';
        if (/^(dxe|dxecore)$/i.test(dir))
            return 'DXE';
    }
}
// Keep the table-to-body link separate from the caller-to-producer link.
// A consumer normally belongs to a different module than its PPI provider.
class ModuleIndex {
    constructor(token, directoryCache) {
        this.token = token;
        this.directoryCache = directoryCache;
        this.open = new Map();
        this.dirs = new Map();
        this.files = new Map();
        this.contracts = new Map();
        for (const doc of vscode.workspace.textDocuments) {
            if (/\.inf$/i.test(key(doc.uri)))
                this.open.set(key(doc.uri), parseInf(doc.uri, doc.getText()));
        }
    }
    // Only inspect ancestors of relevant sources, never enumerate the full firmware tree.
    async readDir(dir) {
        const id = key(dir);
        const cached = this.directoryCache?.get(id);
        if (cached)
            return cached;
        const result = [];
        let complete = true;
        try {
            for (const [name] of await vscode.workspace.fs.readDirectory(dir)) {
                if (this.token.isCancellationRequested)
                    break;
                if (!/\.inf$/i.test(name))
                    continue;
                const file = vscode.Uri.joinPath(dir, name);
                try {
                    if ((await vscode.workspace.fs.stat(file)).size > 1024 * 1024)
                        continue;
                    const data = await vscode.workspace.fs.readFile(file);
                    result.push(parseInf(file, Buffer.from(data).toString('utf8')));
                }
                catch {
                    complete = false;
                }
            }
        }
        catch {
            complete = false;
        }
        if (complete && !this.token.isCancellationRequested)
            this.directoryCache?.put(id, result);
        return result;
    }
    async discover(file) {
        const fileKey = key(file);
        const owners = [...this.open.values()];
        const pending = [];
        const root = vscode.workspace.getWorkspaceFolder(file)?.uri;
        if (root && file.with) {
            let dir = path_1.posix.dirname(file.path);
            const boundary = key(root).replace(/\/$/, '');
            while (!this.token.isCancellationRequested) {
                const uri = file.with({ path: dir });
                const id = key(uri);
                if (id !== boundary && !id.startsWith(boundary + '/'))
                    break;
                if (!this.dirs.has(id))
                    this.dirs.set(id, this.readDir(uri));
                pending.push(this.dirs.get(id));
                if (id === boundary || dir === path_1.posix.dirname(dir))
                    break;
                dir = path_1.posix.dirname(dir);
            }
        }
        // Directory reads are independent. Keep nearest-first order without serial I/O.
        for (const group of await Promise.all(pending))
            owners.push(...group.filter(inf => !this.open.has(key(inf.uri))));
        return owners.filter(inf => inf.sources.has(fileKey));
    }
    owners(file) {
        const id = key(file);
        if (!this.files.has(id))
            this.files.set(id, this.discover(file));
        return this.files.get(id);
    }
    async phase(file) {
        const phases = new Set((await this.owners(file)).map(m => m.phase).filter(Boolean));
        return phases.size === 1 ? [...phases][0] : phases.size ? undefined : phaseOf(file);
    }
    // Service tables must come from the matching firmware core, not from another
    // module that happens to initialize a table of the same C type.
    async serviceOwner(file, role) {
        const owners = await this.owners(file);
        if (!owners.length || owners.some(m => !m.moduleType))
            return;
        const matched = owners.filter(m => m.moduleType === role).length;
        return matched === owners.length ? true : matched === 0 ? false : undefined;
    }
    async mmMode(file) {
        const owners = await this.owners(file);
        if (!owners.length)
            return;
        const modes = new Set(owners.map(m => {
            const type = m.moduleType ?? '';
            if (type === 'MM_CORE_STANDALONE' || type === 'MM_STANDALONE')
                return 'standalone';
            if (type === 'SMM_CORE' || type === 'DXE_SMM_DRIVER' || type === 'SMM_RUNTIME_DRIVER')
                return 'traditional';
            return undefined;
        }));
        return modes.size === 1 ? [...modes][0] : undefined;
    }
    async owned(file) {
        return (await this.owners(file)).length > 0;
    }
    // Host harnesses often construct a valid-looking protocol table containing
    // stubs. Shared source files also owned by firmware are still eligible.
    async hostOnly(file) {
        const owners = await this.owners(file);
        if (owners.length)
            return owners.every(inf => inf.moduleType === 'HOST_APPLICATION');
        return /(?:^|[\\/])(?:UnitTests?|GoogleTests?|HostTests?|Mocks?)[\\/]/i.test(file.path ?? file.toString());
    }
    async sourceArchitecture(file) {
        const owners = await this.owners(file);
        const id = key(file);
        const collect = (sets) => sets.length && sets.every(s => s?.size && !s.has('COMMON'))
            ? new Set(sets.flatMap(s => [...s])) : undefined;
        return {
            exact: collect(owners.map(inf => inf.sources.get(id))),
            hint: collect(owners.map(inf => inf.architectureHint)),
        };
    }
    async sourceOwners(file) {
        return (await this.owners(file)).map(inf => inf.uri);
    }
    async packageContracts(file) {
        return (await this.packageContractSet(file)).contracts;
    }
    async packageContractSet(file) {
        const root = vscode.workspace.getWorkspaceFolder(file)?.uri;
        if (!root)
            return { contracts: [], complete: false };
        const packages = new Set((await this.owners(file)).flatMap(inf => [...inf.packages]));
        const reads = [...packages].slice(0, 32).map(relative => {
            const uri = vscode.Uri.joinPath(root, relative);
            const id = key(uri);
            let promise = this.contracts.get(id);
            if (!promise) {
                promise = (async () => {
                    if (this.token.isCancellationRequested)
                        return;
                    try {
                        const open = vscode.workspace.textDocuments.find(d => key(d.uri) === id);
                        if (open)
                            return parseDec(uri, open.getText());
                        const cached = this.directoryCache?.getPackage(id);
                        if (cached)
                            return cached;
                        if ((await vscode.workspace.fs.stat(uri)).size > 1024 * 1024)
                            return;
                        const data = await vscode.workspace.fs.readFile(uri);
                        if (data.byteLength > 1024 * 1024 || this.token.isCancellationRequested)
                            return;
                        const parsed = parseDec(uri, Buffer.from(data).toString('utf8'));
                        if (parsed)
                            this.directoryCache?.putPackage(id, parsed);
                        return parsed;
                    }
                    catch {
                        return;
                    }
                })();
                this.contracts.set(id, promise);
            }
            return promise;
        });
        const contracts = (await Promise.all(reads)).filter((d) => !!d);
        return { contracts, complete: packages.size > 0 && contracts.length === packages.size && !this.token.isCancellationRequested };
    }
    async packageIncludeRoots(file) {
        const roots = new Map();
        for (const dec of await this.packageContracts(file))
            for (const root of dec.includes)
                roots.set(key(root), root);
        return [...roots.values()];
    }
    async protocolContract(file, symbols) {
        if (!symbols.size)
            return;
        const dependencies = new Set((await this.owners(file)).flatMap(inf => [...inf.protocols]));
        const eligible = [...symbols].filter(guid => dependencies.has(guid));
        if (eligible.length !== 1)
            return;
        const contracts = await this.packageContracts(file);
        return contracts.some(dec => dec.protocols.has(eligible[0])) ? eligible[0] : undefined;
    }
    async libraryContracts(file, classes) {
        if (!classes.size)
            return [];
        const result = new Map();
        for (const dec of await this.packageContracts(file))
            for (const [library, header] of dec.libraries) {
                if (classes.has(library))
                    result.set(library + ':' + key(header), { library, header });
            }
        return [...result.values()];
    }
    // Look only at headers actually reachable from the translation unit's literal
    // includes. Exact DEC header paths identify the class even when the module
    // omits a direct LibraryClasses entry. This is source-only evidence.
    async libraryIncludes(file, text, declares) {
        const packages = await this.packageContracts(file);
        if (!packages.length)
            return [];
        const headers = new Map(), roots = new Map();
        const knownIncludes = new Map();
        for (const p of packages) {
            for (const root of p.includes)
                roots.set(key(root), root);
            for (const [library, uri] of p.libraries) {
                const id = key(uri), names = headers.get(id) ?? new Map();
                names.set(library, p.file);
                headers.set(id, names);
                for (const root of p.includes) {
                    const spelling = path_1.posix.relative(root.path, uri.path);
                    if (!safeMetadataPath(spelling, /\.(?:h|hpp)$/i))
                        continue;
                    const target = knownIncludes.get(spelling) ?? new Map();
                    target.set(id, uri);
                    knownIncludes.set(spelling, target);
                }
            }
        }
        if (!headers.size)
            return [];
        // Bound I/O by unique paths, rather than the number of different include
        // chains reaching the same file. Unsaved headers supersede disk.
        const open = new Map(vscode.workspace.textDocuments.map(d => [key(d.uri), d]));
        const reads = new Map();
        const read = (uri) => {
            const id = key(uri);
            let pending = reads.get(id);
            if (!pending) {
                if (reads.size >= 240 || this.token.isCancellationRequested)
                    return Promise.resolve(undefined);
                pending = (async () => {
                    const limit = 768 * 1024;
                    try {
                        const buffer = open.get(id);
                        if (buffer)
                            return buffer.getText().length <= limit ? buffer.getText() : undefined;
                        if ((await vscode.workspace.fs.stat(uri)).size > limit)
                            return;
                        const data = await vscode.workspace.fs.readFile(uri);
                        return data.byteLength <= limit ? Buffer.from(data).toString('utf8') : undefined;
                    }
                    catch {
                        return;
                    }
                })();
                reads.set(id, pending);
            }
            return pending;
        };
        let todo = [{ text, chain: [file] }];
        const seen = new Set([key(file)]);
        for (let depth = 0; depth < 5 && todo.length && !this.token.isCancellationRequested; depth++) {
            const edges = todo.flatMap(node => literalIncludes(node.text).map(inc => ({ node, inc })))
                .sort((a, b) => Number(knownIncludes.has(b.inc.name)) - Number(knownIncludes.has(a.inc.name))).slice(0, 192);
            const next = [];
            const result = new Map();
            for (let i = 0; i < edges.length && !this.token.isCancellationRequested; i += 24) {
                const steps = await Promise.all(edges.slice(i, i + 24).map(async ({ node, inc }) => {
                    const parent = node.chain.at(-1);
                    const local = inc.quoted ? vscode.Uri.joinPath(parent, '..', inc.name) : undefined;
                    if (local) {
                        const data = await read(local);
                        if (data !== undefined)
                            return [{ uri: local, data, chain: node.chain }];
                    }
                    const known = knownIncludes.get(inc.name);
                    const files = known?.size ? [...known.values()] : [...roots.values()].map(root => vscode.Uri.joinPath(root, inc.name));
                    const candidates = await Promise.all(files.map(async (uri) => {
                        const data = await read(uri);
                        return data === undefined ? undefined : { uri, data, chain: node.chain };
                    }));
                    // Retain each genuine source possibility if package include order
                    // is unknown; no result from this traversal can be build-verified.
                    return candidates.filter((s) => !!s);
                }));
                for (const level of steps)
                    for (const { uri, data, chain: prefix } of level) {
                        const id = key(uri), chain = [...prefix, uri];
                        if (seen.has(id))
                            continue;
                        seen.add(id);
                        for (const [library, packageFile] of headers.get(id) ?? []) {
                            if (!result.has(library) && declares(data))
                                result.set(library, { library, chain, packageFile });
                        }
                        next.push({ text: data, chain });
                    }
            }
            if (result.size)
                return [...result.values()];
            todo = next;
        }
        return [];
    }
    // Read only the literal library header spellings in this translation unit,
    // under its declared package roots (plus quoted local headers). Retain all
    // present alternatives when the build's include order is unknown.
    async libraryDirectDeclarations(file, text, classes, declares) {
        const result = { declared: new Set(), covered: new Set() };
        if (!classes.size || this.token.isCancellationRequested)
            return result;
        const literals = new Map();
        for (const inc of literalIncludes(text)) {
            const library = /(?:^|\/)Library\/([A-Za-z_][\w-]*)\.h$/i.exec(inc.name)?.[1];
            if (!library || !classes.has(library))
                continue;
            const list = literals.get(library) ?? new Map();
            list.set((inc.quoted ? '"' : '<') + inc.name, inc);
            literals.set(library, list);
        }
        if (!literals.size)
            return result;
        const { contracts, complete } = await this.packageContractSet(file);
        const open = new Map(vscode.workspace.textDocuments.map(d => [key(d.uri), d]));
        const dirKey = (uri) => key(uri).replace(/\/$/, '');
        const roots = new Map();
        for (const dec of contracts)
            for (const { dir, private: isPrivate } of dec.includeOptions) {
                if (!isPrivate || key(file).startsWith(dirKey(vscode.Uri.joinPath(dec.file, '..')) + '/'))
                    roots.set(dirKey(dir), dir);
            }
        const directories = new Map();
        const reads = new Map();
        const fsCase = (s, uri) => uri.scheme === 'file' && process.platform === 'win32' ? s.toLowerCase() : s;
        const absent = (err) => /^(?:ENOENT|ENOTDIR|FileNotFound|FileNotADirectory)$/
            .test(err?.code ?? '');
        const onDisk = (u) => u.scheme === 'file' && vscode.workspace.isTrusted;
        const directory = (dir) => {
            const id = dirKey(dir);
            let pending = directories.get(id);
            if (!pending) {
                if (directories.size >= 64 || this.token.isCancellationRequested)
                    return Promise.resolve({ names: new Set(), known: false });
                pending = (async () => {
                    try {
                        const names = onDisk(dir) ? await (0, promises_1.readdir)(dir.fsPath) :
                            (await vscode.workspace.fs.readDirectory(dir)).map(([name]) => name);
                        return { names: new Set(names.map(n => fsCase(n, dir))), known: true };
                    }
                    catch (e) {
                        return { names: new Set(), known: absent(e) };
                    }
                })();
                directories.set(id, pending);
            }
            return pending;
        };
        const read = (u) => {
            const id = key(u);
            let pending = reads.get(id);
            if (!pending) {
                if (reads.size >= 96 || this.token.isCancellationRequested)
                    return Promise.resolve({ known: false });
                pending = (async () => {
                    const limit = 768 * 1024;
                    try {
                        const edit = open.get(id)?.getText();
                        if (edit !== undefined)
                            return edit.length <= limit ? { text: edit, known: true } : { known: false };
                        if ((onDisk(u) ? await (0, promises_1.stat)(u.fsPath) : await vscode.workspace.fs.stat(u)).size > limit)
                            return { known: false };
                        const data = onDisk(u) ? await (0, promises_1.readFile)(u.fsPath) : await vscode.workspace.fs.readFile(u);
                        if (data.byteLength > limit)
                            return { known: false };
                        const text = Buffer.from(data).toString('utf8');
                        // The generic document scan handles configured encodings.
                        return text.includes('\ufffd') || text.includes('\0') ? { known: false } : { text, known: true };
                    }
                    catch (e) {
                        return { known: absent(e) };
                    }
                })();
                reads.set(id, pending);
            }
            return pending;
        };
        const probe = async (inc, base) => {
            const uri = vscode.Uri.joinPath(base, inc.name);
            if (open.has(key(uri)))
                return read(uri);
            const { names, known } = await directory(vscode.Uri.joinPath(uri, '..'));
            return names.has(fsCase(path_1.posix.basename(uri.path), uri)) ? read(uri) : { known };
        };
        const local = vscode.Uri.joinPath(file, '..');
        const completeRoots = complete && contracts.every(p => p.includesComplete);
        await Promise.all([...literals].map(async ([library, list]) => {
            let known = completeRoots;
            for (const inc of list.values()) {
                const leading = inc.quoted ? await probe(inc, local) : { known: true };
                const hits = leading.text !== undefined ? [leading] :
                    await Promise.all([...roots.values()].map(root => probe(inc, root)));
                if (hits.some(r => r.text !== undefined && declares(r.text)))
                    result.declared.add(library);
                if (!leading.known || !hits.every(r => r.known) || !hits.some(r => r.text !== undefined))
                    known = false;
            }
            if (known && !this.token.isCancellationRequested)
                result.covered.add(library);
        }));
        return result;
    }
    async libraryDependencies(file) {
        const id = key(file), result = new Set();
        for (const inf of await this.owners(file)) {
            for (const [name, arches] of inf.libraryDependencies) {
                if (compatible(arches, inf.sources.get(id)))
                    result.add(name);
            }
        }
        return result;
    }
    // Small exact-class catalogue. Feed its [Sources] into the same scoped VS
    // Code search and source-body verifier; it cannot confirm active linkage.
    async librarySources(caller, classes) {
        const root = vscode.workspace.getWorkspaceFolder(caller)?.uri;
        if (!root || !classes.size || classes.size > 32 || this.token.isCancellationRequested)
            return;
        const base = key(root).replace(/\/$/, '') + '/';
        const id = base + [...classes].sort().join(' ');
        let disk = this.directoryCache?.getLibraries(id);
        if (!disk) {
            const local = root.scheme === 'file' && vscode.workspace.isTrusted;
            const rg = local && await (0, implementationTextSearch_1.bundledRipgrep)(vscode.env?.appRoot);
            let files;
            if (rg && !this.token.isCancellationRequested) {
                const abort = new AbortController();
                const listener = this.token.onCancellationRequested?.(() => abort.abort());
                try {
                    const matches = await (0, implementationTextSearch_1.searchLibraryManifestFiles)(rg, root.fsPath, [...classes], abort.signal);
                    files = matches?.map(f => vscode.Uri.file(f));
                }
                finally {
                    listener?.dispose();
                }
            }
            else if (vscode.RelativePattern && vscode.workspace.findFiles) {
                try {
                    files = await vscode.workspace.findFiles(new vscode.RelativePattern(root, '**/*.{inf,INF}'), '**/{.git,.svn,node_modules,Build,build,out}/**', 1025, this.token);
                }
                catch {
                    return;
                }
                if (files.length >= 1025)
                    return;
            }
            if (!files || this.token.isCancellationRequested)
                return;
            const parsed = [];
            let incomplete = false;
            for (let i = 0; i < files.length && !this.token.isCancellationRequested; i += 32) {
                await Promise.all(files.slice(i, i + 32).map(async (file) => {
                    if (!key(file).startsWith(base) || !/\.inf$/i.test(file.path))
                        return;
                    try {
                        const useNode = local && file.scheme === 'file';
                        const info = useNode ? await (0, promises_1.stat)(file.fsPath) : await vscode.workspace.fs.stat(file);
                        if (info.size > 1024 * 1024) {
                            incomplete = true;
                            return;
                        }
                        const data = useNode ? await (0, promises_1.readFile)(file.fsPath) : await vscode.workspace.fs.readFile(file);
                        if (data.byteLength > 1024 * 1024) {
                            incomplete = true;
                            return;
                        }
                        const inf = parseInf(file, Buffer.from(data).toString('utf8'));
                        if (inf.library && classes.has(inf.library.name))
                            parsed.push(inf);
                    }
                    catch {
                        incomplete = true;
                    }
                }));
            }
            if (incomplete || this.token.isCancellationRequested)
                return;
            disk = parsed;
            this.directoryCache?.putLibraries(id, parsed);
        }
        const eligible = [...disk.filter(inf => !this.open.has(key(inf.uri))), ...this.open.values()];
        const sources = new Map();
        for (const inf of eligible) {
            if (!inf.library || !classes.has(inf.library.name) || !key(inf.uri).startsWith(base))
                continue;
            for (const [id, rel] of inf.paths) {
                if (id.startsWith(base) && /\.(?:c|cc|cpp|cxx)$/i.test(rel)) {
                    sources.set(id, vscode.Uri.joinPath(inf.uri, '..', rel));
                }
            }
        }
        // Preserve the old search on an empty catalogue or a scope too large
        // for a bounded Windows ripgrep command line.
        if (!sources.size || sources.size > 384)
            return;
        return [...sources.values()].sort((a, b) => key(a).localeCompare(key(b)));
    }
    async libraryConsumerScope(file) {
        const owners = await this.owners(file);
        // A library's own MODULE_TYPE describes its build, not every consumer.
        // With no supported-consumer list it can be linked in incompatible
        // firmware domains; the header does not narrow that space.
        return owners.length > 0 && owners.every(i => i.library ? i.library.types.size > 0 :
            !!i.moduleType && i.moduleType !== 'BASE');
    }
    async libraryProviders(file, caller, classes, inferred) {
        const id = key(file), callerId = key(caller);
        const consumers = await this.owners(caller);
        return (await this.owners(file)).flatMap(inf => {
            const lib = inf.library;
            if (!lib || !classes.has(lib.name))
                return [];
            const declaration = inferred?.get(lib.name);
            if (declaration) {
                const root = vscode.workspace.getWorkspaceFolder(file)?.uri;
                if (!root || ![...inf.packages].some(p => key(vscode.Uri.joinPath(root, p)) === key(declaration.packageFile)))
                    return [];
            }
            const providerArches = inf.sources.get(id);
            const compatibleConsumers = consumers.filter(c => {
                if (!compatible(providerArches, c.sources.get(callerId)))
                    return false;
                // A library may be linked by different module types. Its own
                // MODULE_TYPE is not the final caller's module type.
                const types = c.library?.types ?? new Set(c.moduleType ? [c.moduleType] : []);
                return !types.size || !lib.types.size || [...types].some(t => lib.types.has(t));
            });
            if (consumers.length && !compatibleConsumers.length)
                return [];
            const arches = new Set();
            for (const c of compatibleConsumers) {
                const callerArches = c.sources.get(callerId);
                const common = providerArches.has('COMMON') ? callerArches : providerArches;
                for (const arch of common) {
                    if (arch === 'COMMON' || callerArches.has('COMMON') || callerArches.has(arch))
                        arches.add(arch);
                }
            }
            const applicableArches = arches.size ? arches : providerArches;
            // This is source suitability, never DSC selection. A source in an
            // architecture-specific section is stronger than a COMMON source
            // when the caller's own [Sources] also narrows its architecture.
            const archSpecific = consumers.length > 0 && !providerArches.has('COMMON') &&
                consumers.every(c => !c.sources.get(callerId).has('COMMON') &&
                    compatible(providerArches, c.sources.get(callerId)));
            // A shared or library caller may serve several modules: its own
            // MODULE_TYPE is not evidence for a final consumer in that case.
            const types = new Set(consumers.map(c => c.library ? undefined : c.moduleType));
            const type = types.size === 1 ? [...types][0] : undefined;
            const explicit = !!type && lib.types.has(type);
            const sameType = !!type && type === inf.moduleType;
            const score = 4 * Number(archSpecific) + 2 * Number(explicit) + Number(sameType);
            const support = type && (explicit || sameType) ? type : undefined;
            return [{ file: inf.uri, library: lib.name, arches: [...applicableArches].sort(), score, support }];
        });
    }
    async accepts(file, phase) {
        if (!phase)
            return true;
        const owners = await this.owners(file);
        if (owners.some(m => m.phase))
            return owners.some(m => m.phase === phase || !m.phase);
        const actual = phaseOf(file);
        return !actual || phase === actual;
    }
    async siblings(file, phase) {
        const result = new Map();
        const idOfFile = key(file);
        const open = new Map(vscode.workspace.textDocuments.map(d => [key(d.uri), d.uri]));
        for (const inf of await this.owners(file)) {
            if (phase && inf.phase && phase !== inf.phase)
                continue;
            const source = inf.sources.get(idOfFile);
            for (const [id, arches] of inf.sources) {
                if (id === idOfFile || !/\.(?:c|cc|cpp)$/i.test(id) || !compatible(source, arches))
                    continue;
                const uri = open.get(id) ?? (inf.uri.scheme && vscode.Uri.joinPath(inf.uri, '..', inf.paths.get(id)));
                if (uri && (open.has(id) || vscode.workspace.getWorkspaceFolder(uri)))
                    result.set(id, uri);
            }
        }
        return [...result.values()];
    }
    async link(table, body, phase, bootServices = false, install, via = []) {
        const modules = await this.owners(table);
        const sourceKeys = (install ? [table, body, install, ...via] : [table, body, ...via]).map(uri => key(uri));
        if (modules.length) {
            const match = modules.find(inf => {
                if (phase && inf.phase && phase !== inf.phase)
                    return false;
                let common;
                for (const sourceKey of sourceKeys) {
                    const arches = inf.sources.get(sourceKey);
                    if (!arches)
                        return false;
                    if (arches.has('COMMON'))
                        continue;
                    if (!common)
                        common = new Set(arches);
                    else
                        for (const arch of common)
                            if (!arches.has(arch))
                                common.delete(arch);
                }
                return !common || common.size > 0;
            });
            return match?.name;
        }
        if (!await this.accepts(body, phase) || (await this.owners(body)).length)
            return;
        if (path_1.posix.dirname(key(table)) === path_1.posix.dirname(key(body)))
            return 'Same directory';
        if (bootServices && phaseOf(table) === 'DXE' && phaseOf(body) === 'DXE')
            return 'DXE boot services';
    }
}
exports.ModuleIndex = ModuleIndex;
//# sourceMappingURL=uefiModules.js.map