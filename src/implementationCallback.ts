import * as vscode from 'vscode';
import { code, findCBodies, functionBodies, hasCPrototype } from './implementationCore';
import type { SearchDocument } from './implementationSource';
import type { ScanFor } from './implementationFinder';
import type { ModuleIndex } from './uefiModules';

export function libraryHeaderClass(uri:vscode.Uri): string | undefined {
    return /(?:^|[\\/])Library[\\/]([A-Za-z_][\w-]*)\.h$/i.exec(uri.path ?? uri.toString())?.[1];
}

interface Callback {
    d:SearchDocument;
    offset:number;
    symbol:string;
    evidence:string;
}

// The module that initializes the table links the library, even when the
// consumer of the protocol belongs to a completely different module.
export async function libraryCallbacks(modules:ModuleIndex, table:vscode.Uri, caller:vscode.Uri,
    names:string[], scanFor:ScanFor):Promise<Callback[]> {
    const symbols = [...new Set(names)].filter(name=>/^[A-Za-z_]\w*$/.test(name));
    if (!symbols.length) return [];
    const dependencies = await modules.libraryDependencies(table);
    if (!dependencies.size) return [];
    const folder = vscode.workspace.getWorkspaceFolder(table)?.uri.toString();
    const inFolder = (u:vscode.Uri)=>!folder || vscode.workspace.getWorkspaceFolder(u)?.uri.toString()===folder;
    const declarations = new Map<string,Set<string>>();
    const rankBy = symbols.join('_');
    await scanFor(symbols,rankBy,d=>{
        const lib = libraryHeaderClass(d.uri)!;
        for (const symbol of symbols) {
            if (!hasCPrototype(d.getText(),symbol)) continue;
            const classes = declarations.get(symbol) ?? new Set<string>();
            classes.add(lib);
            declarations.set(symbol,classes);
        }
    },u=>dependencies.has(libraryHeaderClass(u) ?? '') && inFolder(u));
    if (!declarations.size) return [];

    const hits:Callback[] = [];
    const declared = new Set(declarations.keys());
    await scanFor(symbols,rankBy,async d=>{
        const text = d.getText();
        for (const fn of functionBodies(text,declared,true)) {
            // A wrapper that calls the same protocol member again would send
            // navigation straight back through the dispatch being investigated.
            const body = code(text).slice(fn.start,fn.end);
            if (new RegExp('(?:->|\\.)\\s*'+fn.name+'\\s*\\(').test(body)) continue;
            const providers = await modules.libraryProviders(d.uri,table,declarations.get(fn.name)!);
            if (!providers.length) continue;
            const evidence = providers.map(p=>p.library+' → '+vscode.workspace.asRelativePath(p.file)).sort();
            hits.push({d,offset:fn.offset,symbol:fn.name,
                evidence:'Library candidate: '+evidence.join(', ')+' · active build not verified'});
        }
    },u=>/\.(?:c|cc|cpp|cxx)$/i.test(u.path ?? u.toString()) && u.toString()!==caller.toString() &&
        u.toString()!==table.toString() && inFolder(u),text=>symbols.some(s=>findCBodies(text,s,false).length>0),true);
    return hits;
}
