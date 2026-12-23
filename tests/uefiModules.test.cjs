const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path').posix;
const Module=require('node:module');
const uri=p=>({scheme:'file',authority:'',path:p,with({path:q}){return uri(q);},toString(){return 'file://'+p;}});
const getIndex=(docs,folder,disk,cache,returnClass=false)=>{const old=Module._load;const key=require.resolve('../out/uefiModules');delete require.cache[key];
  Module._load=function(name,...args){if(name==='vscode')return {workspace:{textDocuments:docs,getWorkspaceFolder:()=>folder,fs:disk,findFiles:disk?.findFiles},RelativePattern:class {constructor(root,pattern){Object.assign(this,{root,pattern});}},Uri:{joinPath:(d,...n)=>uri(path.join(d.path,...n))}};return old.call(this,name,...args);};
  try{const mod=require(key);return returnClass ? new mod.ModuleDirectoryCache() : new mod.ModuleIndex({isCancellationRequested:false},cache);}finally{Module._load=old;}};
const inf=(file,type,source)=>({uri:uri(file),getText:()=>`[Defines]\nMODULE_TYPE = ${type}\n[Sources]\n${source}`});
test('service table ownership distinguishes core vs driver and standalone MM vs traditional SMM',async()=>{
 const idx=getIndex([inf('/p/Core/Pei.inf','PEI_CORE','Pei.c'),inf('/p/Driver/Driver.inf','PEIM','D.c'),
    inf('/p/Mm/Core.inf','MM_CORE_STANDALONE','Mm.c'),inf('/p/Smm/Core.inf','SMM_CORE','Smm.c')]);
 assert.equal(await idx.serviceOwner(uri('/p/Core/Pei.c'),'PEI_CORE'),true);
 assert.equal(await idx.serviceOwner(uri('/p/Driver/D.c'),'PEI_CORE'),false);
 assert.equal(await idx.serviceOwner(uri('/p/Mm/Mm.c'),'MM_CORE_STANDALONE'),true);
 assert.equal(await idx.serviceOwner(uri('/p/Smm/Smm.c'),'MM_CORE_STANDALONE'),false);
 assert.equal(await idx.serviceOwner(uri('/p/Mm/Missing.c'),'MM_CORE_STANDALONE'),undefined);
});
test('mixed INF owners do not prove that a shared service table belongs to one firmware core',async()=>{
 const idx=getIndex([inf('/p/A.inf','PEI_CORE','Shared.c'),inf('/p/B.inf','PEIM','Shared.c')]);
 assert.equal(await idx.serviceOwner(uri('/p/Shared.c'),'PEI_CORE'),undefined);
});
test('MM caller mode is proven only by an unambiguous owning INF',async()=>{
 const idx=getIndex([inf('/p/Traditional.inf','DXE_SMM_DRIVER','T.c'),
  inf('/p/Standalone.inf','MM_STANDALONE','S.c'),
  inf('/p/Shared1.inf','MM_STANDALONE','Shared.c'),
  inf('/p/Shared2.inf','DXE_SMM_DRIVER','Shared.c'),
  inf('/p/Neutral.inf','BASE','Library.c')]);
 assert.equal(await idx.mmMode(uri('/p/T.c')),'traditional');
 assert.equal(await idx.mmMode(uri('/p/S.c')),'standalone');
 assert.equal(await idx.mmMode(uri('/p/Shared.c')),undefined);
 assert.equal(await idx.mmMode(uri('/p/Library.c')),undefined);
});

test('warm INF discovery avoids disk reads, while an unsaved editor INF remains authoritative',async()=>{
 const folder={uri:uri('/p')}; const calls=[];
 const disk={async readDirectory(d){calls.push(d.path);return d.path==='/p'?[['Core.inf',1]]:[];},
   async stat(){return {size:80};},async readFile(){return Buffer.from('[Defines]\nMODULE_TYPE = PEI_CORE\n[Sources]\nPei.c');}};
 const cache=getIndex([],folder,disk,undefined,true);
 const target=uri('/p/Pei.c');
 assert.equal(await getIndex([],folder,disk,cache).serviceOwner(target,'PEI_CORE'),true);
 assert.deepEqual(calls,['/p']);
 assert.equal(await getIndex([],folder,disk,cache).serviceOwner(target,'PEI_CORE'),true);
 assert.deepEqual(calls,['/p']);
 const dirty=inf('/p/Core.inf','PEIM','Pei.c');
 assert.equal(await getIndex([dirty],folder,disk,cache).serviceOwner(target,'PEI_CORE'),false);
 assert.deepEqual(calls,['/p']);
});

