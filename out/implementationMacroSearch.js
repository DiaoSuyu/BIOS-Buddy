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
exports.MacroHeaderCache = void 0;
exports.mayDefineMacro = mayDefineMacro;
exports.macroTargets = macroTargets;
const vscode = __importStar(require("vscode"));
const implementationCore_1 = require("./implementationCore");
const implementationMacro_1 = require("./implementationMacro");
const implementationCallback_1 = require("./implementationCallback");
const implementationSource_1 = require("./implementationSource");
const normalize = (u) => (u.path ?? u.toString()).replace(/\\/g, '/').toLowerCase();
const header = (u) => /\.(?:h|hpp|inc|inl)$/i.test(u.path ?? u.toString());
const macroLine = (name) => new RegExp('^[ \\t]*#[ \\t]*(?:define|undef)[ \\t]+' + name + '\\b', 'm');
function mayDefineMacro(text, name) {
    return /^[A-Za-z_]\w*$/.test(name) && macroLine(name).test(text);
}
// One search snapshot owns this small cache; unsaved buffers always win.
class MacroHeaderCache {
    constructor() {
        this.files = new Map();
        this.directories = new Map();
        this.bytes = 0;
    }
    async inDirectory(uri) {
        const directory = vscode.Uri.joinPath(uri, '..');
        const id = normalize(directory);
        let pending = this.directories.get(id);
        if (!pending) {
            pending = (async () => {
                try {
                    const list = await vscode.workspace.fs.readDirectory(directory);
                    return list.length <= 1024 ? new Set(list.map(([name]) => name.toLowerCase())) : undefined;
                }
                catch (error) {
                    if (error?.code === 'FileNotFound')
                        return new Set();
                    return;
                }
            })();
            if (this.directories.size >= 96)
                this.directories.delete(this.directories.keys().next().value);
            this.directories.set(id, pending);
        }
        const list = await pending;
        return !list || list.has(normalize(uri).split('/').pop());
    }
    async read(uri, token) {
        const id = normalize(uri);
        const open = vscode.workspace.textDocuments.find(d => normalize(d.uri) === id);
        if (open)
            return open.getText().length <= 384 * 1024 ? open : undefined;
        if (this.files.has(id))
            return this.files.get(id)?.doc;
        if (token.isCancellationRequested)
            return;
        let bytes = 0, doc;
        try {
            if (!await this.inDirectory(uri))
                return;
            if ((await vscode.workspace.fs.stat(uri)).size > 384 * 1024)
                return;
            const buffer = await vscode.workspace.fs.readFile(uri);
            bytes = buffer.byteLength;
            if (bytes > 384 * 1024)
                return;
            doc = (0, implementationSource_1.utf8SearchDocument)(uri, buffer);
        }
        catch (error) {
            if (error?.code !== 'FileNotFound')
                return;
        }
        if (!token.isCancellationRequested && !this.files.has(id)) {
            for (const [key, item] of this.files) {
                if (this.files.size < 128 && this.bytes + bytes <= 4 * 1024 * 1024)
                    break;
                this.files.delete(key);
                this.bytes -= item.size;
            }
            this.files.set(id, { doc, size: bytes });
            this.bytes += bytes;
        }
        return doc;
    }
}
exports.MacroHeaderCache = MacroHeaderCache;
// No build-selected C body: a lexical definition under a platform switch
// should never become the only chosen implementation for a macro.
function unconditionalBody(text, at) {
    let depth = 0;
    for (const m of (0, implementationCore_1.code)(text).slice(0, at).matchAll(/^[ \t]*#[ \t]*(if(?:def|ndef)?|endif)\b/gm)) {
        if (m[1] === 'endif')
            depth = Math.max(0, depth - 1);
        else
            depth++;
    }
    return depth === 0;
}
async function macroTargets(doc, offset, name, modules, scanFor, read, token, directHeader) {
    if (!/^[A-Za-z_]\w*$/.test(name))
        return [];
    const text = doc.getText();
    const root = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.toString();
    const sameWorkspace = (u) => !root || vscode.workspace.getWorkspaceFolder(u)?.uri.toString() === root;
    const headerDocs = new Map();
    const direct = new Map();
    const visited = new Set();
    const open = new Map(vscode.workspace.textDocuments.map(d => [normalize(d.uri), d]));
    const known = (0, implementationMacro_1.macroIncludes)(text, offset);
    let roots;
    let incomplete = false;
    async function exact(u) {
        if (!sameWorkspace(u) || !header(u) || token.isCancellationRequested)
            return;
        return open.get(normalize(u)) ?? await read(u);
    }
    async function collect(parent, inc, depth, inherited) {
        if (inc.length > 32)
            incomplete = true;
        const includes = await Promise.all(inc.slice(0, 32).map(async (include) => {
            if (token.isCancellationRequested)
                return { include, matches: [], conditional: inherited };
            const conditional = inherited || include.conditional;
            const localPath = normalize(parent.uri).replace(/[^/]*$/, '') + include.path.toLowerCase();
            let local = include.quoted ? open.get(localPath) : undefined;
            if (include.quoted && !local && parent.uri.scheme)
                local = await exact(vscode.Uri.joinPath(parent.uri, '..', include.path));
            const searchRoots = local ? [] : await (roots ?? (roots = modules.packageIncludeRoots(doc.uri)));
            if (searchRoots.length > 20)
                incomplete = true;
            const found = local ? [local] : await Promise.all(searchRoots.slice(0, 20).map(root => exact(vscode.Uri.joinPath(root, include.path))));
            const matches = [...new Map(found.flatMap(d => d ? [[normalize(d.uri), d]] : [])).values()];
            return { include, matches, conditional };
        }));
        for (const { include, matches, conditional } of includes) {
            for (const d of matches) {
                const key = normalize(d.uri);
                const guarded = conditional || matches.length > 1;
                if (!depth && !guarded)
                    direct.set(key, d);
                const old = headerDocs.get(key);
                headerDocs.set(key, { d, conditional: (old?.conditional ?? true) && guarded });
                // A local wrapper header is a normal place for direct EDK II
                // includes. Do not fan out through every system header.
                if (include.quoted && depth < 1 && !visited.has(key)) {
                    visited.add(key);
                    await collect(d, (0, implementationMacro_1.macroIncludes)(d.getText()), depth + 1, guarded);
                }
            }
        }
    }
    if (known.length)
        await collect(doc, known, 0, false);
    if (!incomplete && directHeader)
        for (const d of direct.values())
            directHeader(d);
    function visible(symbol) {
        const local = (0, implementationMacro_1.macroDefinitions)(text, symbol, offset);
        const defs = local.definitions.map(def => ({ ...def, d: doc }));
        let mutated = local.changed && !defs.length;
        for (const { d, conditional } of headerDocs.values()) {
            if (!mayDefineMacro(d.getText(), symbol))
                continue;
            const inHeader = (0, implementationMacro_1.macroDefinitions)(d.getText(), symbol);
            if (inHeader.changed && !inHeader.definitions.length)
                mutated = true;
            for (const def of inHeader.definitions)
                defs.push({ ...def, conditional: conditional || def.conditional, d });
        }
        return { defs, mutated };
    }
    const { defs, mutated } = visible(name);
    if (!defs.length)
        return [];
    const result = defs.map(({ d, offset, conditional }) => ({ d, offset, name, definition: true, reason: conditional || mutated || incomplete || defs.length > 1 ?
            'Macro definition; active preprocessor variant not verified.' : 'Macro definition; not a callable function body.' }));
    const def = defs.length === 1 && !mutated && !incomplete ? defs[0] : undefined;
    const target = def && !def.conditional && def.forwarding;
    if (!target || token.isCancellationRequested)
        return result;
    const other = visible(target);
    if (other.defs.length || other.mutated)
        return result;
    const detail = 'Macro ' + name + ' forwards to ' + target;
    const bodies = [];
    const local = (0, implementationCore_1.findCBodies)(text, target).filter(at => unconditionalBody(text, at));
    for (const at of local)
        bodies.push({ d: doc, name: target, offset: at, reason: detail + '; body in caller file.' });
    const phase = await modules.phase(doc.uri);
    if (!bodies.length && await modules.owned(doc.uri)) {
        const siblings = new Set((await modules.siblings(doc.uri, phase)).map(normalize));
        if (siblings.size)
            await scanFor([target], target, d => {
                for (const at of (0, implementationCore_1.findCBodies)(d.getText(), target, false))
                    if (unconditionalBody(d.getText(), at))
                        bodies.push({ d, name: target, offset: at, reason: detail + '; body in same INF.' });
            }, u => siblings.has(normalize(u)), text => (0, implementationCore_1.findCBodies)(text, target, false).length > 0, true);
    }
    if (!bodies.length) {
        const lib = (0, implementationCallback_1.libraryHeaderClass)(def.d.uri);
        if (lib && (0, implementationCore_1.hasCPrototype)(def.d.getText(), target) && (await modules.libraryDependencies(doc.uri)).has(lib)) {
            const scores = new Map();
            await scanFor([target], target, async (d) => {
                const instances = await modules.libraryProviders(d.uri, doc.uri, new Set([lib]));
                if (!instances.length)
                    return;
                scores.set(normalize(d.uri), Math.max(...instances.map(x => x.score)));
                for (const at of (0, implementationCore_1.findCBodies)(d.getText(), target, false))
                    if (unconditionalBody(d.getText(), at))
                        bodies.push({ d, name: target, offset: at, reason: 'Library candidate: ' + detail +
                                '; ' + instances.map(x => vscode.workspace.asRelativePath(x.file)).join(', ') + '; active build not verified.' });
            }, u => /\.(?:c|cc|cpp|cxx)$/i.test(u.path ?? u.toString()) && sameWorkspace(u), s => (0, implementationCore_1.findCBodies)(s, target, false).length > 0, true);
            bodies.sort((a, b) => (scores.get(normalize(b.d.uri)) ?? 0) - (scores.get(normalize(a.d.uri)) ?? 0) ||
                normalize(a.d.uri).localeCompare(normalize(b.d.uri)) || a.offset - b.offset);
        }
    }
    return [...bodies, ...result];
}
//# sourceMappingURL=implementationMacroSearch.js.map