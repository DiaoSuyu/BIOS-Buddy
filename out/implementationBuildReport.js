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
exports.BuildReportCache = void 0;
exports.workspaceReportPath = workspaceReportPath;
exports.parseBuildReport = parseBuildReport;
exports.includedLibraryClasses = includedLibraryClasses;
exports.resolveBuildLibrary = resolveBuildLibrary;
const promises_1 = require("fs/promises");
const path = __importStar(require("path"));
const implementationCore_1 = require("./implementationCore");
const REPORT_BYTES = 16 * 1024 * 1024;
const SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_PROVIDER_SOURCES = 128;
const SECTION_START = '>' + '='.repeat(118) + '<';
const SECTION_END = '<' + '='.repeat(118) + '>';
const LIB_START = '>' + '-'.repeat(118) + '<';
const LIB_END = '<' + '-'.repeat(118) + '>';
const LIB_SEP = '-'.repeat(120);
const archPattern = /^[A-Z][A-Z0-9_]*$/;
function win(root) { return /^[A-Za-z]:[\\/]/.test(root); }
function normalize(p) { return win(p) ? path.win32.normalize(p).toLowerCase() : path.posix.normalize(p); }
function sameFile(a, b) { return normalize(a) === normalize(b); }
// BuildReport.py prints module INF paths relative to the EDK workspace,
// and library instance INF paths absolute. No basename or suffix matching.
function workspaceReportPath(root, raw, extension) {
    if (!raw || raw !== raw.trim() || /[\x00-\x1f<>:*?"|]/.test(raw.replace(/^[A-Za-z]:/, ''))
        || /^[\\/]{2}/.test(raw) || raw.split(/[\\/]/).includes('..'))
        return;
    const windows = win(root), paths = windows ? path.win32 : path.posix;
    if (!paths.isAbsolute(root) || (!windows && /^[A-Za-z]:/.test(raw)))
        return;
    if (windows && (paths.isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) && !win(raw))
        return;
    const full = paths.resolve(root, raw.replace(/[\\/]/g, paths.sep));
    const rel = paths.relative(normalize(root), normalize(full));
    if (!rel || paths.isAbsolute(rel) || rel.split(paths.sep)[0] === '..' || (extension && !extension.test(full)))
        return;
    return full;
}
function parseBuildReport(text, root) {
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map(l => l.trim());
    if (lines[0] !== 'Platform Summary' || lines.lastIndexOf('Platform Summary') !== 0)
        return;
    const start = lines.indexOf(SECTION_START);
    if (start < 0)
        return;
    const summary = lines.slice(0, start);
    const dscs = summary.map(l => /^Platform DSC Path:\s+(.+)$/.exec(l)?.[1]).filter((s) => !!s);
    const arches = summary.map(l => /^Architectures:\s+(.+)$/.exec(l)?.[1]).filter((s) => !!s);
    const dsc = dscs.length === 1 && workspaceReportPath(root, dscs[0], /\.dsc$/i);
    const targetArches = new Set(arches.length === 1 ? arches[0].split(/\s+/) : []);
    if (!dsc || !targetArches.size || [...targetArches].some(a => !archPattern.test(a)))
        return;
    const modules = new Map();
    for (let i = start; i < lines.length; i++) {
        if (lines[i] !== SECTION_START || lines[i + 1] !== 'Module Summary')
            continue;
        const found = { file: '', arch: '', libraries: new Map(), malformed: false };
        let complete = false, library = false, tableSeen = false, pending;
        for (i += 2; i < lines.length; i++) {
            const l = lines[i];
            if (l === SECTION_START) {
                i--;
                break;
            }
            if (l === SECTION_END) {
                complete = !library;
                break;
            }
            if (l === LIB_START) {
                if (library)
                    found.malformed = true;
                if (lines[i + 1] === 'Library') {
                    if (tableSeen || lines[i + 2] !== LIB_SEP)
                        found.malformed = true;
                    tableSeen = library = true;
                    i += 2;
                }
                continue;
            }
            if (l === LIB_END) {
                if (library && pending)
                    found.malformed = true;
                library = false;
                pending = undefined;
                continue;
            }
            if (library) {
                const lib = /^\{([A-Za-z_][\w-]*)(?::[^}]+)?\}$/.exec(l);
                if (lib && pending) {
                    // Multiple NULL instances are common. Keep ambiguity local
                    // to that class; never pick one of two reported providers.
                    found.libraries.set(lib[1], found.libraries.has(lib[1]) ? undefined : pending.file);
                    pending = undefined;
                }
                else {
                    if (pending || lib || !/\.inf$/i.test(l))
                        found.malformed = true;
                    pending = { file: workspaceReportPath(root, l, /\.inf$/i) };
                }
                continue;
            }
            const arch = /^Module Arch:\s+(\S+)$/.exec(l)?.[1];
            const file = /^Module INF Path:\s+(.+)$/.exec(l)?.[1];
            if (arch) {
                if (found.arch)
                    found.malformed = true;
                found.arch = arch;
            }
            if (file) {
                if (found.file)
                    found.malformed = true;
                found.file = workspaceReportPath(root, file, /\.inf$/i) ?? '';
            }
        }
        if (!found.file)
            continue;
        found.malformed || (found.malformed = !complete || !targetArches.has(found.arch));
        const id = normalize(found.file);
        modules.set(id, [...(modules.get(id) ?? []), found]);
    }
    return modules.size ? { dsc, modules } : undefined;
}
function manifest(text, arch) {
    const sources = new Map();
    const deps = new Set();
    const provided = new Set();
    let sections = [], unsupported = false;
    for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
        const line = raw.split('#', 1)[0].trim();
        if (!line)
            continue;
        if (line.startsWith('!'))
            unsupported = true;
        const section = /^\[([^\]]+)\]$/.exec(line);
        if (section) {
            sections = section[1].split(',').map(s => s.trim().toUpperCase());
            continue;
        }
        if (sections.includes('DEFINES')) {
            const lib = /^LIBRARY_CLASS\s*=\s*([A-Za-z_][\w-]*)\s*(?=\||$)/i.exec(line);
            if (lib)
                provided.add(lib[1]);
        }
        if (sections.some(s => ['LIBRARYCLASSES', 'LIBRARYCLASSES.COMMON', 'LIBRARYCLASSES.' + arch].includes(s))) {
            const dep = /^([A-Za-z_][\w-]*)\s*(?=\||$)/.exec(line);
            if (dep)
                deps.add(dep[1]);
        }
        if (!sections.some(s => ['SOURCES', 'SOURCES.COMMON', 'SOURCES.' + arch].includes(s)))
            continue;
        const [file, ...gates] = line.split('|').map(x => x.trim());
        if (!/\.(?:c|cc|cpp|cxx|C)$/.test(file))
            continue;
        // INF source Family/Tag/Tool/FeatureFlag selectors need AutoGen context.
        sources.set(file, (sources.get(file) ?? false) || !gates.some(Boolean));
    }
    return { sources, deps, provided, unsupported };
}
const invert = (a) => a === 'active' ? 'inactive' : a === 'inactive' ? 'active' : 'unknown';
const and = (a, b) => a === 'inactive' || b === 'inactive' ? 'inactive' : a === 'active' && b === 'active' ? 'active' : 'unknown';
const literalCondition = (s) => s.trim() === '0' ? 'inactive' : s.trim() === '1' ? 'active' : 'unknown';
const blank = (s) => s.replace(/[^\r\n]+/g, m => ' '.repeat(m.length));
// This is intentionally not a preprocessor. Preserve offsets, prove only literal
// 0/1 branches, and retain unknown branches in a second view to detect ambiguity.
// Parse directives against the lexical mask so strings/comments can't invent one.
function conditionalViews(source) {
    const masked = (0, implementationCore_1.code)(source).replace(/^\uFEFF/, ' ');
    const directives = /^[ \t\f\v]*#(?:[^\r\n]*\\\r?\n)*[^\r\n]*/gm;
    const active = [], possible = [], unknown = [];
    const directIncludes = new Set();
    const stack = [];
    let state = 'active', prev = 0;
    const emit = (start, end, isDirective) => {
        if (end === start)
            return;
        const raw = source.slice(start, end), spaces = state === 'active' ? raw : blank(raw);
        active.push(spaces);
        possible.push(state === 'inactive' ? spaces : raw);
        if (state === 'unknown' && !isDirective)
            unknown.push(masked.slice(start, end));
    };
    for (const m of masked.matchAll(directives)) {
        const start = m.index, end = start + m[0].length;
        emit(prev, start, false);
        emit(start, end, true);
        prev = end;
        const joined = m[0].replace(/\\\r?\n/g, '');
        const directive = /^[ \t\f\v]*#[ \t\f\v]*([a-z]\w*)\b([\s\S]*)$/.exec(joined);
        if (!directive)
            continue;
        const [, kind, expr] = directive;
        if (kind === 'if' || kind === 'ifdef' || kind === 'ifndef') {
            const test = kind === 'if' ? literalCondition(expr) : 'unknown';
            stack.push({ parent: state, remaining: invert(test), elseSeen: false });
            state = and(state, test);
        }
        else if (kind === 'elif' || kind === 'elifdef' || kind === 'elifndef' || kind === 'else') {
            const frame = stack[stack.length - 1];
            if (!frame || frame.elseSeen)
                return;
            const test = kind === 'else' ? 'active' : kind === 'elif' ? literalCondition(expr) : 'unknown';
            if (kind === 'else')
                frame.elseSeen = true;
            state = and(frame.parent, and(frame.remaining, test));
            frame.remaining = and(frame.remaining, invert(test));
        }
        else if (kind === 'endif') {
            const frame = stack.pop();
            if (!frame)
                return;
            state = frame.parent;
        }
        else if (kind === 'include' && state === 'active') {
            const header = source.slice(start + m[0].indexOf('#'), end).replace(/\\\r?\n/g, '');
            const lib = /^#[ \t]*include[ \t]*(?:<Library\/([A-Za-z_][\w-]*)\.h>|"Library\/([A-Za-z_][\w-]*)\.h")/.exec(header);
            if (lib)
                directIncludes.add(lib[1] ?? lib[2]);
        }
    }
    if (stack.length)
        return;
    emit(prev, source.length, false);
    return { active: active.join(''), possible: possible.join(''), unknown, directIncludes };
}
function includedLibraryClasses(text) {
    return conditionalViews(text)?.directIncludes ?? new Set();
}
const stampEquals = (a, b) => a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.size === b.size;
class BuildReportCache {
}
exports.BuildReportCache = BuildReportCache;
async function resolveBuildLibrary(input) {
    const { root, report: setting, caller, callerText, ownerFiles, name, dirtyFiles, cache, cancelled } = input;
    if (!ownerFiles.length || cancelled() || !/^[A-Za-z_]\w*$/.test(name))
        return;
    const verified = new Set(input.verifiedLibraryClasses);
    if ([...verified].some(lib => !/^[A-Za-z_][\w-]*$/.test(lib)))
        return;
    const evidence = verified.size ? 'verified-library-class' : 'direct-include';
    const classes = verified.size ? verified : includedLibraryClasses(callerText);
    if (!classes.size)
        return;
    const report = workspaceReportPath(root, setting);
    if (!report)
        return;
    const paths = win(root) ? path.win32 : path.posix;
    try {
        const actualRoot = await (0, promises_1.realpath)(root);
        const physical = async (file) => {
            const actual = await (0, promises_1.realpath)(file);
            if (!workspaceReportPath(actualRoot, actual))
                throw new Error('out-of-workspace path');
            return actual;
        };
        const actualReport = await physical(report);
        const stamp = await (0, promises_1.stat)(actualReport);
        if (!stamp.isFile() || stamp.size > REPORT_BYTES || dirtyFiles.some(f => sameFile(f, report)))
            return;
        let parsed;
        if (cache.current && sameFile(cache.current.file, actualReport) && stampEquals(cache.current.stamp, stamp))
            parsed = cache.current.parsed;
        else {
            parsed = parseBuildReport(await (0, promises_1.readFile)(actualReport, 'utf8'), root);
            if (!parsed || !stampEquals(stamp, await (0, promises_1.stat)(actualReport)) || cancelled())
                return;
            cache.current = { file: actualReport, stamp, parsed };
        }
        const owners = ownerFiles.flatMap(f => parsed.modules.get(normalize(f)) ?? []);
        if (owners.length !== 1 || owners[0].malformed || !owners[0].libraries.size || cancelled())
            return;
        const owner = owners[0];
        const validate = async (file, limit) => {
            if (cancelled() || dirtyFiles.some(f => sameFile(f, file)))
                throw new Error('changed input');
            const actual = await physical(file);
            const info = await (0, promises_1.stat)(actual);
            if (!info.isFile() || info.size > limit || info.mtimeMs > stamp.mtimeMs)
                throw new Error('stale or unsupported input');
            return actual;
        };
        const ownerFile = await validate(owner.file, SOURCE_BYTES);
        await Promise.all([validate(parsed.dsc, REPORT_BYTES), validate(caller, SOURCE_BYTES)]);
        const consumer = manifest(await (0, promises_1.readFile)(ownerFile, 'utf8'), owner.arch);
        const fromManifest = (inf, src) => paths.isAbsolute(src) || /^[A-Za-z]:/.test(src) || src.split(/[\\/]/).includes('..')
            ? undefined : workspaceReportPath(root, paths.resolve(paths.dirname(inf), src.replace(/[\\/]/g, paths.sep)), /\.(?:c|cc|cpp|cxx)$/i);
        const consumerListed = [...consumer.sources].some(([f, active]) => {
            const file = active && fromManifest(owner.file, f);
            return !!file && sameFile(file, caller);
        });
        if (!consumerListed || consumer.unsupported)
            return;
        const matching = [...owner.libraries].filter(([lib]) => classes.has(lib) && consumer.deps.has(lib));
        const hits = [];
        const occurrence = new RegExp('\\b' + name + '\\s*\\(');
        let scanned = 0;
        for (const [library, provider] of matching) {
            if (!provider)
                return;
            const providerFile = await validate(provider, SOURCE_BYTES);
            const inf = manifest(await (0, promises_1.readFile)(providerFile, 'utf8'), owner.arch);
            if (inf.unsupported || inf.provided.size !== 1 || !inf.provided.has(library))
                return;
            for (const [src, active] of inf.sources) {
                if (++scanned > MAX_PROVIDER_SOURCES)
                    return;
                const file = fromManifest(provider, src);
                if (!file)
                    return;
                const source = await (0, promises_1.readFile)(await validate(file, SOURCE_BYTES), 'utf8');
                if (!source.includes(name))
                    continue;
                const views = conditionalViews(source);
                if (!views || views.unknown.some(s => occurrence.test(s)))
                    return;
                const bodies = (0, implementationCore_1.findCBodies)(views.active, name, false);
                if (views.active !== views.possible) {
                    const possible = (0, implementationCore_1.findCBodies)(views.possible, name, false);
                    if (possible.length !== bodies.length || possible.some((o, i) => o !== bodies[i]))
                        return;
                }
                if (bodies.length && !active)
                    return;
                for (const offset of bodies)
                    hits.push({ file, offset, owner: owner.file, provider, library, arch: owner.arch, report, evidence });
                if (hits.length > 1)
                    return;
            }
        }
        if (!stampEquals(stamp, await (0, promises_1.stat)(actualReport)) || cancelled())
            return;
        return hits.length === 1 ? hits[0] : undefined;
    }
    catch {
        // Stale, malformed, inaccessible and ambiguous inputs fall back to ordinary navigation.
        return;
    }
}
//# sourceMappingURL=implementationBuildReport.js.map