import { callback, cleaned, code, findProtocolRegistrations, functionScopes, memberAccess, receiverContext } from './implementationCore';
import { sourceBranch } from './implementationDefinition';
import type { ProtocolRegistration } from './implementationCore';

const id=/^[A-Za-z_]\w*$/;
// The named slots of EFI_RUNTIME_SERVICES in UefiSpec.h. Never use a
// variable's VendorGuid as evidence for the provider of a runtime service.
const runtimeSlots=new Set([
    'GetTime','SetTime','GetWakeupTime','SetWakeupTime','SetVirtualAddressMap','ConvertPointer',
    'GetVariable','GetNextVariableName','SetVariable','GetNextHighMonotonicCount','ResetSystem',
    'UpdateCapsule','QueryCapsuleCapabilities','QueryVariableInfo',
]);

// Accept canonical EDK II globals unless a local declaration or assignment
// hides them. An entry point can also take a typed EFI_SYSTEM_TABLE parameter.
export function runtimeReceiver(text:string, offset:number, name:string, access=memberAccess(text,offset)):string|undefined {
    if (!runtimeSlots.has(name)) return;
    const {receiver,field}=access;
    const root=receiver==='gRT' ? receiver : field?.name==='RuntimeServices' ? field.owner : undefined;
    if (!root) return;
    const expected=receiver ? 'EFI_RUNTIME_SERVICES' : 'EFI_SYSTEM_TABLE';
    const context=receiverContext(text,root,offset);
    if (context.type && context.type!==expected) return;
    const s=cleaned(text);
    const fn=functionScopes(s).find(f=>f.start<=offset && offset<f.end);
    const prefix=s.slice(fn?.paramsStart ?? 0,offset);
    if (changesGlobal(prefix,root)) return;
    if (root==='gRT' || root==='gST') {
        if (fn && (fn.params.includes(root) || hidesGlobal(prefix,root))) return;
    } else if (context.type!=='EFI_SYSTEM_TABLE') return;
    return receiver ? root : root+'->RuntimeServices';
}

// DXE drivers replace the core's placeholder slots after initialization.
// Match actual writes, not table copies, calls, comparisons or NULL resets.
export function runtimeBindings(text:string, name:string) {
    const hits:{name:string; offset:number; instance:string}[]=[];
    if (!runtimeSlots.has(name)) return hits;
    const s=cleaned(text);
    const writes=new RegExp('\\b'+name+'\\s*=(?!=)([^;{}]+);','g');
    for (const write of s.matchAll(writes)) {
        const at=write.index!;
        const rhs=write[1];
        const target=callback(rhs,at+write[0].length-1-rhs.length);
        if (!target || /^CoreEfiNotAvailableYet/.test(target.name) ||
            sourceBranch(text,at)==='disabled' || code(text).slice(at,target.offset).includes('#')) continue;
        const instance=runtimeReceiver(text,at,name);
        if (instance) hits.push({...target,instance});
    }
    return hits;
}

const compact=(s:string)=>s.replace(/\s+/g,'');
function scopesAt(s:string,offset:number) {
    const active:number[]=[];
    for (const m of s.slice(0,offset).matchAll(/[{}]/g)) {
        if (m[0]==='{') active.push(m.index!); else active.pop();
    }
    return active;
}

function hidesGlobal(scopeText:string,root:string) {
    const decl=new RegExp('\\b[A-Za-z_]\\w*\\s*\\*\\s*'+root+'\\b\\s*(?:[;,)=]|$)');
    return decl.test(scopeText);
}

function changesGlobal(scopeText:string,root:string) {
    const update=new RegExp('\\b'+root+'\\b\\s*(?:[+\\-*/%&|^]?=(?!=)|\\+\\+|--)'+
        '|(?:\\+\\+|--|&)\\s*\\(?\\s*\\b'+root+'\\b\\s*(?=[;,)]|$)');
    return update.test(scopeText);
}

export function isSystemTableReceiver(text:string,offset:number,root:string):boolean {
    if (!id.test(root) || !text.includes(root)) return false;
    const s=cleaned(text), fn=functionScopes(s).find(f=>f.start<=offset && offset<f.end);
    const prefix=fn && s.slice(fn.paramsStart,offset);
    return !!fn && !fn.params.includes(root) && !hidesGlobal(prefix!,root) && !changesGlobal(prefix!,root);
}

// A standard ABI declaration, not a guess based on spelling of the variable.
export function hasSystemTableDeclaration(text:string,root:string):boolean {
    return id.test(root) && new RegExp('\\b(?:extern|EXTERN)\\s+(?:CONST\\s+|const\\s+)?EFI_SYSTEM_TABLE\\s*\\*\\s*'+root+'\\s*;').test(code(text));
}

export function setsSystemTableField(text:string,root:string,field:string):boolean {
    return id.test(root) && id.test(field) &&
        new RegExp('\\b'+root+'\\s*->\\s*'+field+'\\s*=\\s*&').test(text);
}

// A source-backed assignment to gST->ConIn (or another verified field)
// must name exactly the object installed earlier on a reachable branch in
// the same function. Keep it a source candidate; firmware can replace it.
export function installedSystemTableFields(text:string,root:string,field:string):ProtocolRegistration[] {
    if (!setsSystemTableField(text,root,field)) return [];
    const s=cleaned(text), scopes=functionScopes(s), regs=findProtocolRegistrations(text), result=[];
    const re=new RegExp('\\b'+root+'\\s*->\\s*'+field+'\\s*=\\s*&\\s*\\(?\\s*([A-Za-z_]\\w*(?:\\s*(?:->|\\.)\\s*[A-Za-z_]\\w*)?)\\s*\\)?\\s*;','g');
    for (const assign of s.matchAll(re)) {
        const at=assign.index!, fn=scopes.find(f=>f.start<=at && at<f.end);
        if (!fn || fn.params.includes(root)) continue;
        const prefix=s.slice(fn.paramsStart,at);
        if (hidesGlobal(prefix,root) || changesGlobal(prefix,root)) continue;
        const body=s.slice(fn.start,at), way=scopesAt(body,body.length);
        if (!/(?:^|[;{}])\s*$/.test(body)) continue;
        const target=compact(assign[1]);
        for (const r of regs) {
            if (r.marker || r.offset<fn.start || r.offset>=at ||
                compact(r.interfaceText).replace(/^\&\((.*)\)$/,'&$1')!=='&'+target) continue;
            const then=scopesAt(body,r.offset-fn.start);
            if (then.length>way.length || !then.every((start,i)=>start===way[i])) continue;
            if (code(text).slice(r.offset,at).includes('#')) continue;
            result.push(r);
        }
    }
    return result;
}