test('source sections are architecture evidence; comments are only hints',async()=>{
 const idx=getIndex([
  {uri:uri('/p/A.inf'),getText:()=> '[Defines]\n# VALID_ARCHITECTURES = IA32 X64\nMODULE_TYPE = DXE_DRIVER\n[Sources]\nA.c\n[Sources.X64]\nB.c'},
  inf('/p/Other.inf','DXE_DRIVER','B.c'),
 ]);
 assert.deepEqual([...(await idx.sourceArchitecture(uri('/p/A.c'))).hint],['IA32','X64']);
 assert.equal((await idx.sourceArchitecture(uri('/p/A.c'))).exact,undefined);
 assert.equal((await idx.sourceArchitecture(uri('/p/B.c'))).exact,undefined);
 const only=getIndex([{uri:uri('/p/A.inf'),getText:()=> '[Sources.X64]\nB.c'}]);
 assert.deepEqual([...(await only.sourceArchitecture(uri('/p/B.c'))).exact],['X64']);
});
test('DEC contract comes from a package declared by the caller INF',async()=>{
 const idx=getIndex([
  {uri:uri('/p/Consumer/A.inf'),getText:()=> '[Defines]\nMODULE_TYPE = DXE_DRIVER\n[Sources]\nA.c\n[Packages]\nPkg/Pkg.dec\n[Protocols]\ngValidProtocolGuid'},
  {uri:uri('/p/Pkg/Pkg.dec'),getText:()=> '[Protocols]\ngValidProtocolGuid = {0}\ngOtherProtocolGuid = {0}\n[LibraryClasses]\nIoLib|Include/Library/IoLib.h\nBadLib|../Other.h'},
 ],{uri:uri('/p')},{async readDirectory(){return [];}});
 const caller=uri('/p/Consumer/A.c');
 assert.equal(await idx.protocolContract(caller,new Set(['gValidProtocolGuid','gOtherProtocolGuid'])),'gValidProtocolGuid');
 assert.equal(await idx.protocolContract(caller,new Set(['gOtherProtocolGuid'])),undefined);
 const actual=await idx.libraryContracts(caller,new Set(['IoLib','BadLib']));
 assert.deepEqual(actual.map(r=>[r.library,r.header.path]),[['IoLib','/p/Pkg/Include/Library/IoLib.h']]);
});


test('protocol scope prefers a compatible provider and blocks impossible architecture or host candidates',async()=>{
 const {ImplementationScope,compareProviderEvidence}=require('../out/implementationScope');
 const spec=(name,type,body)=>({uri:uri('/p/'+name+'.inf'),getText:()=> '[Defines]\nMODULE_TYPE = '+type+'\n'+body});
 const caller=uri('/p/Caller.c');
 const idx=getIndex([
  spec('Caller','DXE_DRIVER','[Sources.X64]\nCaller.c'),
  spec('X64','DXE_DRIVER','[Sources.X64]\nX64.c'),
  spec('Other','DXE_DRIVER','[Sources.AARCH64]\nArm.c'),
  spec('Unknown','DXE_DRIVER','[Sources]\nUnknown.c'),
  spec('Host','HOST_APPLICATION','[Sources]\nHost.c'),
 ]);
 const scope=new ImplementationScope(idx,caller,'DXE');
 assert.equal(await scope.provider(uri('/p/Arm.c')),undefined);
 assert.equal(await scope.provider(uri('/p/Host.c')),undefined);
 const x64=await scope.provider(uri('/p/X64.c'));
 const unknown=await scope.provider(uri('/p/Unknown.c'));
 assert.equal(x64.architecture,'source-match');
 assert.equal(unknown.architecture,'unknown');
 assert.ok(compareProviderEvidence(x64,unknown)<0);
});

