import * as vscode from 'vscode';
import { code, findCBodies, hasCPrototype } from './implementationCore';
import { macroDefinitions, macroIncludes, MacroDefinition } from './implementationMacro';
import { libraryHeaderClass } from './implementationCallback';
import type { ScanFor } from './implementationFinder';
import { SearchDocument, utf8SearchDocument } from './implementationSource';
import type { ModuleIndex } from './uefiModules';

const normalize=(u:vscode.Uri)=>(u.path ?? u.toString()).replace(/\\/g,'/').toLowerCase();
const header=(u:vscode.Uri)=>/\.(?:h|hpp|inc|inl)$/i.test(u.path ?? u.toString());
const macroLine=(name:string)=>new RegExp('^[ \\t]*#[ \\t]*(?:define|undef)[ \\t]+'+name+'\\b','m');
export function mayDefineMacro(text:string,name:string) {
    return /^[A-Za-z_]\w*$/.test(name) && macroLine(name).test(text);
}

// One search snapshot owns this small cache; unsaved buffers always win.
export class MacroHeaderCache {
    private readonly files=new Map<string,{doc?:SearchDocument;size:number}>();
    private readonly directories=new Map<string,Promise<Set<string>|undefined>>();
    private bytes=0;

    private async inDirectory(uri:vscode.Uri):Promise<boolean> {
        const directory=vscode.Uri.joinPath(uri,'..');
        const id=normalize(directory);
        let pending=this.directories.get(id);
        if (!pending) {
            pending=(async()=>{
                try {
                    const list=await vscode.workspace.fs.readDirectory(directory);
                    return list.length<=1024 ? new Set(list.map(([name])=>name.toLowerCase())) : undefined;
                } catch(error) {
                    if ((error as vscode.FileSystemError)?.code==='FileNotFound') return new Set<string>();
                    return;
                }
            })();
            if (this.directories.size>=96) this.directories.delete(this.directories.keys().next().value!);
            this.directories.set(id,pending);
        }
        const list=await pending;
        return !list || list.has(normalize(uri).split('/').pop()!);
    }

    async read(uri:vscode.Uri,token:vscode.CancellationToken):Promise<SearchDocument|undefined> {
        const id=normalize(uri);
        const open=vscode.workspace.textDocuments.find(d=>normalize(d.uri)===id);
        if (open) return open.getText().length<=384*1024 ? open : undefined;
        if (this.files.has(id)) return this.files.get(id)?.doc;
        if (token.isCancellationRequested) return;
        let bytes=0,doc:SearchDocument|undefined;
        try {
            if (!await this.inDirectory(uri)) return;
            if ((await vscode.workspace.fs.stat(uri)).size>384*1024) return;
            const buffer=await vscode.workspace.fs.readFile(uri);
            bytes=buffer.byteLength;
            if (bytes>384*1024) return;
            doc=utf8SearchDocument(uri,buffer);
        } catch(error) {
            if ((error as vscode.FileSystemError)?.code!=='FileNotFound') return;
        }
        if (!token.isCancellationRequested && !this.files.has(id)) {
            for (const [key,item] of this.files) {
                if (this.files.size<128 && this.bytes+bytes<=4*1024*1024) break;
                this.files.delete(key);
                this.bytes-=item.size;
            }
            this.files.set(id,{doc,size:bytes});
            this.bytes+=bytes;
        }
        return doc;
    }
}

interface MacroSite extends MacroDefinition { d:SearchDocument }
export interface MacroTarget { d:SearchDocument; offset:number; name:string; reason:string; definition?:boolean }

