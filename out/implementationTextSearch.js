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
exports.bundledRipgrep = bundledRipgrep;
exports.searchSourceFiles = searchSourceFiles;
exports.searchSourceFilesByTerm = searchSourceFilesByTerm;
exports.searchLibraryManifestFiles = searchLibraryManifestFiles;
const child_process_1 = require("child_process");
const promises_1 = require("fs/promises");
const os_1 = require("os");
const path = __importStar(require("path"));
const SOURCES = '*.{c,h,cc,cpp,hpp,inc,inl,C,H}';
// Give a lone scan ripgrep's hardware-aware default. Avoid a full native worker
// pool per root when independent queries or multiple workspace roots overlap.
let activeScans = 0;
async function bundledRipgrep(appRoot) {
    if (!appRoot || !path.isAbsolute(appRoot))
        return;
    const executable = process.platform === 'win32' ? 'rg.exe' : 'rg';
    const platform = process.platform + '-' + process.arch;
    const paths = [
        ['@vscode', 'ripgrep-universal', 'bin', platform],
        ['@vscode', 'ripgrep-' + platform, 'bin'],
        ['@vscode', 'ripgrep', 'bin'],
        ['vscode-ripgrep', 'bin'],
    ];
    for (const modules of ['node_modules.asar.unpacked', 'node_modules']) {
        for (const parts of paths) {
            const candidate = path.join(appRoot, modules, ...parts, executable);
            try {
                await (0, promises_1.access)(candidate);
                return candidate;
            }
            catch { /* Try older layouts. */ }
        }
    }
}
function searchSourceFiles(binary, root, terms, exclude, signal, guidDefinitions = false, includeSourcePaths) {
    if (!path.isAbsolute(root) || (!terms.length && !guidDefinitions) || terms.some(term => !/^[A-Za-z_]\w*$/.test(term)))
        return Promise.resolve(undefined);
    // An explicit manifest scope must not silently broaden into a workspace scan.
    // Exact root-relative include globs retain normal ripgrep ignore/exclude rules.
    const include = includeSourcePaths?.map(p => {
        const relative = path.relative(root, p);
        return !relative || path.isAbsolute(relative) || relative.split(path.sep)[0] === '..' ||
            /[\x00-\x1f\[\]{}*?!]/.test(relative) ? undefined : '/' + relative.split(path.sep).join('/');
    });
    if (include && !include.length)
        return Promise.resolve([]);
    if (include && (guidDefinitions || include.length > 384 || include.some(g => !g) ||
        include.reduce((n, g) => n + (g?.length ?? 0) + 10, 0) > 18000))
        return Promise.resolve(undefined);
    return new Promise(resolve => {
        // Windows metadata queries touch every source tree directory. The native
        // default can underuse high-core desktops; cap explicitly only for
        // this broad, lone scan. Symbol queries keep the ordinary default.
        const parallel = guidDefinitions && process.platform === 'win32' && !activeScans
            ? (0, os_1.availableParallelism)?.() ?? 0 : 0;
        const threads = activeScans ? '4' : parallel >= 24 ? '24' : '0';
        const args = ['--no-config', '--files-with-matches', '--null', '--max-filesize', '2M', '--threads', threads];
        for (const glob of include ?? [SOURCES])
            args.push(include && process.platform === 'win32' ? '--iglob' : '--glob', glob);
        if (guidDefinitions) {
            // A bare numeric or identifier macro is extremely common. Only accept
            // aliases mentioning GUID, plus literals, comments and continuations.
            args.push('--glob', '*.{dec,DEC}', '-e', [
                String.raw `(?i-u)^\s*\[(?:ppis|protocols|guids)\b`,
                String.raw `(?i-u)^\s*#\s*define\s+(?:\w*guid\w*\s+|\w+\s+(?:[\\{/]|\(?\s*\w*guid|[a-f0-9]{8}-))`,
                String.raw `(?i-u)^[ \t]*#\s*(?:/\*|\\|define(?:/\*|\\|[ \t]+(?:/\*|\\|\w+(?:/\*|\\))))`,
                String.raw `(?i-u)\b(?:EFI_GUID|GUID)\b\s*(?:$|/[/*]|\\|\w+\s*(?:=|$|/[/*]|\\|\w+\s*=))`,
            ].join('|'));
        }
        else
            args.push('--fixed-strings', '--word-regexp');
        for (const glob of exclude)
            args.push('--glob', '!' + glob);
        // Metadata uses regex mode. Keep each additional literal a complete C identifier.
        for (const term of terms)
            args.push('-e', guidDefinitions ? '(?-u:\\b' + term + '\\b)' : term);
        args.push('--', '.');
        activeScans++;
        try {
            (0, child_process_1.execFile)(binary, args, { cwd: root, signal, windowsHide: true, timeout: 8000, maxBuffer: 8 * 1024 * 1024 }, (error, output) => {
                activeScans--;
                if (error) {
                    resolve(error.code === 1 ? [] : undefined);
                    return;
                }
                const files = output.split('\0').filter(Boolean).map(p => path.resolve(root, p)).filter(file => {
                    const rel = path.relative(root, file);
                    return rel !== '' && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
                });
                resolve(files);
            });
        }
        catch {
            activeScans--;
            resolve(undefined);
        }
    });
}
const BATCH_TERMS = 24;
const BATCH_LIMIT = 8 * 1024 * 1024;
const BATCH_PATHS = 16384;
const BATCH_MATCHES = 350000;
// With explicit headings and NUL-delimited paths, rg writes one block:
//   path NUL term LF term LF (LF before the next path)
// The grammar permits whitespace/newlines in a filename but not within a
// match, because all requested terms are ASCII C identifiers. Any diagnostic
// (including rg's binary-file warning in stdout) invalidates the whole batch.
function decodeBatch(root, terms, data) {
    const found = new Map(terms.map(term => [term, new Set()]));
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let at = 0, groups = 0, matches = 0;
    while (at < data.length) {
        const nul = data.indexOf(0, at);
        if (nul <= at || ++groups > BATCH_PATHS)
            return;
        let file;
        try {
            file = path.resolve(root, decoder.decode(data.subarray(at, nul)));
        }
        catch {
            return;
        }
        const relative = path.relative(root, file);
        if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep))
            return;
        at = nul + 1;
        let count = 0;
        while (at < data.length) {
            const newline = data.indexOf(10, at);
            if (newline < 0)
                return;
            const end = newline > at && data[newline - 1] === 13 ? newline - 1 : newline;
            if (end === at) {
                if (newline + 1 === data.length)
                    return;
                at = newline + 1;
                break;
            }
            // Our request bounds every term. A longer line is necessarily
            // malformed, e.g. rg stopped on binary text after a first hit.
            if (end - at > 256 || ++matches > BATCH_MATCHES)
                return;
            const files = found.get(data.toString('utf8', at, end));
            if (!files)
                return;
            files.add(file);
            count++;
            at = newline + 1;
        }
        if (!count)
            return;
    }
    return new Map([...found].map(([term, files]) => [term, [...files]]));
}
function searchSourceFilesByTerm(binary, root, terms, exclude, signal) {
    if (!path.isAbsolute(root) || !terms.length || terms.length > 128 || signal.aborted ||
        terms.some(term => term.length > 256 || !/^[A-Za-z_]\w*$/.test(term)))
        return Promise.resolve(undefined);
    const distinct = [...new Set(terms)];
    if (distinct.length > BATCH_TERMS)
        return Promise.resolve(undefined);
    const args = ['--no-config', '--fixed-strings', '--word-regexp', '--max-filesize', '2M',
        '--threads', activeScans ? '4' : '0', '--glob', SOURCES,
        '--heading', '--null', '--only-matching', '--with-filename', '--no-line-number', '--no-column', '--color', 'never'];
    for (const glob of exclude)
        args.push('--glob', '!' + glob);
    for (const term of distinct)
        args.push('-e', term);
    args.push('--', '.');
    // Leave room under the Windows command-line limit even with escaping.
    if (args.reduce((n, arg) => n + arg.length + 4, 0) > 12000)
        return Promise.resolve(undefined);
    return new Promise(resolve => {
        activeScans++;
        try {
            (0, child_process_1.execFile)(binary, args, { cwd: root, signal, windowsHide: true, timeout: 8000, maxBuffer: BATCH_LIMIT, encoding: 'buffer' }, (error, stdout, stderr) => {
                activeScans--;
                if (signal.aborted || stderr.length) {
                    resolve(undefined);
                    return;
                }
                if (error) {
                    resolve(error.code === 1 && !stdout.length ? new Map(distinct.map(term => [term, []])) : undefined);
                    return;
                }
                resolve(stdout.length ? decodeBatch(root, distinct, stdout) : undefined);
            });
        }
        catch {
            activeScans--;
            resolve(undefined);
        }
    });
}
// Discover manifests, not symbols. Decode/validate matching INFs before trusting
// a source location. Search ignored metadata too: a source can be searchable
// even when its nearby INF is ignored by the source-search configuration.
function searchLibraryManifestFiles(binary, root, classes, signal) {
    if (!path.isAbsolute(root) || !classes.length || classes.length > 32 ||
        classes.some(c => !/^[A-Za-z_][\w-]*$/.test(c)))
        return Promise.resolve(undefined);
    const pattern = '^[ \\t]*(?i:LIBRARY_CLASS)[ \\t]*=[ \\t]*(?:' + classes.join('|') + ')[ \\t]*(?:[|#]|\\r?$)';
    const args = ['--no-config', '--hidden', '--no-ignore', '--files-with-matches', '--null', '--max-filesize', '1M',
        '--iglob', '*.inf', '--glob', '!**/{.git,.svn,node_modules,Build,build,out}/**', '-e', pattern, '--', '.'];
    return new Promise(resolve => {
        try {
            (0, child_process_1.execFile)(binary, args, { cwd: root, signal, windowsHide: true, timeout: 5000, maxBuffer: 2 * 1024 * 1024 }, (error, data) => {
                if (error) {
                    resolve(error.code === 1 ? [] : undefined);
                    return;
                }
                const files = data.split('\0').filter(Boolean).map(f => path.resolve(root, f));
                if (files.length > 512 || files.some(f => {
                    const rel = path.relative(root, f);
                    return !rel || path.isAbsolute(rel) || rel.split(path.sep)[0] === '..';
                }))
                    resolve(undefined);
                else
                    resolve(files);
            });
        }
        catch {
            resolve(undefined);
        }
    });
}
//# sourceMappingURL=implementationTextSearch.js.map