function getNativeTarget(docs,root,disk) {
    const old=Module._load, key=require.resolve('../out/implementationNativeTarget');
    delete require.cache[key];
    Module._load=function(name,...args){if(name==='vscode')return {workspace:{textDocuments:docs,getWorkspaceFolder:()=>({uri:root}),fs:disk}};return old.call(this,name,...args);};
    try{return require(key);}finally{Module._load=old;}
}
test('standalone source search is limited to object members of the identified make target, not adjacent source directories',async()=>{
    const doc=(file,text)=>({uri:uri(file),getText:()=>text});
    // Include a genuine subdirectory source and unrelated same-named bodies both
    // inside and outside this directory. Merely sharing a path is not evidence.
    const docs=[doc('/p/tools/GNUmakefile','APPNAME=Tool\nPARTS=core/worker.o\nOBJECTS=main.o \\\n  $(PARTS) ../skip.o /root.o $(shell anything)\nUNUSED=loose.o'),
      doc('/p/tools/Makefile','APPNAME=Tool\nOBJECTS=main.obj windows.obj')];
    const native=getNativeTarget(docs,uri('/p'),{async stat(){throw Error('missing');}});
    const tk={isCancellationRequested:false};
    const target=await native.nativeMakeTarget(uri('/p/tools/main.c'),tk);
    assert.ok(target); assert.equal(target.accepts(uri('/p/tools/core/worker.c')),true);
    assert.equal(target.accepts(uri('/p/tools/windows.cpp')),true);
    for(const other of ['/p/tools/loose.c','/p/dxe/main.c','/p/tools/core/worker.h','/p/skip.c'])
        assert.equal(target.accepts(uri(other)),false,other);
    assert.ok(await native.nativeMakeTarget(uri('/p/tools/core/worker.c'),tk),'ancestor manifest owns nested unit');
    assert.equal(await native.nativeMakeTarget(uri('/p/tools/unlisted.c'),tk),undefined);
    assert.equal(await native.nativeMakeTarget(uri('/p/tools/main.c'),{isCancellationRequested:true}),undefined);
    assert.equal(native.objectManifest('LIBNAME = FwLib\nOBJECTS=main.o'),undefined);
});
test('explicit non-library PEIM consumer and provider constraints rank over broad or pre-PI candidates without excluding either',async()=>{
    const cfg=(file,text)=>({uri:uri('/p/'+file+'.inf'),getText:()=>text});
    const docs=[cfg('Consumer','[Defines]\nMODULE_TYPE = PEIM\n[Sources]\nConsumer.c'),
      cfg('A','[Defines]\nMODULE_TYPE=SEC\nLIBRARY_CLASS=AllocLib\n[Sources]\nPre.c'),
      cfg('B','[Defines]\nMODULE_TYPE=PEIM\nLIBRARY_CLASS=AllocLib|PEIM PEI_CORE SEC\n[Sources]\nPei.c'),
      cfg('C','[Defines]\nMODULE_TYPE=BASE\nLIBRARY_CLASS=AllocLib\n[Sources]\nBase.c'),
      cfg('X','[Defines]\nMODULE_TYPE=DXE_DRIVER\nLIBRARY_CLASS=AllocLib|DXE_DRIVER\n[Sources]\nDxe.c')];
    const index=getIndex(docs); const classes=new Set(['AllocLib']);
    const query=(name,caller='Consumer.c')=>index.libraryProviders(uri('/p/'+name),uri('/p/'+caller),classes);
    const [pei]=await query('Pei.c'), [pre]=await query('Pre.c'), [base]=await query('Base.c');
    assert.equal(pei.support,'PEIM');assert.ok(pei.score>pre.score && pei.score>base.score);
    assert.equal(pre.support,undefined); assert.deepEqual(await query('Dxe.c'),[]);
    assert.equal((await query('Pei.c','Header.h'))[0].score,0,'no final module type without caller');
    assert.equal((await query('Pei.c','Pei.c'))[0].score,0,'library consumer can serve multiple module types');
});


