import { code, findCBodies } from './implementationCore';
import { includeGuardStart } from './implementationMacro';

type Cancel = {isCancellationRequested:boolean; onCancellationRequested?:(run:()=>void)=>{dispose():void}};

// F12 evidence is optional. Spend one budget across the query, receiver and
// binding lookups; file/index work between lookups does not consume it.
export class DefinitionBudget {
    constructor(private remaining=300) {}
    async run<T>(fetch:()=>Promise<T[]>, token:Cancel):Promise<T[]> {
        if (this.remaining<=0 || token.isCancellationRequested) return [];
        const started=Date.now();
        let timer:ReturnType<typeof setTimeout>|undefined;
        let subscription:{dispose():void}|undefined;
        const stop=new Promise<T[]>(resolve=>{
            timer=setTimeout(()=>resolve([]),this.remaining);
            subscription=token.onCancellationRequested?.(()=>resolve([]));
        });
        try {
            return await Promise.race([stop,Promise.resolve().then(fetch).catch(()=>[])]);
        } finally {
            if (timer) clearTimeout(timer);
            subscription?.dispose();
            this.remaining=Math.max(0,this.remaining-Math.max(1,Date.now()-started));
        }
    }
}

// Recognize the literal disabled case without evaluating build flags. Other
// conditional alternatives cannot authorize a fast jump.
export function sourceBranch(text:string,offset:number,header=false):'plain'|'conditional'|'disabled' {
    const guard=header ? includeGuardStart(text) : undefined;
    const frames:Array<'guard'|boolean>=[];
    const pre=code(text).slice(0,offset);
    for (const m of pre.matchAll(/^[ \t]*#[ \t]*(if(?:def|ndef)?|elif|else|endif)\b([^\r\n]*)/gm)) {
        if (m[1]==='endif') frames.pop();
        else if (m[1]==='elif' || m[1]==='else') {
            if (frames.length) frames[frames.length-1]=m[1]==='elif' && /^\s*0\s*$/.test(m[2]);
        } else frames.push(guard!==undefined && m.index!<=guard && guard<=m.index!+m[0].length ?
            'guard' : m[1]==='if' && /^\s*0\s*$/.test(m[2]));
    }
    return frames.includes(true) ? 'disabled' : frames.some(f=>f!=='guard') ? 'conditional' : 'plain';
}

export function inlineHeaderBodies(text:string,name:string):number[] {
    if (!/\b(?:inline|INLINE|__inline)\b/.test(text)) return [];
    const masked=code(text);
    return findCBodies(text,name).filter(at=>{
        const prefix=masked.slice(0,at).match(/[^;{}]*$/)?.[0] ?? '';
        return /\bstatic\b/i.test(prefix) && /\b(?:inline|INLINE|__inline)\b/.test(prefix) &&
            sourceBranch(text,at,true)==='plain';
    });
}

export function definitionBodyAt(text:string,name:string,at:number,allowStatic:boolean):number|undefined {
    // A range that points at a declaration, a type on the same line or a
    // nearby different occurrence is not proof from the provider.
    const visible=findCBodies(text,name,allowStatic).filter(n=>sourceBranch(text,n)!=='disabled');
    if (visible.length!==1) return;
    const body=visible[0];
    return at>=body && at<body+name.length && sourceBranch(text,body)==='plain' ? body : undefined;
}