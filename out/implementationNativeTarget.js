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
exports.objectManifest = objectManifest;
exports.nativeMakeTarget = nativeMakeTarget;
const vscode = __importStar(require("vscode"));
const path_1 = require("path");
const MAKE_FILES = ['GNUmakefile', 'Makefile'];
const tokenRef = /^\$\((\w+)\)$|^\$\{(\w+)\}$/;
const simpleName = /^[\w.-]+$/;
function variables(text) {
    const vars = new Map();
    for (const raw of text.replace(/\\\r?\n/g, ' ').split(/\r?\n/)) {
        const line = raw.split('#', 1)[0];
        const m = /^ *([A-Za-z_]\w*)\s*([:+?]?=)\s*(.*?)\s*$/.exec(line);
        if (!m)
            continue;
        const [, k, op, v] = m;
        if (op === '?=' && vars.has(k))
            continue;
        vars.set(k, op === '+=' ? (vars.get(k) ?? '') + ' ' + v : v);
    }
    return vars;
}
// Expand only simple references that occupy a whole token. Make expressions,
// includes, environment variables and recipe commands are never evaluated.
function tokens(vars, root) {
    const out = [], seen = new Set();
    function collect(k, depth) {
        if (depth > 12 || seen.has(k) || seen.size >= 128)
            return;
        seen.add(k);
        for (const token of (vars.get(k) ?? '').split(/\s+/)) {
            if (out.length >= 512)
                break;
            if (!token)
                continue;
            const ref = tokenRef.exec(token);
            if (ref)
                collect(ref[1] ?? ref[2], depth + 1);
            else
                out.push(token);
        }
    }
    collect(root, 0);
    return out;
}
function objectMembers(vars) {
    return new Set(tokens(vars, 'OBJECTS').flatMap(token => {
        const obj = token.replace(/\\/g, '/');
        if (!/^[\w./-]+\.(?:obj|o)$/i.test(obj) || obj.startsWith('/') || obj.split('/').includes('..'))
            return [];
        return [path_1.posix.normalize(obj).replace(/\.(?:obj|o)$/i, '')];
    }));
}
function objectManifest(text) {
    const vars = variables(text);
    if (!simpleName.test(vars.get('APPNAME') ?? ''))
        return;
    const found = objectMembers(vars);
    return found.size ? found : undefined;
}
function archiveLinks(vars) {
    const result = new Set();
    for (const arg of tokens(vars, 'LIBS')) {
        const a = arg.replace(/\\/g, '/');
        const gnu = /^-l([\w.-]+)$/.exec(a)?.[1];
        // Accept a bare archive name or a path rooted at a single Make variable.
        // The matching sibling must still be listed by the parent aggregation.
        const m = /^(?:(?:\$\(\w+\)|\$\{\w+\})\/)?([\w.-]+)\.(lib|a)$/i.exec(a);
        const lib = gnu ?? (m && (m[2].toLowerCase() === 'a' && m[1].startsWith('lib') ? m[1].slice(3) : m[1]));
        if (lib)
            result.add(lib);
    }
    return result;
}
async function nativeMakeTarget(caller, token) {
    const ws = vscode.workspace.getWorkspaceFolder(caller)?.uri;
    if (!ws?.path || !caller.path || !caller.with || !/\.(?:c|cc|cpp|cxx)$/i.test(caller.path))
        return;
    const fileCase = (p) => caller.scheme === 'file' && (process.platform === 'win32' || /^\/[a-z]:\//i.test(caller.path)) ? p.toLowerCase() : p;
    const root = fileCase(ws.path).replace(/\/$/, '');
    const objectKey = (p) => fileCase(p.replace(/\.(?:c|cc|cpp|cxx)$/i, ''));
    const within = (p) => fileCase(p) === root || fileCase(p).startsWith(root + '/');
    const reads = new Map();
    const read = (dir, name) => {
        const p = path_1.posix.join(dir, name);
        let pending = reads.get(p);
        if (!pending) {
            pending = (async () => {
                if (token.isCancellationRequested || !within(p))
                    return;
                const uri = caller.with({ path: p });
                try {
                    const open = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
                    const limit = 192 * 1024;
                    if (!open && (await vscode.workspace.fs.stat(uri)).size > limit)
                        return;
                    const text = open?.getText() ?? Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
                    if (text.length <= limit)
                        return variables(text);
                }
                catch { /* optional makefiles */ }
            })();
            reads.set(p, pending);
        }
        return pending;
    };
    for (let dir = path_1.posix.dirname(caller.path); within(dir) && !token.isCancellationRequested; dir = path_1.posix.dirname(dir)) {
        const manifests = await Promise.all(MAKE_FILES.map(async (name) => {
            const vars = await read(dir, name);
            const app = vars?.get('APPNAME');
            if (!vars || !app || !simpleName.test(app))
                return;
            const objects = objectMembers(vars);
            if (![...objects].some(o => objectKey(path_1.posix.join(dir, o)) === objectKey(caller.path)))
                return;
            return { name, vars, objects };
        }));
        const matched = manifests.filter((m) => !!m);
        if (matched.length) {
            const members = new Map();
            const add = (base, objects, label) => {
                for (const obj of objects) {
                    const id = objectKey(path_1.posix.join(base, obj));
                    const labels = members.get(id) ?? new Set();
                    labels.add(label);
                    members.set(id, labels);
                }
            };
            for (const m of matched)
                add(dir, m.objects, m.name);
            const parent = path_1.posix.dirname(dir);
            await Promise.all(matched.map(async (m) => {
                const links = archiveLinks(m.vars);
                if (!links.size)
                    return;
                const aggregate = await read(parent, m.name);
                if (!aggregate || !tokens(aggregate, 'APPLICATIONS').some(d => fileCase(d) === fileCase(path_1.posix.basename(dir))))
                    return;
                const libraries = new Set(tokens(aggregate, 'LIBRARIES').filter(d => simpleName.test(d) && d !== '.' && d !== '..'));
                await Promise.all([...libraries].slice(0, 24).map(async (d) => {
                    const libDir = path_1.posix.join(parent, d);
                    const spec = await read(libDir, m.name);
                    const lib = spec?.get('LIBNAME');
                    if (!spec || !lib || !links.has(lib))
                        return;
                    add(libDir, objectMembers(spec), m.name + ' links ' + lib + ' archive (' + d + '/' + m.name + ')');
                }));
            }));
            const evidence = (uri) => {
                if (uri.path && uri.scheme === caller.scheme && uri.authority === caller.authority &&
                    /\.(?:c|cc|cpp|cxx)$/i.test(uri.path))
                    return members.get(objectKey(uri.path));
            };
            return {
                accepts: uri => !!evidence(uri),
                provenance: uri => [...(evidence(uri) ?? [])].sort().join('; ') || undefined,
            };
        }
        if (dir === path_1.posix.dirname(dir) || fileCase(dir) === root)
            break;
    }
}
//# sourceMappingURL=implementationNativeTarget.js.map