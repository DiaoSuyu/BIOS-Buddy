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
exports.libraryHeaderClass = libraryHeaderClass;
exports.libraryCallbacks = libraryCallbacks;
const vscode = __importStar(require("vscode"));
const implementationCore_1 = require("./implementationCore");
function libraryHeaderClass(uri) {
    return /(?:^|[\\/])Library[\\/]([A-Za-z_][\w-]*)\.h$/i.exec(uri.path ?? uri.toString())?.[1];
}
// The module that initializes the table links the library, even when the
// consumer of the protocol belongs to a completely different module.
async function libraryCallbacks(modules, table, caller, names, scanFor) {
    const symbols = [...new Set(names)].filter(name => /^[A-Za-z_]\w*$/.test(name));
    if (!symbols.length)
        return [];
    const dependencies = await modules.libraryDependencies(table);
    if (!dependencies.size)
        return [];
    const folder = vscode.workspace.getWorkspaceFolder(table)?.uri.toString();
    const inFolder = (u) => !folder || vscode.workspace.getWorkspaceFolder(u)?.uri.toString() === folder;
    const declarations = new Map();
    const rankBy = symbols.join('_');
    await scanFor(symbols, rankBy, d => {
        const lib = libraryHeaderClass(d.uri);
        for (const symbol of symbols) {
            if (!(0, implementationCore_1.hasCPrototype)(d.getText(), symbol))
                continue;
            const classes = declarations.get(symbol) ?? new Set();
            classes.add(lib);
            declarations.set(symbol, classes);
        }
    }, u => dependencies.has(libraryHeaderClass(u) ?? '') && inFolder(u));
    if (!declarations.size)
        return [];
    const hits = [];
    const declared = new Set(declarations.keys());
    await scanFor(symbols, rankBy, async (d) => {
        const text = d.getText();
        for (const fn of (0, implementationCore_1.functionBodies)(text, declared, true)) {
            // A wrapper that calls the same protocol member again would send
            // navigation straight back through the dispatch being investigated.
            const body = (0, implementationCore_1.code)(text).slice(fn.start, fn.end);
            if (new RegExp('(?:->|\\.)\\s*' + fn.name + '\\s*\\(').test(body))
                continue;
            const providers = await modules.libraryProviders(d.uri, table, declarations.get(fn.name));
            if (!providers.length)
                continue;
            const evidence = providers.map(p => p.library + ' → ' + vscode.workspace.asRelativePath(p.file)).sort();
            hits.push({ d, offset: fn.offset, symbol: fn.name,
                evidence: 'Library candidate: ' + evidence.join(', ') + ' · active build not verified' });
        }
    }, u => /\.(?:c|cc|cpp|cxx)$/i.test(u.path ?? u.toString()) && u.toString() !== caller.toString() &&
        u.toString() !== table.toString() && inFolder(u), text => symbols.some(s => (0, implementationCore_1.findCBodies)(text, s, false).length > 0), true);
    return hits;
}
//# sourceMappingURL=implementationCallback.js.map