const {test}=require('node:test');
const assert=require('node:assert/strict');
const Module=require('node:module');
const path=require('node:path');
const {macroDefinitions,macroIncludes}=require('../out/implementationMacro');

const find=(source,name='Wrap',before=Infinity)=>macroDefinitions(source,name,before).definitions;
test('forwarding requires one pure call shape with ordered, unmodified arguments',()=>{
    for(const replacement of ['Target(A,B)','(Target (A,B))','Target(-1,A,B,NULL)','Target(A,\\\n B)']){
        const text='#define Wrap(A,B) '+replacement+'\n';
        const [hit]=find(text);
        assert.equal(text.slice(hit.offset,hit.offset+4),'Wrap');
        assert.equal(hit.forwarding,'Target');
    }
    assert.equal(find('#define Wrap(...) Target(-1, -1, NULL, __VA_ARGS__)')[0].forwarding,'Target');
    for(const replacement of ['Target(B,A)','Target(A,A,B)','Target(A)','Target(A+1,B)','Target(A,#B)',
        'Tar ## get(A,B)','Target(A,B)+1','Obj->Target(A,B)','Target("extra",A,B)','Target(A,B,)',
        'do { Target(A,B); } while(0)','(A ? Target(A,B) : Other(A,B))','Wrap(A,B)']){
        assert.equal(find('#define Wrap(A,B) '+replacement)[0].forwarding,undefined,replacement);
    }
    assert.equal(find('#define Wrap (42)')[0].forwarding,undefined);
});

test('normal include guard is allowed; conditional or undefined macro cannot prove forwarding',()=>{
    const outer='#ifndef APP_H\n#define APP_H\n#define Wrap(A) Target(A)\n#endif\n';
    assert.equal(find(outer)[0].forwarding,'Target');
    const conditional='#if OPTION_A\n#define Wrap(A) Alpha(A)\n#else\n#define Wrap(A) Beta(A)\n#endif\n';
    assert.deepEqual(find(conditional).map(h=>[h.conditional,h.forwarding]),[[true,undefined],[true,undefined]]);
    assert.equal(find('#define Wrap(X) Target(X)\n#if OPT\n#undef Wrap\n#endif\n')[0].conditional,true);
    assert.deepEqual(find('#define Wrap(X) Target(X)\n#undef Wrap\n'),[]);
    assert.deepEqual(find('Wrap(x);\n#define Wrap(X) Target(X)', 'Wrap',0),[]);
    assert.deepEqual(find('/* #define Wrap(X) Bad(X) */\n#define Wrap(X) Target(X) \\\n#line is replacement').map(h=>h.forwarding),[undefined]);
    assert.deepEqual(macroIncludes('#include "Local.h"\n#if X\n#include <Library/Lib.h>\n#endif\n'),
        [{path:'Local.h',quoted:true,conditional:false},{path:'Library/Lib.h',quoted:false,conditional:true}]);
});

class Position{constructor(line,character){Object.assign(this,{line,character})}}
class Range{
    constructor(a,b){Object.assign(this,{start:a,end:b})}
}
class Location{
    constructor(uri,pos){Object.assign(this,{uri,range:new Range(pos,pos)})}
}
class Uri {
    constructor(p){this.path=p.startsWith('/') ? p : '/'+p;this.scheme='file';this.authority='';}
    toString(){return this.path.slice(1);}
    static joinPath(base,...parts){return new Uri(path.posix.join(base.path,...parts));}
}
function document(uri,text){
    uri=typeof uri==='string' ? new Uri(uri) : uri;
    return {uri,text,positionAt(offset){
        const lines=text.slice(0,offset).split('\n');return new Position(lines.length-1,lines.at(-1).length);
    },offsetAt(at){
        const lines=text.split('\n');return lines.slice(0,at.line).reduce((n,l)=>n+l.length+1,0)+at.character;
    },getText(range){return range ? text.slice(this.offsetAt(range.start),this.offsetAt(range.end)) : text;}};
}
async function command(caller,docs){
    const documents=[caller,...docs];
    const start=caller.positionAt(caller.text.indexOf('Wrap(')),end=new Position(start.line,start.character+4);
    let fn,jump,options,query;
    const fake={
        Position,Range,Location,Uri,ProgressLocation:{Notification:1},
        EventEmitter:class {event(){} fire(){} dispose(){}},
        workspace:{textDocuments:documents,getWorkspaceFolder:()=>({uri:new Uri("/")}),findFiles:async()=>documents.map(d=>d.uri),asRelativePath:u=>u.toString()},
        window:{activeTextEditor:{document:caller,selection:{start,end,active:start,isEmpty:false}},
            createTreeView:()=>({reveal:async()=>{},dispose(){}}),
            withProgress:async(_o,handler)=>handler({}, {isCancellationRequested:false}),
            showQuickPick:async choices=>{options=choices;return choices[0];},
            showInformationMessage:async()=>{},
            showTextDocument:async(u,opts)=>{jump=[u,opts.selection.start.line+1];}},
        commands:{registerCommand:(_name,cb)=>{fn=cb;return {};},executeCommand:async(name,...args)=>{
            if(name==='workbench.action.findInFiles') query=args[0];
            return [];
        }}
    };
    const key=path.resolve(__dirname,'../out/implementationFinder.js');
    for(const dep of [key,require.resolve('../out/implementationMacroSearch'),require.resolve('../out/implementationResults'),require.resolve('../out/uefiModules')])
        delete require.cache[require.resolve(dep)];
    const load=Module._load;
    try{
        Module._load=function(name,...args){return name==='vscode'?fake:load.call(this,name,...args);};
        require(key).registerImplementationFinder({subscriptions:[]});
    }finally{Module._load=load;}
    await fn();
    return {jump,options,query};
}