test('source-only library contract follows the consumer package include chain, checks provider package/arch and excludes inactive literals',async()=>{
    const doc=(file,text)=>({uri:uri(file),getText:()=>text});
    const docs=[
      doc('/p/App/Main.inf','[Defines]\nMODULE_TYPE=DXE_DRIVER\n[Packages]\nPkg/Pkg.dec\n[Sources.X64]\nMain.c'),
      doc('/p/App/Neutral.inf','[Defines]\nMODULE_TYPE=BASE\nLIBRARY_CLASS=NeutralLib\n[Packages]\nPkg/Pkg.dec\n[Sources.X64]\nNeutral.c'),
      doc('/p/Pkg/Pkg.dec','[Includes]\nHeaders\n[LibraryClasses]\nGoodLib|Headers/Library/Good.h\nOffLib|Headers/Library/Off.h'),
      doc('/p/App/Private.h','#include "Private.h"\n#include <Bridge.h>'),
      doc('/p/Pkg/Headers/Bridge.h','#include <Library/Good.h>'),
      doc('/p/Pkg/Headers/Library/Good.h','VOID RunIt (VOID);'),
      doc('/p/Pkg/Headers/Library/Off.h','VOID RunIt (VOID);'),
      doc('/p/App/Forged.h','#include <Library/Good.h>'),
      doc('/p/Wrong/Wrong.inf','[Defines]\nLIBRARY_CLASS=GoodLib\n[Sources]\nWrong.c'),
      doc('/p/Provider/Provider.inf','[Defines]\nLIBRARY_CLASS=GoodLib\n[Sources.X64]\nRight.c\n[Sources.AARCH64]\nArm.c\n[Packages]\nPkg/Pkg.dec'),
    ];
    const i=getIndex(docs,{uri:uri('/p')},{async readDirectory(){return [];}});
    const caller=uri('/p/App/Main.c');
    const results=await i.libraryIncludes(caller,'#if 0\n#include <Library/Off.h>\n#endif\n/*\n#include "Forged.h"\n*/\n#include "Private.h"',s=>s.includes('RunIt'));
    assert.deepEqual(results.map(x=>[x.library,x.packageFile.path,x.chain.map(u=>u.path)]),[
      ['GoodLib','/p/Pkg/Pkg.dec',['/p/App/Main.c','/p/App/Private.h','/p/Pkg/Headers/Bridge.h','/p/Pkg/Headers/Library/Good.h']],
    ]);
    const inferred=new Map(results.map(r=>[r.library,r]));
    const providers=f=>i.libraryProviders(uri(f),caller,new Set(['GoodLib']),inferred);
    assert.equal((await providers('/p/Provider/Right.c')).length,1);
    assert.deepEqual(await providers('/p/Provider/Arm.c'),[]);
    assert.deepEqual(await providers('/p/Wrong/Wrong.c'),[]);
    assert.deepEqual([...(await i.libraryDependencies(caller))],[],'header evidence does not alter consumer INF metadata');
    assert.equal(await i.libraryConsumerScope(caller),true);
    assert.equal(await i.libraryConsumerScope(uri('/p/App/Neutral.c')),false,'an unrestricted library does not prove a final consuming module type');
});