// No build-selected C body: a lexical definition under a platform switch
// should never become the only chosen implementation for a macro.
function unconditionalBody(text:string,at:number) {
    let depth=0;
    for (const m of code(text).slice(0,at).matchAll(/^[ \t]*#[ \t]*(if(?:def|ndef)?|endif)\b/gm)) {
        if (m[1]==='endif') depth=Math.max(0,depth-1); else depth++;
    }
    return depth===0;
}

export async function macroTargets(doc:SearchDocument,offset:number,name:string,modules:ModuleIndex,scanFor:ScanFor,
    read:(u:vscode.Uri)=>Promise<SearchDocument|undefined>,token:vscode.CancellationToken,
    directHeader?:(d:SearchDocument)=>void):Promise<MacroTarget[]> {
    if (!/^[A-Za-z_]\w*$/.test(name)) return [];
    const text=doc.getText();
    const root=vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.toString();
    const sameWorkspace=(u:vscode.Uri)=>!root || vscode.workspace.getWorkspaceFolder(u)?.uri.toString()===root;
    const headerDocs=new Map<string,{d:SearchDocument;conditional:boolean}>();
    const direct=new Map<string,SearchDocument>();
    const visited=new Set<string>();
    const open=new Map(vscode.workspace.textDocuments.map(d=>[normalize(d.uri),d]));
    const known=macroIncludes(text,offset);
    let roots:Promise<vscode.Uri[]>|undefined;
    let incomplete=false;
    async function exact(u:vscode.Uri) {
        if (!sameWorkspace(u) || !header(u) || token.isCancellationRequested) return;
        return open.get(normalize(u)) ?? await read(u);
    }
    async function collect(parent:SearchDocument,inc:ReturnType<typeof macroIncludes>,depth:number,inherited:boolean) {
        if (inc.length>32) incomplete=true;
        const includes=await Promise.all(inc.slice(0,32).map(async include=>{
            if (token.isCancellationRequested) return {include,matches:[],conditional:inherited};
            const conditional=inherited || include.conditional;
            const localPath=normalize(parent.uri).replace(/[^/]*$/,'')+include.path.toLowerCase();
            let local:SearchDocument|undefined=include.quoted ? open.get(localPath) : undefined;
            if (include.quoted && !local && parent.uri.scheme)
                local=await exact(vscode.Uri.joinPath(parent.uri,'..',include.path));
            const searchRoots=local ? [] : await (roots ??= modules.packageIncludeRoots(doc.uri));
            if (searchRoots.length>20) incomplete=true;
            const found=local ? [local] : await Promise.all(searchRoots.slice(0,20).map(root=>exact(vscode.Uri.joinPath(root,include.path))));
            const matches=[...new Map(found.flatMap(d=>d ? [[normalize(d.uri),d] as const] : [])).values()];
            return {include,matches,conditional};
        }));
        for (const {include,matches,conditional} of includes) {
            for (const d of matches) {
                const key=normalize(d.uri);
                const guarded=conditional || matches.length>1;
                if (!depth && !guarded) direct.set(key,d);
                const old=headerDocs.get(key);
                headerDocs.set(key,{d,conditional:(old?.conditional ?? true) && guarded});
                // A local wrapper header is a normal place for direct EDK II
                // includes. Do not fan out through every system header.
                if (include.quoted && depth<1 && !visited.has(key)) {
                    visited.add(key);
                    await collect(d,macroIncludes(d.getText()),depth+1,guarded);
                }
            }
        }
    }
    if (known.length) await collect(doc,known,0,false);
    if (!incomplete && directHeader) for (const d of direct.values()) directHeader(d);
    function visible(symbol:string) {
        const local=macroDefinitions(text,symbol,offset);
        const defs:MacroSite[]=local.definitions.map(def=>({...def,d:doc}));
        let mutated=local.changed && !defs.length;
        for (const {d,conditional} of headerDocs.values()) {
            if (!mayDefineMacro(d.getText(),symbol)) continue;
            const inHeader=macroDefinitions(d.getText(),symbol);
            if (inHeader.changed && !inHeader.definitions.length) mutated=true;
            for (const def of inHeader.definitions) defs.push({...def,conditional:conditional || def.conditional,d});
        }
        return {defs,mutated};
    }
    const {defs,mutated}=visible(name);
    if (!defs.length) return [];
    const result=defs.map(({d,offset,conditional})=>({d,offset,name,definition:true,reason:conditional || mutated || incomplete || defs.length>1 ?
        'Macro definition; active preprocessor variant not verified.' : 'Macro definition; not a callable function body.'}));
    const def=defs.length===1 && !mutated && !incomplete ? defs[0] : undefined;
    const target=def && !def.conditional && def.forwarding;
    if (!target || token.isCancellationRequested) return result;
    const other=visible(target);
    if (other.defs.length || other.mutated) return result;

    const detail='Macro '+name+' forwards to '+target;
    const bodies:MacroTarget[]=[];
    const local=findCBodies(text,target).filter(at=>unconditionalBody(text,at));
    for (const at of local) bodies.push({d:doc,name:target,offset:at,reason:detail+'; body in caller file.'});

    const phase=await modules.phase(doc.uri);
    if (!bodies.length && await modules.owned(doc.uri)) {
        const siblings=new Set((await modules.siblings(doc.uri,phase)).map(normalize));
        if (siblings.size) await scanFor([target],target,d=>{
            for (const at of findCBodies(d.getText(),target,false)) if (unconditionalBody(d.getText(),at))
                bodies.push({d,name:target,offset:at,reason:detail+'; body in same INF.'});
        },u=>siblings.has(normalize(u)),text=>findCBodies(text,target,false).length>0,true);
    }
    if (!bodies.length) {
        const lib=libraryHeaderClass(def.d.uri);
        if (lib && hasCPrototype(def.d.getText(),target) && (await modules.libraryDependencies(doc.uri)).has(lib)) {
            const scores=new Map<string,number>();
            await scanFor([target],target,async d=>{
                const instances=await modules.libraryProviders(d.uri,doc.uri,new Set([lib]));
                if (!instances.length) return;
                scores.set(normalize(d.uri),Math.max(...instances.map(x=>x.score)));
                for (const at of findCBodies(d.getText(),target,false)) if (unconditionalBody(d.getText(),at))
                    bodies.push({d,name:target,offset:at,reason:'Library candidate: '+detail+
                        '; '+instances.map(x=>vscode.workspace.asRelativePath(x.file)).join(', ')+'; active build not verified.'});
            },u=>/\.(?:c|cc|cpp|cxx)$/i.test(u.path ?? u.toString()) && sameWorkspace(u),
            s=>findCBodies(s,target,false).length>0,true);
            bodies.sort((a,b)=>(scores.get(normalize(b.d.uri)) ?? 0)-(scores.get(normalize(a.d.uri)) ?? 0) ||
                normalize(a.d.uri).localeCompare(normalize(b.d.uri)) || a.offset-b.offset);
        }
    }
    return [...bodies,...result];
}