test('standalone editor command distinguishes macro definitions and same-INF/LibraryClass forwarded bodies',async()=>{
    const caller=document('App/User.c','#include <Library/ConsoleLib.h>\nVOID Run(VOID) { Wrap(Arg); }');
    const header=document('Pkg/Include/Library/ConsoleLib.h',
        '#pragma once\nVOID PrintImpl (INT Lead, ...);\n#define Wrap(...) PrintImpl(-1, __VA_ARGS__)');
    const provider=document('Lib/Output.c','VOID PrintImpl (INT Lead, ...)\n{\n}');
    const app=document('App/User.inf','[Defines]\nMODULE_TYPE=UEFI_APPLICATION\n[Sources]\nUser.c\n[Packages]\nPkg/Pkg.dec\n[LibraryClasses]\nConsoleLib');
    const lib=document('Lib/Output.inf','[Defines]\nLIBRARY_CLASS=ConsoleLib|UEFI_APPLICATION\n[Sources]\nOutput.c');
    const stray=document('Else/Ignore.h','#define Wrap(...) Skip(42)');
    const dec=document('Pkg/Pkg.dec','[Includes]\nInclude\n[LibraryClasses]\nConsoleLib|Include/Library/ConsoleLib.h');
    const foreign=document('Else/Include/Library/ConsoleLib.h','#define Wrap(...) Foreign(__VA_ARGS__)');
    const docs=[header,provider,app,lib,stray,dec,foreign];
    const r=await command(caller,docs);
    assert.deepEqual(r.jump,[provider.uri,1]);
    assert.match(r.options[0].detail,/Library candidate.*active build not verified/);
    assert.match(r.options[1].label,/Wrap \(macro definition\)/);
    assert.equal(r.options.find(o=>o.hit?.file===stray.uri || o.hit?.file===foreign.uri),undefined);
    const conflicting=document(header.uri,header.text.replace('#define','#if FOO\n#define')+'\n#else\n#define Wrap(...) PrintAnother(__VA_ARGS__)\n#endif');
    const variants=await command(caller,[conflicting,provider,app,lib,dec]);
    assert.equal(variants.options.filter(o=>o.hit?.reference==='macro definition').length,2);
    assert.ok(variants.options.every(o=>o.hit?.name!=='PrintImpl'));
    const otherDec=document('Else/Else.dec',dec.text);
    const withOther=document(app.uri,app.text.replace('Pkg/Pkg.dec','Pkg/Pkg.dec\nElse/Else.dec'));
    const ambiguous=await command(caller,[header,foreign,provider,withOther,lib,dec,otherDec]);
    assert.equal(ambiguous.options.filter(o=>o.hit?.reference==='macro definition').length,2);
    assert.ok(ambiguous.options.every(o=>o.hit?.name!=='PrintImpl'));
    const local=document('App/Local.c','#include "Plain.h"\nVOID Finish(INT A) {}\nVOID Run(VOID) { Wrap(Arg); }');
    const localHeader=document('App/Plain.h','#ifndef PLAIN_H\n#define PLAIN_H\n#define Wrap(A) Finish(A)\n#endif');
    const native=await command(local,[localHeader]);
    assert.deepEqual(native.jump,[local.uri,2]);
    const macroCallee=document(localHeader.uri,localHeader.text.replace('#define Wrap(A)', '#define Finish(A) Other(A)\n#define Wrap(A)'));
    const shadowed=await command(local,[macroCallee]);
    assert.deepEqual(shadowed.jump,[macroCallee.uri,4]);
    assert.equal(shadowed.options[0].hit.reference,'macro definition');
});