test('native build accepts a linked sibling archive only when app, archive and object are all declared',async()=>{
    const doc=(file,text)=>({uri:uri(file),getText:()=>text});
    const target=doc('/p/build/Tool/GNUmakefile','APPNAME=Anything\nOBJECTS=Run.o\nLIBS = -lTools');
    const aggregate=doc('/p/build/GNUmakefile','APPLICATIONS = Tool\nLIBRARIES = Archive Unlinked');
    const archive=doc('/p/build/Archive/GNUmakefile','LIBNAME=Tools\nOBJECTS=Util.o');
    const unlinked=doc('/p/build/Unlinked/GNUmakefile','LIBNAME=Different\nOBJECTS=Copy.o');
    const wrongParent=doc('/p/GNUmakefile','LIBRARIES=Outside');
    const outside=doc('/p/Outside/GNUmakefile','LIBNAME=Tools\nOBJECTS=Wrong.o');
    const fake=doc('/p/build/Loose/GNUmakefile','LIBNAME=Tools\nOBJECTS=Fake.o');
    const read=(docs)=>getNativeTarget(docs,uri('/p'),{async stat(){throw Error('missing');}});
    const caller=uri('/p/build/Tool/Run.c'), util=uri('/p/build/Archive/Util.c');
    const tk={isCancellationRequested:false};
    const native=await read([target,aggregate,archive,unlinked,wrongParent,outside,fake]).nativeMakeTarget(caller,tk);
    assert.equal(native.accepts(util),true);
    assert.match(native.provenance(util),/links Tools archive \(Archive\/GNUmakefile\)/);
    for(const file of ['/p/build/Unlinked/Copy.c','/p/Outside/Wrong.c','/p/build/Loose/Fake.c','/p/build/Archive/Unlisted.c'])
        assert.equal(native.accepts(uri(file)),false);
    const noAggregate=await read([target,archive]).nativeMakeTarget(caller,tk);
    assert.equal(noAggregate.accepts(util),false);
    const windows=await read([doc('/p/build/Tool/Makefile','APPNAME=Anything\nOBJECTS=Run.obj\nLIBS = $(LIB_PATH)\\Tools.lib'),
        doc('/p/build/Makefile','APPLICATIONS = Tool\nLIBRARIES = Archive'),
        doc('/p/build/Archive/Makefile','LIBNAME=Tools\nOBJECTS=Util.obj')]).nativeMakeTarget(caller,tk);
    assert.equal(windows.accepts(util),true);
    assert.match(windows.provenance(util),/Makefile links Tools archive/);
});



test('exact library catalogue lists only parsed provider INF sources and merges unsaved metadata',async()=>{
    const spec=(library,sources)=>'[Defines]\nLIBRARY_CLASS = '+library+'\n[Sources.X64]\n'+sources;
    const files=new Map([
      ['/p/Lib/Lib.inf',spec('TargetLib|PEIM','Api.c\nHeader.h\nsub/Second.cpp')],
      ['/p/Lookalike/Other.INF',spec('TargetLibEx','Foreign.c')],
      ['/p/False/False.inf','[Packages]\nLIBRARY_CLASS=TargetLib\n[Sources]\nFalse.c'],
    ]);
    let listings=0,reads=0;
    const disk={
      async findFiles(query,omit,max){listings++;assert.equal(query.root.path,'/p');assert.ok(max>1024);return [...files.keys()].map(uri);},
      async stat(){return {size:100};},
      async readFile(u){reads++;return Buffer.from(files.get(u.path));},
    };
    const root={uri:uri('/p')},cache=getIndex([],root,disk,undefined,true);
    const caller=uri('/p/Client/Client.c'), classes=new Set(['TargetLib']);
    const scope=async(docs,fs=disk,c=cache)=>await getIndex(docs,root,fs,c).librarySources(caller,classes);
    assert.deepEqual((await scope([])).map(u=>u.path),['/p/Lib/Api.c','/p/Lib/sub/Second.cpp']);
    assert.deepEqual((await scope([])).map(u=>u.path),['/p/Lib/Api.c','/p/Lib/sub/Second.cpp']);
    assert.equal(listings,1);assert.equal(reads,3);
    const open=[
      {uri:uri('/p/Lib/Lib.inf'),getText:()=>spec('Renamed','Api.c')},
      {uri:uri('/p/Open/Open.inf'),getText:()=>spec('TargetLib','Dirty.c')},
      {uri:uri('/other/Outside.inf'),getText:()=>spec('TargetLib','Unrelated.c')},
    ];
    assert.deepEqual((await scope(open)).map(u=>u.path),['/p/Open/Dirty.c']);
    assert.equal(listings,1);assert.equal(reads,3);
    const cap={...disk,async findFiles(){return Array.from({length:1025},(_,i)=>uri('/p/Overflow'+i+'.inf'));}};
    assert.equal(await scope([],cap,getIndex([],root,cap,undefined,true)),undefined);
    const unreadable={...disk,async readFile(){throw Error('unreadable');}};
    assert.equal(await scope([],unreadable,getIndex([],root,unreadable,undefined,true)),undefined);
    assert.equal(reads,3,'a capped listing is not parsed and unreadability triggers the ordinary fallback');
});


