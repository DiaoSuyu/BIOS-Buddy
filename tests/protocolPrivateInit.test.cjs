const {test}=require('node:test');
const assert=require('node:assert/strict');
const {privateProtocolRoutes,privateProtocolRouteBindings}=require('../out/implementationPrivateInit');

const known=[{owner:'DEVICE',field:'Interface',index:0}];
const reg='InstallProtocolInterface (&Handle, &Guid, EFI_NATIVE_INTERFACE, &Dev->Interface);';
const installed= s=>privateProtocolRoutes(s,'&Dev->Interface',s.lastIndexOf('InstallProtocolInterface'),known);
const bind=(route,s,headers=[])=>privateProtocolRouteBindings(route,s,'DEMO_PROTOCOL','Work',0,headers);
const caller=(before,after=reg)=>'VOID RegisterDevice (DEVICE *Dev) { '+before+' gBS->'+after+' }';
const copyBody='STATIC DEMO_PROTOCOL Template = { Implementation };\n'+
    'VOID InitDevice (IN DEVICE *Dev) {\n'+
    ' CopyMem (&Dev->Interface, &Template, sizeof Template);\n'+
    ' if (Enabled) { Dev->Interface.Other = Different; }\n}\n';

test('installed object proves the local initializer and a whole-table CopyMem with sizeof expression',()=>{
    const src=caller('InitDevice (Dev);');
    const routes=installed(src);
    assert.deepEqual(routes.map(x=>[x.kind,x.name]),[['initializer','InitDevice']]);
    const matches=bind(routes[0],copyBody);
    assert.deepEqual(matches.map(m=>[m.name,m.route]),[['Implementation','InitDevice']]);
    assert.equal(matches[0].offset,copyBody.indexOf('Implementation'));
    assert.equal(bind(routes[0],copyBody.replace('sizeof Template','sizeof (DEMO_PROTOCOL)'))[0].name,'Implementation');
    // C's "sizeof *Dev" is an expression, not a conflicting pointer declaration.
    assert.equal(installed(caller('Dev = AllocateZeroPool (sizeof *Dev); InitDevice (Dev);')).at(-1).name,'InitDevice');
});

test('initializer and template must match the exact object, selected member and entire interface copy',()=>{
    assert.equal(installed(caller('if (Flag) InitDevice (Dev);')).length,0);
    assert.equal(installed(caller('if (Flag) { InitDevice (Dev); }')).length,0);
    assert.equal(installed(caller('InitDevice (Other);')).length,0);
    assert.equal(installed(caller('InitDevice (Dev); Dev->Interface = Backup;')).length,0);
    const route=installed(caller('InitDevice (Dev);'))[0];
    assert.deepEqual(bind(route,copyBody.replace('sizeof Template','sizeof (UINTN)')),[]);
    assert.deepEqual(bind(route,copyBody.replace('&Dev->Interface','&Other->Interface')),[]);
    assert.deepEqual(bind(route,copyBody.replace('Dev->Interface.Other','Dev->Interface.Work')),[]);
    assert.deepEqual(bind(route,copyBody.replace('DEVICE *Dev','DIFFERENT *Dev')),[]);
    const changed=installed(caller('InitDevice (Dev); Dev->Interface.Work = Override;'))[0];
    assert.deepEqual(bind(changed,copyBody),[]);
});

const around='VOID InstallAll (LIST_OWNER *Owner) { DEVICE *Dev; LIST_ENTRY *Node;\n'+
    'InitializeListHead (&Owner->Devices);\n'+
    'for (Index = 0; Index < Count; Index++) { Dev = Create (Input); InsertTailList (&Owner->Devices, &Dev->Node); }\n'+
    'for (Node = GetFirstNode (&Owner->Devices); !IsNull (&Owner->Devices, Node); Node = GetNextNode (&Owner->Devices, Node)) {\n'+
    'Dev = DEVICE_FROM_NODE (Node); Dev->Interface.Parent = Handle;\n'+
    'gBS->'+reg+'\n} }';
const define='#define DEVICE_FROM_NODE(This) CR(This, DEVICE, Node, DEVICE_SIG)\n';
const constructor='DEVICE * Create (VOID *Input) {\nDEVICE *P;\nP = Allocate ();\nif (P == NULL) { return NULL; }\n'+
    'P->Interface.Work = Implementation;\nreturn P;\n}\n';

test('constructor returned owner survives insertion and verified CR of the same list before installation',()=>{
    const routes=installed(around);
    assert.deepEqual(routes.map(r=>[r.name,r.kind,r.list]),[['Create','constructor',{macro:'DEVICE_FROM_NODE',link:'Node'}]]);
    const found=bind(routes[0],constructor,[define]);
    assert.deepEqual(found.map(m=>[m.name,m.route]),[['Implementation','Create -> list -> DEVICE_FROM_NODE']]);
    assert.equal(found[0].offset,constructor.indexOf('Implementation'));
});

test('list or node ambiguity and changed callback are never treated as a constructor proof',()=>{
    const route=installed(around)[0];
    assert.deepEqual(bind(route,constructor),[]);
    assert.deepEqual(bind(route,constructor,[define.replace(', Node,',', DifferentNode,')]),[]);
    assert.deepEqual(bind(route,constructor,[define,define.replace(', Node,',', DifferentNode,')]),[]);
    assert.deepEqual(bind(route,constructor.replace('P->Interface.Work = Implementation;','if (Flag) { P->Interface.Work = Implementation; }'),[define]),[]);
    assert.deepEqual(bind(route,constructor.replace('return P;','P->Interface = Other; return P;'),[define]),[]);
    assert.deepEqual(bind(route,constructor.replace('DEVICE * Create','VOID * Create'),[define]),[]);
    for (const src of [
        around.replace('InsertTailList (&Owner->Devices','InsertTailList (&Other->Devices'),
        around.replace('GetNextNode (&Owner->Devices','GetNextNode (&Other->Devices'),
        around.replace('for (Node =','MutateList (&Owner->Devices); for (Node ='),
        around.replace('for (Node =','Owner->Devices = Other; for (Node ='),
        around.replace('Dev->Interface.Parent = Handle;','Dev->Interface.Parent = Handle; }').replace('\n} }\n','\n}\n'),
    ]) assert.ok(!installed(src).some(c=>c.list),src);
});