test('direct Library/ search classifies checked alternates, including dirty architecture headers and quoted local shadowing',async()=>{
    const doc=(file,text)=>({uri:uri(file),getText:()=>text});
    const files=new Map([
      ['/p/Client/Main.inf','[Defines]\nMODULE_TYPE=DXE_DRIVER\n[Sources]\nMain.c\n[Packages]\nPkg/Pkg.dec'],
      ['/p/Pkg/Pkg.dec','[Includes]\nInclude\n[Includes.X64]\nX64\n[Includes.Common.Private]\nPrivate\n[LibraryClasses]\nExampleLib|Include/Library/ExampleLib.h'],
      ['/p/Pkg/Include/Library/ExampleLib.h','VOID Unrelated (VOID);'],
      ['/p/Pkg/X64/Library/ExampleLib.h','VOID NotYetChanged (VOID);'],
      ['/p/Pkg/Private/Library/ExampleLib.h','VOID PrivateDecl (VOID);'],
      ['/p/Other/Include/Library/ExampleLib.h','VOID UnownedDecl (VOID);'],
    ]);
    const dirty=doc('/p/Pkg/X64/Library/ExampleLib.h','VOID Wanted (VOID);');
    const checks=[];
    const fail=()=>{throw Object.assign(new Error('missing'),{code:'FileNotFound'});};
    const disk={
      async readDirectory(d){checks.push(d.path);
        const entries=[...files.keys()].filter(p=>path.dirname(p)===d.path).map(p=>[path.basename(p),1]);
        return entries.length ? entries : fail();},
      async stat(u){return files.has(u.path) ? {size:files.get(u.path).length} : fail();},
      async readFile(u){return files.has(u.path) ? Buffer.from(files.get(u.path)) : fail();},
    };
    const folder={uri:uri('/p')};
    const caller=uri('/p/Client/Main.c');
    const inspect=async(source,docs=[dirty],opts=disk)=>getIndex(docs,folder,opts).libraryDirectDeclarations(
        caller,source,new Set(['ExampleLib','MissingLib']),s=>s.includes('Wanted'));
    const angle=await inspect('#include <Library/ExampleLib.h>\n#include <Library/MissingLib.h>');
    assert.deepEqual([...angle.declared],['ExampleLib']);
    assert.deepEqual([...angle.covered],['ExampleLib']);
    assert.ok(!checks.includes('/p/Other/Include/Library'));
    assert.ok(!checks.includes('/p/Pkg/Private/Library'));
    const quoted=await inspect('#include "Library/ExampleLib.h"',[dirty,doc('/p/Client/Library/ExampleLib.h','VOID Shadowed (VOID);')]);
    assert.deepEqual([...quoted.declared],[]);
    assert.deepEqual([...quoted.covered],['ExampleLib']);
    const partial=await inspect('#include <Library/ExampleLib.h>',[dirty],{
      ...disk,async readDirectory(d){if(d.path==='/p/Pkg/Include/Library')throw Error('permission denied');return disk.readDirectory(d);},
    });
    assert.deepEqual([...partial.declared],['ExampleLib'],'keep direct evidence from a readable alternative');
    assert.deepEqual([...partial.covered],[],'an unreadable route must leave the safe fallback open');
    const missingDec=doc('/p/Client/Main.inf',files.get('/p/Client/Main.inf')+'\nMissing/Pkg.dec');
    const incomplete=await inspect('#include <Library/ExampleLib.h>',[dirty,missingDec]);
    assert.deepEqual([...incomplete.declared],['ExampleLib']);
    assert.deepEqual([...incomplete.covered],[]);
});
