const {test} = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

test('editor context commands share a BIOS Buddy group in a stable order', () => {
    const menu = require('../package.json').contributes.menus['editor/context'];
    assert.deepEqual(Object.fromEntries(menu.map(x=>[x.command,x.group])), {
        'biosBuddy.findActualImplementation':'biosBuddy@1',
        'biosBuddy.commentAssistant':'biosBuddy@2',
        'biosBuddy.findOptionValue':'biosBuddy@3'
    });
});

class Position { constructor(line, character) { Object.assign(this, {line,character}); } }
class Range {
    constructor(a,b,c,d) {
        if (typeof a === 'number') {a=new Position(a,b); b=new Position(c,d);}
        Object.assign(this,{start:a,end:b});
    }
}
class Location { constructor(uri,range) { Object.assign(this,{uri,range:range instanceof Position ? new Range(range,range) : range}); } }
function document(uri, text) {
    const lines = text.split('\n');
    return {uri, text,
        positionAt(offset) {
            const parts = text.slice(0,offset).split('\n');
            return new Position(parts.length-1,parts.at(-1).length);
        },
        offsetAt(position) {return lines.slice(0, position.line).reduce((n,l)=>n+l.length+1,0)+position.character;},
        getText(r) { return r ? text.slice(this.offsetAt(r.start),this.offsetAt(r.end)) : text; },
        getWordRangeAtPosition() { throw new Error('use selected-word path'); },
    };
}

async function run(doc, selected, docs, definitionProvider, choose=0, configure=()=>{}, enableDefinition=!!definitionProvider) {
    let callback, shown, query, options, info, tree;
    const commands=new Map();
    const offset = /^[A-Za-z_]\w*$/.test(selected) ? doc.text.search(new RegExp('\\b' + selected + '\\b')) : doc.text.indexOf(selected);
    assert.ok(offset >= 0);
    const start = doc.positionAt(offset);
    const end = doc.positionAt(offset+selected.length);
    const v = {
        Position,Range,Location,ProgressLocation:{Notification:1}, Uri:{joinPath:(u,...parts)=>path.posix.join(u,...parts)},
        EventEmitter:class {event(){} fire(){} dispose(){}},
        TreeItem:class {constructor(label){this.label=label;}},
        ThemeIcon:class {constructor(id){this.id=id;}},
        workspace:{
            textDocuments:docs, getWorkspaceFolder:()=>undefined, findFiles:async()=>docs.map(d=>d.uri),
            asRelativePath:(uri)=>uri.toString()
        },
        window:{
            activeTextEditor:{document:doc,selection:{start,end,active:start,isEmpty:false}},
            createTreeView:(id,opts)=>tree={id,provider:opts.treeDataProvider,reveal:async row=>{tree.revealed=row;},dispose(){}},
            withProgress:async(_o,fn)=>fn({}, {isCancellationRequested:false}),
            showTextDocument:async(uri,opts)=>{shown={uri,line:opts.selection.start.line};},
            showInformationMessage:async(message)=>{info=message;},
            showQuickPick:async(list)=>{options=list;return list.at(choose);},
        },
        commands:{
            registerCommand:(name,fn)=>{
                commands.set(name,fn);
                if(name==='biosBuddy.findActualImplementation') callback=fn;
                return {};
            },
            executeCommand:async(name,...args)=>{
                if(name==='vscode.executeDefinitionProvider') return definitionProvider?.(...args);
                if(name==='workbench.action.findInFiles') query=args[0];
            }
        }
    };
    configure(v);
    const baseConfiguration=v.workspace.getConfiguration;
    v.workspace.getConfiguration=(section,scope)=>({
        get:(key,otherwise)=>section==='biosBuddy.implementation' && key==='useDefinitionProvider'
            ? enableDefinition : (baseConfiguration?.(section,scope)?.get(key,otherwise) ?? otherwise)
    });
    const key = path.resolve(__dirname,'../out/implementationFinder.js');
    delete require.cache[key];
    delete require.cache[require.resolve('../out/implementationCallback')];
    delete require.cache[require.resolve('../out/implementationResults')];
    delete require.cache[require.resolve('../out/uefiModules')];
    const load = Module._load;
    try {
        Module._load=function(name,...rest){return name==='vscode'?v:load.call(this,name,...rest);};
        require(key).registerImplementationFinder({subscriptions:[]});
    } finally { Module._load=load; }
    await callback();
    return {shown,query,options,info,repeat:callback,tree,commands,
        getShown:()=>shown,getQuery:()=>query,getInfo:()=>info};
}
test('right-click command jumps to verified definition provider body', async()=>{
    const caller=document('caller.c','VOID Caller(VOID) { Actual(); }');
    const body=document('provider.c','VOID Actual (VOID)\n{\n}');
    const r = await run(caller,'Actual',[caller,body],()=>[new Location(body.uri, new Range(0,5,0,11))]);
    assert.deepEqual(r.shown,{uri:'provider.c',line:0});
});
test('right-click command follows a protocol header member through binding to function body', async()=>{
    const header=document('proto.h','typedef struct { FN Verify; } DEMO_PROTOCOL;');
    const impl=document('provider.c','VOID Handle(VOID) {}\nDEMO_PROTOCOL Instance = {.Verify = Handle};');
    const r=await run(header,'Verify',[header,impl]);
    assert.deepEqual(r.shown,{uri:'provider.c',line:0});
    assert.match(r.options[1].label,/Show binding/);
});
test('right-click command opens configured native search when no body is verified', async()=>{
    const caller=document('caller.c','VOID Caller(VOID) { Missing(); }');
    const r=await run(caller,'Missing',[caller]);
    assert.equal(r.query.query,'Missing');
    assert.equal(r.query.triggerSearch,true);
    assert.equal(r.shown,undefined);
});

test('a library global imported through the local header finds a nested table and excludes host mocks', async()=>{
    const caller=document('App/Run.c','#include "Local.h"\nVOID Run(VOID) { gDb->Read(); }');
    const headers=[
        document('App/Local.h','#include <Library/DbLib.h>'),
        document('Pkg/Include/Library/DbLib.h','extern DB_PROTOCOL *gDb;'),
        document('Other/Ignore.h','extern BAD_PROTOCOL *gDb;'),
        document('Pkg/Include/Protocol/Db.h','typedef struct { OP Read; } DB_PROTOCOL;'),
        document('Driver/Private.h','typedef struct { UINTN Sig; DB_PROTOCOL Io; } PRIVATE;')
    ];
    const mock=document('Tests/Stub.c','VOID MockRead(VOID) {}\nDB_PROTOCOL mMock={MockRead};\n'+
        'VOID Init(VOID){gBS->InstallProtocolInterface(&H,&gDbGuid,EFI_NATIVE_INTERFACE,&mMock);}');
    const host=document('Tests/Host.inf','[Defines]\nMODULE_TYPE=HOST_APPLICATION\n[Sources]\nStub.c');
    const driver=document('Driver/Real.c','VOID Real(VOID) {}\nPRIVATE m = {1,{Real}};\n'+
        'VOID Init(VOID){gBS->InstallProtocolInterface(&H,&gDbGuid,EFI_NATIVE_INTERFACE,&m.Io);}');
    const docs=[caller,...headers,mock,host];
    assert.equal((await run(caller,'Read',docs)).shown,undefined);
    const r=await run(caller,'Read',[...docs,driver]);
    assert.deepEqual(r.shown,{uri:driver.uri,line:0});
    assert.match(r.options[0].detail,/gDbGuid.*m\.Io/);
    const consumer=document('App/Find.c','VOID Find(VOID){gBS->LocateProtocol(&gDbGuid,NULL,&gDb);}');
    const byGuid=await run(consumer,'gDbGuid',[consumer,...docs,driver]);
    assert.ok(byGuid.options.some(o=>o.hit?.file===driver.uri));
    assert.ok(!byGuid.options.some(o=>o.hit?.file===mock.uri));
});

test('a protocol handle typedef resolves to the struct slot without an external definition provider', async()=>{
    const caller=document('App.c','VOID Run(FS_HANDLE File){File->Read(File);}');
    const header=document('Io.h','typedef struct _IO *FS_HANDLE;\ntypedef struct _IO FS_PROTOCOL;\n'+
        'struct _IO { UINT64 Revision; OP Read; };');
    const driver=document('Fat.c','FS_PROTOCOL mTable={REV,FatRead};\nVOID FatRead(VOID) {}');
    const r=await run(caller,'Read',[caller,header,driver]);
    assert.deepEqual(r.shown,{uri:driver.uri,line:1});
});

test('a Protocol registration follows a copied table in the same INF and rejects a different GUID',async()=>{
    const caller=document('Consumer.c','VOID Run(VOID){DB_PROTOCOL *Db; gBS->LocateProtocol(&gDbGuid,NULL,(VOID **)&Db); Db->Read();}');
    const header=document('Db.h','typedef struct { OP Read; } DB_PROTOCOL;');
    const inf=document('Driver/Main.inf','[Defines]\nMODULE_TYPE=DXE_DRIVER\n[Sources]\nStart.c\nInit.c');
    const start=document('Driver/Start.c','VOID Start(VOID){DEV *Device; Configure(Device); '+
        'gBS->InstallMultipleProtocolInterfaces(&H,&gOtherGuid,&Device->Other,&gDbGuid,&Device->Io,NULL);}');
    const init=document('Driver/Init.c','STATIC DB_PROTOCOL mIo={ReadIo};\nSTATIC DB_PROTOCOL mOther={ReadOther};\n'+
        'VOID Configure(DEV *P){CopyMem(&P->Io,&mIo,sizeof(DB_PROTOCOL)); CopyMem(&P->Other,&mOther,sizeof(DB_PROTOCOL));}\n'+
        'VOID ReadIo(VOID) {}\nVOID ReadOther(VOID) {}');
    const r=await run(caller,'Read',[caller,header,inf,start,init]);
    assert.deepEqual(r.shown,{uri:init.uri,line:3});
    assert.deepEqual(r.options.filter(o=>o.hit && !o.showBinding).map(o=>o.hit.name),['ReadIo']);
    assert.equal((await run(caller,'Read',[caller,header,start,init])).shown,undefined);
});

test('large Driver Binding result sets retain providers past the former 80-binding cutoff',async()=>{
    const caller=document('App.c','VOID Run(EFI_DRIVER_BINDING_PROTOCOL *D){D->Supported();}');
    const header=document('Binding.h','typedef struct { OP Supported; } EFI_DRIVER_BINDING_PROTOCOL;');
    const drivers=Array.from({length:96},(_,i)=>document('Driver'+i+'.c',
        'EFI_DRIVER_BINDING_PROTOCOL Table={Check'+i+'};\nVOID Check'+i+'(VOID) {}'));
    const r=await run(caller,'Supported',[caller,header,...drivers]);
    assert.equal(r.options.filter(o=>o.hit && !o.showBinding).length,drivers.length);
});
test('right-click command labels a module-local marker and links installation', async()=>{
    const src=document('marker.c','VOID Foo(VOID) {\ngBS->LocateProtocol(&gEfiCallerIdGuid,NULL,&Iface);\ngBS->InstallProtocolInterface(&H,&gEfiCallerIdGuid,EFI_NATIVE_INTERFACE,NULL);\n}');
    const r=await run(src,'gEfiCallerIdGuid',[src]);
    assert.match(r.options[0].detail,/NULL interface/);
    assert.deepEqual(r.shown,{uri:'marker.c',line:2});
});

test('receiver call resolves alternate implementation name with no C definition provider', async () => {
    const caller = document('Consumer.c',
        '#include <Protocol/DemoCrypt.h>\nSTATIC DEMO_CRYPT_PROTOCOL *mCryptProtocol = NULL;\n' +
        'VOID Generate (VOID) { mCryptProtocol->HashPassword(mCryptProtocol); }\n' +
        'VOID HashPassword (VOID) {}');
    const header = document('Include/Protocol/DemoCrypt.h',
        'typedef struct _DEMO_CRYPT_PROTOCOL DEMO_CRYPT_PROTOCOL;\n' +
        'struct _DEMO_CRYPT_PROTOCOL { REV Revision; DEMO_HASH HashPassword; };');
    const unrelated = document('Other.c', 'VOID HashPassword (VOID) {}');
    const provider = document('DemoCryptProvider.c',
        'STATIC VOID ProviderDigest (VOID) {}\nDEMO_CRYPT_PROTOCOL mProvider = { 1, ProviderDigest };');
    const r = await run(caller,'HashPassword',[caller,unrelated,provider,header]);
    assert.deepEqual(r.shown,{uri:'DemoCryptProvider.c',line:0});
    assert.equal(r.options.filter(x=>x.hit && !x.showBinding).length,1);
    assert.match(r.options[0].label,/ProviderDigest/);
});

test('unresolved indirect call searches inferred type, never jumps to a same-name wrapper', async () => {
    const caller = document('Consumer.c','STATIC DEMO_PROTOCOL *Ops;\nVOID Run (VOID) { Ops->Op(); }\nVOID Op (VOID) {}');
    const offset = caller.text.indexOf('->Op') + 2;
    // Make the call token the first standalone occurrence of Op.
    assert.ok(offset >= 2);
    const r=await run(caller,'Op',[caller]);
    assert.equal(r.shown,undefined);
    assert.equal(r.query.query,'DEMO_PROTOCOL');
});

test('Boot Service member and full expression reach the cast-bound DXE Core function', async()=>{
    const caller = document('Consumer.c','VOID Run (VOID) { gBS->HandleProtocol(Handle,&gEfiLoadedImageProtocolGuid,&Out); }');
    const header = document('MdePkg/Include/Uefi/UefiSpec.h',
        'typedef struct { HEADER Hdr; EFI_HANDLE_PROTOCOL HandleProtocol; } EFI_BOOT_SERVICES;');
    const table = document('MdeModulePkg/Core/Dxe/DxeMain/DxeMain.c',
        'EFI_BOOT_SERVICES mBootServices = {{0,1,2}, (EFI_HANDLE_PROTOCOL)CoreHandleProtocol};');
    const body = document('MdeModulePkg/Core/Dxe/Hand/Handle.c','EFI_STATUS\nEFIAPI\nCoreHandleProtocol(VOID)\n{\n}');
    for (const selected of ['HandleProtocol','gBS->HandleProtocol']) {
        const r=await run(caller,selected,[caller,header,table,body]);
        assert.deepEqual(r.shown,{uri:body.uri,line:2});
        assert.ok(r.options.some(x=>x.hit?.binding?.uri===table.uri));
    }
});

test('runtime service calls resolve DXE writes and retain exact binding sites without F12', async()=>{
    const caller=document('BdsEntry.c',
        'VOID Run(EFI_SYSTEM_TABLE *St) { gRT->SetVariable(Name,&gEfiGlobalVariableGuid,0,0,NULL); St->RuntimeServices->SetVariable(); }');
    const install=document('Driver/VariableDxe.c',
        'VOID Start(EFI_SYSTEM_TABLE *SystemTable) {\n SystemTable->RuntimeServices->SetVariable = (EFI_SET_VARIABLE) &VariableServiceSetVariable;\n SystemTable->RuntimeServices->SetVariable = NULL;\n}');
    const body=document('Driver/Impl/Variable.c','EFI_STATUS EFIAPI VariableServiceSetVariable(VOID) { return 0; }');
    const inf=document('Driver/Variable.inf','[Defines]\nMODULE_TYPE=DXE_RUNTIME_DRIVER\n[Sources]\nVariableDxe.c\nImpl/Variable.c');
    const smm=document('Bridge/VariableSmmRuntimeDxe.c',
        'EFI_STATUS EFIAPI RuntimeServiceSetVariable(VOID) { return 0; }\nVOID Start(VOID) { gRT->SetVariable = RuntimeServiceSetVariable; }');
    const decoy=document('Other.c',[
        'VOID Wrong(VOID) {}',
        'VOID Test(OTHER *gRT) { gRT->SetVariable = Wrong; }',
        'VOID Setup(VOID) { Other->gRT->SetVariable = Wrong; gRT->SetVariable == Wrong; }',
        '// gRT->SetVariable = Wrong;',
        '#if 0','gRT->SetVariable = Wrong;','#endif',
        'EFI_RUNTIME_SERVICES Template = { .SetVariable = Wrong };',
    ].join('\n'));
    const mock=document('UnitTest/Mock.c','VOID Mock(VOID) {} VOID Init(VOID) { gRT->SetVariable=Mock; }');
    for (const selected of ['SetVariable','gRT->SetVariable','St->RuntimeServices->SetVariable']) {
        const r=await run(caller,selected,[caller,install,body,inf,smm,decoy,mock]);
        const hits=r.options.filter(x=>x.label.startsWith('$(symbol-method)')).map(x=>x.hit);
        assert.deepEqual(hits.map(h=>h.name).sort(),['RuntimeServiceSetVariable','VariableServiceSetVariable']);
        assert.ok(hits.some(h=>h.file===body.uri && h.binding.uri===install.uri && h.binding.range.start.line===1));
        assert.ok(hits.some(h=>h.file===smm.uri && h.binding.uri===smm.uri));
        assert.ok(hits.every(h=>h.resolution==='interface-candidate'));
    }
});

test('gST runtime slot lookup selects the requested service, not another slot',async()=>{
    const caller=document('Consumer.c','VOID Run(VOID) { gST->RuntimeServices->GetTime(); }');
    const driver=document('Rtc.c','VOID ReadClock(VOID) {} VOID WriteClock(VOID) {}\n'+
        'VOID Init(VOID) { gRT->GetTime = ReadClock; gRT->SetTime = WriteClock; }');
    const r=await run(caller,'GetTime',[caller,driver]);
    assert.ok(r.options.some(x=>x.hit?.name==='ReadClock' && x.hit.binding?.uri===driver.uri));
    assert.ok(!r.options.some(x=>x.hit?.name==='WriteClock'));
});

test('selecting a GUID reports non-NULL registration, not a consumer or a function implementation', async()=>{
    const caller = document('Consumer.c','VOID Run (VOID) { gBS->HandleProtocol(Handle,&gEfiLoadedImageProtocolGuid,&Out); }');
    const image = document('Image.c','VOID Load (VOID) {\nCoreInstallProtocolInterfaceNotify(&Handle,&gEfiLoadedImageProtocolGuid, EFI_NATIVE_INTERFACE, &Image->Info, TRUE);\n}');
    const r=await run(caller,'&gEfiLoadedImageProtocolGuid',[caller,image]);
    assert.deepEqual(r.shown,{uri:image.uri,line:1});
    assert.match(r.options[0].label,/registration/);
    assert.match(r.options[0].detail,/interface: &Image->Info/);
});

const ppiHeader = document('Include/Ppi/Storage.h',
    'typedef struct _BOARD_STORAGE_PPI BOARD_STORAGE_PPI;\n' +
    'struct _BOARD_STORAGE_PPI { REVISION Revision; STORAGE_READ ReadByte; };');

const cryptoConsumer = document('Consumer/Dxe/Client.c', `
    VOID Run(VOID) {
        EDKII_CRYPTO_PROTOCOL *Api;
        gBS->LocateProtocol(&gEdkiiCryptoProtocolGuid, NULL, (VOID **)&Api);
        Api->TlsGetVersion(Tls);
    }`);
const cryptoInstall = document('Crypto/Entry.c', `
    extern CONST EDKII_CRYPTO_PROTOCOL mEdkiiCrypto;
    VOID Start(VOID) { gBS->InstallMultipleProtocolInterfaces(
        &ImageHandle, &gEdkiiCryptoProtocolGuid2, &Decoy,
        &gEdkiiCryptoProtocolGuid, (EDKII_CRYPTO_PROTOCOL *)&mEdkiiCrypto, NULL); }`);
const cryptoInf = document('Crypto/Dxe.inf','[Defines]\nMODULE_TYPE = DXE_DRIVER\n[Sources]\nEntry.c\nCrypto.c\nFunctions.c');
const cryptoHeader = document('Include/Protocol/Crypto.h',
    'typedef struct { FN GetVersion; FN Legacy; FN TlsGetVersion; } EDKII_CRYPTO_PROTOCOL;');
const cryptoTable = document('Crypto/Crypto.c', `
    UINTN GetRevision(VOID) { return 1; }
    UINTN Wrong(VOID) { return 0; }
    EDKII_CRYPTO_PROTOCOL Decoy = { Wrong, NULL, Wrong };
    const EDKII_CRYPTO_PROTOCOL mEdkiiCrypto = {
        GetRevision,
    #ifdef ENABLE_LEGACY
        LegacyEnabled,
    #else
        LegacyDisabled,
    #endif
        CryptoServiceTlsGetVersion,
    };`);
const cryptoBody = document('Crypto/Functions.c', 'UINTN EFIAPI CryptoServiceTlsGetVersion(VOID *Tls) { return 2; }');
const cryptoFiles = [cryptoConsumer,cryptoInstall,cryptoInf,cryptoTable,cryptoHeader,cryptoBody,
    document('Unrelated/Crypto.c',cryptoTable.text+'\n'+cryptoBody.text)];

test('explicit Protocol GUID opens the registration and still offers the table and searchable functions from its provider INF', async()=>{
    for (const [doc,selection] of [[cryptoConsumer,'gEdkiiCryptoProtocolGuid'],[cryptoInstall,'&gEdkiiCryptoProtocolGuid,']]) {
        const r = await run(doc,selection,cryptoFiles);
        assert.deepEqual(r.shown,{uri:cryptoInstall.uri,line:4});
        assert.ok(r.options[0].hit.registration);
        assert.ok(r.options.some(o=>o.hit?.table && o.hit.name==='mEdkiiCrypto'));
        const labels = r.options.map(x=>x.label);
        const index = labels.findIndex(x=>x.includes('CryptoServiceTlsGetVersion'));
        assert.ok(index>0);
        assert.match(labels[index],/TlsGetVersion → CryptoServiceTlsGetVersion/);
        assert.equal(r.options[index].hit.file,cryptoBody.uri);
        assert.ok(labels.some(s=>s.includes('GetRevision')));
        assert.ok(labels.some(s=>s.includes('(registration)')));
        assert.ok(!labels.some(s=>/Wrong|LegacyEnabled|LegacyDisabled/.test(s)));
        const chosen = await run(doc,selection,cryptoFiles,()=>[],index);
        assert.deepEqual(chosen.shown,{uri:cryptoBody.uri,line:0});
    }
});

test('Protocol member follows the exact installed GUID across balanced conditional slots', async()=>{
    const r = await run(cryptoConsumer,'TlsGetVersion',cryptoFiles);
    assert.deepEqual(r.shown,{uri:cryptoBody.uri,line:0});
    assert.deepEqual(r.options.filter(x=>x.showBinding).map(x=>x.hit.binding.uri),[cryptoTable.uri]);
    assert.match(r.options[0].detail,/gEdkiiCryptoProtocolGuid → installed protocol mEdkiiCrypto/);
});

test('member declaration ranks the installed callback before GUID registration, table and lookups in either phase',async()=>{
    for (const [header,table,files,field,fn] of [
        [macroHeader,boardTable,[macroHeader,boardTable,boardCall,packageDec],'ReadByte','BoardRead'],
        [netHeader,netTable,netFiles,'Send','Transmit'],
    ]) {
        const r = await run(header,field,files);
        assert.deepEqual(r.shown,{uri:table.uri,line:0});
        assert.equal(r.options[0].hit.name,fn);
        assert.match(r.options[0].detail,/runtime instance not verified/);
        assert.ok(r.options.slice(1).some(o=>o.hit?.registration));
        assert.ok(r.options.slice(1).some(o=>o.hit?.table));
    }
});

test('parenthesized getter calls that use the same member resolve only the installed receiver instance',async()=>{
    for (const [getter,guid,body] of [
        ['GetNativeStorage','gStoragePpiGuid','ProviderRead'],
        ['GetOtherStorage','gOtherPpiGuid','OtherRead'],
    ]) {
        const caller = document('Pei/Lib.c','BOARD_STORAGE_PPI *'+getter+'(VOID) {\n'+
            ' BOARD_STORAGE_PPI *P; PeiServicesLocatePpi(&'+guid+',0,NULL,(VOID **)&P); return P; }\n'+
            'VOID Run(VOID) { ('+getter+' ())->ReadByte(0); }');
        const r = await run(caller,'ReadByte',[caller,ppiHeader,matchingPpi,otherGuidPpi]);
        assert.deepEqual(r.shown,{uri:body==='ProviderRead' ? matchingPpi.uri : otherGuidPpi.uri,line:0});
        assert.ok(r.info.includes(guid));
        assert.ok(r.info.includes(getter+'() returns P'));
    }
});

test('without an identified runtime PPI, a module matching the phase outranks an ambiguous fallback',async()=>{
    const loose = makeProvider('AAAFallback.c','gLoosePpiGuid','LooseRead');
    const compiled = makeProvider('Provider/ZBoard.c','gBoardPpiGuid','SelectedRead');
    const inf = document('Provider/Board.inf','[Defines]\nMODULE_TYPE = PEIM\n[Sources]\nZBoard.c');
    const r = await run(forwardedPpi,'ReadByte',[loose,forwardedPpi,ppiHeader,compiled,inf]);
    assert.deepEqual(r.shown,{uri:compiled.uri,line:0});
    assert.deepEqual(r.options.filter(o=>o.hit && !o.showBinding).map(o=>o.hit.name),['SelectedRead','LooseRead']);
    assert.match(r.options[0].detail,/runtime PPI instance not verified/);
});

test('the latest direct protocol lookup wins when an output pointer is reused', async()=>{
    const user = document('Client.c',`
        VOID Run(VOID) {
            STORE_PROTOCOL *Api;
            gBS->LocateProtocol(&gBackupProtocolGuid, NULL, (VOID **)&Api);
            gBS->LocateProtocol(&gMainProtocolGuid, NULL, (VOID **)&Api);
            Api->Read();
        }`);
    const provider = document('Driver.c',`
        VOID Wrong(VOID) {}
        VOID Correct(VOID) {}
        STORE_PROTOCOL Backup = {.Read=Wrong};
        STORE_PROTOCOL Main = {.Read=Correct};
        VOID Install(VOID) { gBS->InstallMultipleProtocolInterfaces(
            &Handle,&gBackupProtocolGuid,&Backup,&gMainProtocolGuid,&Main,NULL); }`);
    const r = await run(user,'Read',[user,provider]);
    assert.deepEqual(r.options.filter(x=>x.hit && !x.showBinding).map(x=>x.hit.name),['Correct']);
});

test('a GUID with a designated table keeps registrations separate from unrelated or NULL entries', async()=>{
    const entry = document('Provider.c', `
        STATIC VOID BoardRead(VOID) {}
        STATIC VOID Wrong(VOID) {}
        TEST_PROTOCOL Main = {.Read = BoardRead, .Write = NULL};
        TEST_PROTOCOL Other = {.Read = Wrong};
        VOID Entry(VOID) {
            gBS->InstallMultipleProtocolInterfaces(&H,&gOtherGuid,&Other,&gTestGuid,&Main,NULL);
            gBS->InstallProtocolInterface(&H,&gTestGuid,EFI_NATIVE_INTERFACE,NULL);
        }`);
    const r = await run(entry,'gTestGuid',[entry]);
    assert.deepEqual(r.options.filter(x=>x.hit).map(x=>x.hit.name),['gTestGuid','gTestGuid','Main','BoardRead']);
    assert.match(r.options[3].label,/Read → BoardRead/);
    assert.match(r.options[1].detail,/NULL interface/);
});

test('an unbalanced conditional never shifts the selected protocol slot onto a different callback', async()=>{
    const table = document(cryptoTable.uri,cryptoTable.text.replace('LegacyDisabled,','LegacyDisabled, Wrong,'));
    const r = await run(cryptoConsumer,'TlsGetVersion',cryptoFiles.map(x=>x===cryptoTable ? table : x));
    assert.equal(r.shown,undefined);
    assert.equal(r.query.query,'gEdkiiCryptoProtocolGuid');
});

test('finds inline EFIAPI function pointers in a large header with repeated member names', async()=>{
    const noise = Array.from({length:2000}, (_,i)=>'typedef struct { FN Read; } OTHER'+i+';').join('\n');
    const header = document('Shared.h', noise + '\ntypedef struct { UINTN Size; EFI_STATUS (EFIAPI *Read)(UINTN); } STORE_PPI;');
    const user = document('User.c','VOID Use(STORE_PPI *Ops) { Ops->Read(1); }');
    const provider = document('Store.c','STATIC EFI_STATUS BoardRead(UINTN N) { return 0; }\nSTORE_PPI Ops = {1, BoardRead};');
    const r = await run(user,'Read',[user,header,provider]);
    assert.deepEqual(r.shown,{uri:provider.uri,line:0});
});

test('Protocol calls follow the GUID and the installed interface, even with two tables of the same type', async()=>{
    const header = document('Store.h', 'typedef struct { READ_FN Read; } STORE_PROTOCOL;');
    const provider = document('Store.c', `
        STATIC VOID Ignore(VOID) {}
        STATIC VOID BoardRead(VOID) {}
        STORE_PROTOCOL Backup = {Ignore};
        STORE_PROTOCOL Board = {BoardRead};
        VOID Install(VOID) {
            gBS->InstallMultipleProtocolInterfaces(&H, &gBackupGuid, &Backup, &gBoardGuid, (VOID *)&Board, NULL);
        }`);
    for (const call of [
        'gBS->LocateProtocol(&gBoardGuid, NULL, (VOID **)&Store)',
        'gBS->HandleProtocol(H, &gBoardGuid, (VOID **)&Store)',
        'gBS->OpenProtocol(H, &gBoardGuid, (VOID **)&Store, Agent, Controller, Attr)',
    ]) {
        const user = document('User.c', 'VOID Run(VOID) { STORE_PROTOCOL *Store; ' + call + '; Store->Read(); }');
        const r = await run(user,'Read',[user,header,provider]);
        assert.deepEqual(r.options.filter(x=>x.hit && !x.showBinding).map(x=>x.hit.name), ['BoardRead']);
        assert.match(r.options[0].detail,/gBoardGuid.*Board/);
        assert.deepEqual(r.shown,{uri:provider.uri,line:2});
    }
});
const ppiCaller = document('Consumer.c',
    '#include <Ppi/Storage.h>\nSTATIC BOARD_STORAGE_PPI *Storage;\n' +
    'VOID Init (VOID) { (*PeiServices)->LocatePpi(PeiServices,&gStoragePpiGuid,0,NULL,(VOID **)&Storage); }\n' +
    'VOID Run (VOID) { Storage->ReadByte(PeiServices); }');
const makeProvider = (name, key, fn) => document(name,
    'STATIC EFI_STATUS EFIAPI ' + fn + '(VOID) {}\n' +
    'STATIC BOARD_STORAGE_PPI mStorage = { 1, (STORAGE_READ)' + fn + ' };\n' +
    'STATIC EFI_PEI_PPI_DESCRIPTOR mList[] = {\n' +
    ' { EFI_PEI_PPI_DESCRIPTOR_PPI | EFI_PEI_PPI_DESCRIPTOR_TERMINATE_LIST, &' + key + ', (VOID *)&mStorage },\n' +
    '};\nVOID Register(VOID) { PeiServicesInstallPpi(mList); }');
const matchingPpi = makeProvider('Matching.c','gStoragePpiGuid','ProviderRead');
const otherGuidPpi = makeProvider('OtherGuid.c','gOtherPpiGuid','OtherRead');

const eepromValue = '8750AA8D-871E-43A7-8297-825ED73B3B16';
const eepromInit = '{0x8750AA8D,0x871e,0x43a7,{0x82,0x97,0x82,0x5e,0xd7,0x3b,0x3b,0x16}}';
const macroHeader = document('Include/Ppi/Board.h',
    '#define PEI_LENOVO_EEPROM_INTERFACE_PPI_GUID \\\r\n' +
    ' {0x8750aa8d,0x871e,0x43a7, \\\r\n 0x82,0x97,0x82,0x5e,0xd7,0x3b,0x3b,0x16}\r\n' +
    'typedef struct { READ_FN ReadByte; } PEI_LENOVO_EEPROM_IF_PPI;');
const packageDec = document('Board.dec','[Ppis]\ngInstalledPpiGuid = '+eepromInit+'\ngDecoyPpiGuid = '+eepromInit.replace('0x16','0x17'));
const boardTable = document('Pei/Driver.c','VOID BoardRead(VOID) {}\nPEI_LENOVO_EEPROM_IF_PPI mBoard = {BoardRead};\n'+
    'EFI_PEI_PPI_DESCRIPTOR Desc = {EFI_PEI_PPI_DESCRIPTOR_PPI,&gInstalledPpiGuid,&mBoard};\n'+
    'VOID Install(VOID) { PeiServicesInstallPpi(&Desc); }');
const boardCall = document('Pei/Use.c','VOID Run(VOID) { PEI_LENOVO_EEPROM_IF_PPI *Api; PeiServicesLocatePpi(&gLookupPpiGuid,0,NULL,&Api); Api->ReadByte(); }');
const boardFiles = [macroHeader,packageDec,boardTable,boardCall,
    document('Build/Consumer/AutoGen.c','EFI_GUID gLookupPpiGuid = PEI_LENOVO_EEPROM_INTERFACE_PPI_GUID;'),
    document('Other/Pei/Wrong.c',boardTable.text.replace('gInstalledPpiGuid','gDecoyPpiGuid').replaceAll('BoardRead','WrongRead'))];

function watchWorkspace(v, events) {
    const on = name => listener => { events[name]=listener; return {dispose(){}}; };
    Object.assign(v.workspace,{
        createFileSystemWatcher:()=>({onDidChange:on('change'),onDidCreate:on('create'),onDidDelete:on('delete')}),
        onDidChangeWorkspaceFolders:on('folders'),onDidGrantWorkspaceTrust:on('trust'),
        onDidChangeConfiguration:on('config'),onDidChangeTextDocument:on('edit'),onDidCloseTextDocument:on('close')
    });
}

test('a warm GUID index is reused until a buffer edit, file event or workspace change',async()=>{
    let scans=0;
    const docs=[...boardFiles], events={}, visits=[];
    const r=await run(boardCall,'ReadByte',docs,()=>[],0,v=>{
        watchWorkspace(v,events);
        v.workspace.findFiles=async glob=>{
            if (glob.includes('AutoGen')) scans++;
            return docs.map(d=>d.uri);
        };
        v.window.showTextDocument=async uri=>visits.push(uri);
    });
    await r.repeat();
    assert.equal(scans,1);
    assert.deepEqual(visits,[boardTable.uri,boardTable.uri]);
    // Simulate a different GUID in an unsaved buffer, then discard it.
    docs[4]=document(boardFiles[4].uri,'EFI_GUID gLookupPpiGuid = '+eepromInit.replace('0x16','0x17')+';');
    events.edit({contentChanges:[{}],document:{uri:{path:docs[4].uri}}});
    await r.repeat();
    assert.equal(visits.at(-1),boardFiles[5].uri);
    docs[4]=boardFiles[4];
    events.close({isDirty:true,uri:{path:docs[4].uri}});
    await r.repeat();
    assert.equal(visits.at(-1),boardTable.uri);
    assert.equal(scans,3);
    for (const event of ['change','create','delete','folders','trust','config']) {
        events[event]({affectsConfiguration:s=>s==='search.exclude'});
        await r.repeat();
    }
    assert.equal(scans,9);
});

test('the AutoGen enumeration limit remains visible on warm searches without repeating the scan',async()=>{
    let scans=0;
    const prompts=[];
    const r=await run(boardCall,'ReadByte',boardFiles,()=>[],0,v=>{
        watchWorkspace(v,{});
        v.workspace.findFiles=async (glob,exclude,limit)=>{
            if (!glob.includes('AutoGen')) return boardFiles.map(d=>d.uri);
            scans++;
            return Array(limit).fill(boardFiles[4].uri);
        };
        v.window.showQuickPick=async(list,options)=>{ prompts.push(options.placeHolder); return list[0]; };
    });
    await r.repeat();
    assert.equal(scans,1);
    assert.equal(prompts.length,2);
    for (const prompt of prompts) assert.match(prompt,/Scan limit reached/);
});

test('a cancelled GUID scan is never reused on the next command',async()=>{
    let scans=0, token;
    const events={};
    const r=await run(boardCall,'ReadByte',boardFiles,()=>[],0,v=>{
        watchWorkspace(v,events);
        v.window.withProgress=async(_,fn)=>fn({},token={isCancellationRequested:false});
        v.workspace.findFiles=async glob=>{
            if (glob.includes('AutoGen') && ++scans===1) token.isCancellationRequested=true;
            return boardFiles.map(d=>d.uri);
        };
    });
    assert.equal(r.shown,undefined);
    await r.repeat();
    await r.repeat();
    assert.equal(scans,2);
});

const netHeader = document('Include/Protocol/Net.h','#define NET_BINDING_GUID '+eepromInit+'\ntypedef struct { OP Send; } NET_PROTOCOL;');
const netTable = document('Dxe/Net.c','VOID Transmit(VOID) {}\nNET_PROTOCOL Net = {Transmit};\n'+
    'VOID Install(VOID) { gBS->InstallProtocolInterface(&H,&gDriverGuid,EFI_NATIVE_INTERFACE,&Net); }');
const netConsumer = document('Dxe/Use.c','VOID Run(VOID) { NET_PROTOCOL *N; gBS->LocateProtocol(&gClientGuid,NULL,&N); N->Send(); }');
const netFiles = [netHeader,netTable,netConsumer,document('Net.dec','[Protocols]\ngClientGuid = '+eepromInit),
    document('Guids.c','CONST EFI_GUID gDriverGuid = NET_BINDING_GUID;')];

test('PEI and DXE share a table via typedef without mixing installation GUIDs', async()=>{
    const alias = document('Include/Ppi/Net.h','typedef NET_PROTOCOL NET_PPI;');
    const user = document('Pei/Use.c','VOID Run(VOID){ NET_PPI *Api; PeiServicesLocatePpi(&gNetPpiGuid,0,NULL,&Api); Api->Send(); }');
    const table = document('Shared/Net.c','VOID Transmit(VOID) {}\nNET_PROTOCOL Net = {Transmit};');
    const pei = document('Shared/Pei.c','EFI_PEI_PPI_DESCRIPTOR Desc = {EFI_PEI_PPI_DESCRIPTOR_PPI,&gNetPpiGuid,(NET_PPI *)&Net};\nVOID Register(VOID){PeiServicesInstallPpi(&Desc);}');
    const dxe = document('Shared/Dxe.c','VOID Register(VOID){gBS->InstallProtocolInterface(&H,&gNetProtocolGuid,EFI_NATIVE_INTERFACE,&Net);}');
    const files = [alias,user,table,netHeader,pei,dxe,
        document('Shared/Pei.inf','[Defines]\nMODULE_TYPE=PEIM\n[Sources]\nPei.c\nNet.c'),
        document('Shared/Dxe.inf','[Defines]\nMODULE_TYPE=DXE_DRIVER\n[Sources]\nDxe.c\nNet.c')];
    const member = await run(user,'Send',files);
    assert.deepEqual(member.shown,{uri:table.uri,line:0});
    assert.match(member.info,/gNetPpiGuid/);
    const reverse = await run(alias,'NET_PPI',files);
    assert.deepEqual(reverse.options.filter(o=>o.hit?.registration).map(o=>o.hit.name),['gNetPpiGuid']);
});

test('PPI and Protocol member calls link differently named install GUIDs by numeric value only',async()=>{
    const files = [...netFiles,...boardFiles];
    const ppi = await run(boardCall,'ReadByte',files);
    assert.deepEqual(ppi.shown,{uri:boardTable.uri,line:0});
    assert.match(ppi.info,/gLookupPpiGuid.*gInstalledPpiGuid/);
    assert.ok(ppi.info.includes(eepromValue));
    const protocol = await run(netConsumer,'Send',files);
    assert.deepEqual(protocol.shown,{uri:netTable.uri,line:0});
    assert.match(protocol.options[0].detail,/gClientGuid.*gDriverGuid/);
    const dec = await run(netFiles[3],'gClientGuid',files);
    assert.ok(dec.options.some(x=>x.hit?.name==='Transmit'));
    assert.ok(!dec.options.some(x=>x.hit?.name==='BoardRead'));
});

test('reverse lookup from PPI and Protocol types, header members, callbacks and instances finds GUID definitions and consumers',async()=>{
    for (const [doc,selected,expected,call,body] of [
        [macroHeader,'PEI_LENOVO_EEPROM_IF_PPI','gInstalledPpiGuid','gLookupPpiGuid','BoardRead'],
        [macroHeader,'ReadByte','gInstalledPpiGuid','gLookupPpiGuid','BoardRead'],
        [boardTable,'mBoard','gInstalledPpiGuid','gLookupPpiGuid','BoardRead'],
        [boardTable,'BoardRead','gInstalledPpiGuid','gLookupPpiGuid','BoardRead'],
        [netHeader,'NET_PROTOCOL','gDriverGuid','gClientGuid','Transmit'],
        [netHeader,'Send','gDriverGuid','gClientGuid','Transmit'],
        [netTable,'Net','gDriverGuid','gClientGuid','Transmit'],
        [netTable,'Transmit','gDriverGuid','gClientGuid','Transmit'],
    ]) {
        const r = await run(doc,selected,[...boardFiles,...netFiles]);
        const hits = r.options?.map(o=>o.hit).filter(Boolean) ?? [];
        assert.ok(hits.some(x=>x.name===expected && x.registration),selected);
        assert.ok(hits.some(x=>x.name===call && x.reference==='lookup'),selected);
        assert.ok(hits.some(x=>x.name===body && x.reason.includes(eepromValue)),selected);
        assert.ok(hits.some(x=>x.reference==='GUID definition' && x.reason.includes(eepromValue)),selected);
        if (doc === boardTable) assert.ok(!hits.some(x=>x.name==='WrongRead'));
    }
});

test('PPI GUID macro, UUID, C initializer and DEC symbol all reach the installed PPI, table and method',async()=>{
    for (const [doc,selected] of [[macroHeader,'PEI_LENOVO_EEPROM_INTERFACE_PPI_GUID'],[packageDec,eepromInit],
        [packageDec,'gInstalledPpiGuid'],[document('Notes.c',eepromValue),eepromValue]]) {
        const r = await run(doc,selected,[...boardFiles,doc]);
        const labels = r.options.map(o=>o.label).join('\n');
        assert.match(labels,/ReadByte → BoardRead/);
        assert.match(labels,/mBoard/);
        assert.match(labels,/gInstalledPpiGuid/);
        assert.match(labels,/gLookupPpiGuid/);
        assert.doesNotMatch(labels,/WrongRead|gDecoyPpiGuid/);
        assert.ok(r.options.some(o=>o.detail?.includes(eepromValue)));
    }
});

test('a caret on a numeric field uses its enclosing GUID definition, never just the first DWORD',async()=>{
    const r = await run(macroHeader,'0x8750aa8d',boardFiles,()=>[],0,v=>{
        v.window.activeTextEditor.selection.isEmpty=true;
        const original = v.window.activeTextEditor.document;
        v.window.activeTextEditor.document={...original,getWordRangeAtPosition:()=>v.window.activeTextEditor.selection};
    });
    assert.ok(r.options?.some(o=>o.hit?.name==='BoardRead'));
    assert.ok(!r.options.some(o=>o.hit?.name==='WrongRead'));
});

const eepromCall = document('Platform/Pei/Policy.c',
    'VOID Check(PEI_LENOVO_EEPROM_IF_PPI *Eeprom) { Eeprom->EepromReadByte(0); }');
const eepromTable = document('Eeprom/SMSC/MEC1633L/Pei/Driver.c',
    'PEI_LENOVO_EEPROM_IF_PPI mIf = { .EepromReadByte = EepromReadByte };');
const eepromBody = file => document(file,'EFI_STATUS EFIAPI EepromReadByte(UINTN Addr) { return 0; }');

test('INF discovery handles different Windows drive letter casing in workspace and editor paths', async()=>{
    const uri = p=>({scheme:'file',path:p,authority:'',toString:()=>p,with:({path})=>uri(path)});
    const root = uri('/C:/Bios');
    const table = document(uri('/c:/Bios/Chip/Driver.c'),eepromTable.text);
    const body = eepromBody(uri('/c:/Bios/Chip/Impl/Eeprom.c'));
    const caller = document(uri('/c:/Bios/Platform/Policy.c'),eepromCall.text);
    const r = await run(caller,'EepromReadByte',[caller,table,body],()=>[],0,v=>{
        v.Uri = {joinPath:(u,...parts)=>uri(path.posix.join(u.path,...parts))};
        v.workspace.getWorkspaceFolder=()=>({uri:root});
        v.workspace.fs={
            readDirectory:async d=>d.path.endsWith('/Chip') ? [['Pei.inf',1]] : [],
            stat:async()=>({size:82}),
            readFile:async()=>Buffer.from('[Defines]\nMODULE_TYPE=PEIM\n[Sources]\nDriver.c\nImpl/Eeprom.c')
        };
    });
    assert.equal(r.shown?.uri.path,body.uri.path);
});

test('a direct call prefers its own INF before an unrelated same-name definition', async()=>{
    const user = document('Chip/Entry.c','VOID Run(VOID) { EepromReadByte(0); }');
    const inf = document('Chip/Chip.inf','[Defines]\nMODULE_TYPE=PEIM\n[Sources]\nEntry.c\nImpl/Byte.c');
    const right = eepromBody('Chip/Impl/Byte.c');
    const wrong = eepromBody('Dummy/Dxe/Byte.c');
    for (const defs of [()=>[],()=>[new Location(wrong.uri,new Position(0,18))]]) {
        const r = await run(user,'EepromReadByte',[user,inf,wrong,eepromBody('Other/Pei/Byte.c'),right],defs);
        assert.deepEqual(r.shown,{uri:right.uri,line:0});
        assert.equal(r.options?.filter(x=>x.hit).length ?? 1,1);
    }
});

test('split install, table and body must share the provider INF', async()=>{
    const caller = document('Policy.c', 'VOID Run(VOID){ PEI_LENOVO_EEPROM_IF_PPI *Dev; PeiServicesLocatePpi(&gMecGuid,0,NULL,&Dev); Dev->EepromReadByte(0); }');
    const inf = document('Mec/Mec.inf', '[Defines]\n MODULE_TYPE = PEIM\n[Sources]\nEntry.c\nDriver.c\nImpl/Eeprom.c\nInternal.c');
    const entry = document('Mec/Entry.c',
        'EFI_PEI_PPI_DESCRIPTOR Desc = { EFI_PEI_PPI_DESCRIPTOR_PPI, &gMecGuid, &mIf };\nVOID Install(VOID) { PeiServicesInstallPpi(&Desc); }');
    const table = document('Mec/Driver.c',eepromTable.text);
    const correct = eepromBody('Mec/Impl/Eeprom.c');
    const wrong = document('Mec/Internal.c','STATIC '+table.text+'\nSTATIC '+correct.text);
    const r = await run(caller,'EepromReadByte',[caller,inf,entry,wrong,table,correct,eepromTable]);
    assert.deepEqual(r.shown,{uri:correct.uri,line:0});
    assert.deepEqual(r.options.filter(x=>x.showBinding).map(x=>x.hit.binding.uri),[table.uri]);
    assert.match(r.options[0].detail,/gMecGuid/);
});

test('a PPI passed from another caller in the consumer INF narrows the installed provider by GUID', async()=>{
    const consumer = document('Platform/Consumer.inf','[Defines]\nMODULE_TYPE=PEIM\n[Sources]\nPei/Policy.c\nInit.c');
    const entry = document('Platform/Init.c',
        'VOID Init(VOID) { PEI_LENOVO_EEPROM_IF_PPI *Actual; PeiServicesLocatePpi(&gMecGuid,0,NULL,(VOID **)&Actual); Check(Actual); }');
    const otherCaller = document('Platform/Other.c',entry.text.replace('gMecGuid','gAtmelGuid'));
    const make = (chip,guid) => document('Eeprom/'+chip+'/Pei/Entry.c', eepromTable.text+'\n'+eepromBody('x').text+
        '\nEFI_PEI_PPI_DESCRIPTOR Desc = { EFI_PEI_PPI_DESCRIPTOR_PPI, &'+guid+', &mIf };\nVOID Install(VOID) { PeiServicesInstallPpi(&Desc); }');
    const mec = make('MEC','gMecGuid'), atmel = make('Atmel','gAtmelGuid');
    const r = await run(eepromCall,'EepromReadByte',[consumer,entry,otherCaller,eepromCall,atmel,mec]);
    assert.deepEqual(r.shown,{uri:mec.uri,line:1});
    assert.match(r.info,/Check arg 1.*gMecGuid/);
});

test('UEFI INF ownership joins sibling source directories and excludes unrelated modules and disjoint architectures', async()=>{
    const table = document('Pkg/Chip/Entry/Driver.c',eepromTable.text);
    const correct = eepromBody('Pkg/Chip/Impl/Eeprom.c');
    const sameDir = eepromBody('Pkg/Chip/Entry/Eeprom.c');
    const wrongArch = eepromBody('Pkg/Chip/Impl/Ia32.c');
    const wrongStage = document('Pkg/Chip/Entry/Other.c',table.text+'\n'+correct.text);
    const inf = document('Pkg/Chip/Storage.inf',
        '[Defines]\n MODULE_TYPE = PEIM\n[Sources.X64]\n Entry\\Driver.c\n Impl/Eeprom.c | MSFT # body\n[Sources.IA32]\n Impl/Ia32.c');
    const other = document('Pkg/Chip/Other.inf',
        '[Defines]\n MODULE_TYPE = DXE_SMM_DRIVER\n[Sources]\nEntry/Other.c\nEntry/Eeprom.c');
    const r = await run(eepromCall,'EepromReadByte',[eepromCall,inf,other,table,sameDir,wrongArch,wrongStage,correct]);
    assert.deepEqual(r.shown,{uri:correct.uri,line:0});
    assert.deepEqual(r.options.filter(x=>x.hit && !x.showBinding).map(x=>x.hit.file),[correct.uri]);
    assert.match(r.options[0].detail,/Storage.inf/);
});

test('EEPROM binding rejects other chip directories and DXE/SMM even from a definition provider', async()=>{
    const correct = eepromBody('Eeprom/SMSC/MEC1633L/Pei/Eeprom.c');
    const wrong = ['Atmel/AT24RF08/Dxe','Atmel/AT24RF08/Pei','Dummy/Dummy/Pei','SMSC/MEC1633L/Smm']
        .map(dir=>eepromBody('Eeprom/'+dir+'/Eeprom.c'));
    const badTable = document('Eeprom/Other/Dxe/Driver.c',eepromTable.text+'\n'+wrong[0].text);
    const def = uri => uri===eepromTable.uri ? [new Location(wrong[0].uri,new Position(0,18))] : [];
    for (const provider of [def,()=>[]]) {
        const r = await run(eepromCall,'EepromReadByte',[eepromCall,eepromTable,badTable,...wrong,correct],provider);
        assert.deepEqual(r.shown,{uri:correct.uri,line:0});
        assert.deepEqual(r.options.filter(x=>x.showBinding).map(x=>x.hit.binding.uri),[eepromTable.uri]);
        assert.match(r.options[0].detail,/PEI/);
    }
});

test('receiver type and GUID are scoped to the call, ignoring other functions and later lookups', async()=>{
    for (const other of ['BOARD_STORAGE_PPI','UNRELATED_PPI']) {
        const consumer = document('Local.c', `
            VOID Setup(VOID) {
                ${other} *Storage;
                PeiServicesLocatePpi(&gOtherPpiGuid,0,NULL,&Storage);
            }
            VOID Use(VOID) {
                BOARD_STORAGE_PPI *Storage;
                PeiServicesLocatePpi(&gStoragePpiGuid,0,NULL,&Storage);
                Storage->ReadByte();
                PeiServicesLocatePpi(&gOtherPpiGuid,0,NULL,&Storage);
            }`);
        const r = await run(consumer,'ReadByte',[consumer,ppiHeader,matchingPpi,otherGuidPpi]);
        assert.equal(r.options,undefined);
        assert.deepEqual(r.shown,{uri:'Matching.c',line:0});
    }
});
const uninstalledPpi = document('Uninstalled.c', matchingPpi.text.replace('PeiServicesInstallPpi','PeiServicesNotifyPpi'));

test('multiline calls with comments do not jump to a same-named local function', async()=>{
    const user = document('Caller.c', `
        VOID Run(BOARD_STORAGE_PPI *Storage) {
            Storage /* interface */ ->
              ReadByte(0);
        }
        VOID ReadByte(VOID) {}`);
    const r = await run(user,'ReadByte',[user,ppiHeader,matchingPpi]);
    assert.deepEqual(r.shown,{uri:'Matching.c',line:0});
});

test('PEI member command follows LocatePpi, installed descriptor array, and differently named function', async()=>{
    const decoy = document('ReadByte.c','VOID ReadByte(VOID) {}');
    const r = await run(ppiCaller,'ReadByte',[ppiCaller,ppiHeader,decoy,matchingPpi,otherGuidPpi,uninstalledPpi]);
    assert.deepEqual(r.shown,{uri:'Matching.c',line:0});
    assert.equal(r.options,undefined);
    assert.match(r.info,/gStoragePpiGuid → installed PPI mStorage/);
});

test('PEI consumer falls back to GUID search rather than jumping to an uninstalled or wrong GUID instance', async()=>{
    const r = await run(ppiCaller,'ReadByte',[ppiCaller,ppiHeader,otherGuidPpi,uninstalledPpi]);
    assert.equal(r.shown,undefined);
    assert.equal(r.query.query,'gStoragePpiGuid');
});

test('a PPI lookup still supplies the search GUID if the receiver declaration is outside the workspace', async()=>{
    const user = document('User.c','VOID Run(VOID) { PeiServicesLocatePpi(&gStoragePpiGuid,0,NULL,&Ext); Ext->ReadByte(); }');
    const r = await run(user,'ReadByte',[user,otherGuidPpi]);
    assert.equal(r.query.query,'gStoragePpiGuid');
});

test('compact pointer declarations retain the GUID restriction when the expected Protocol is missing', async()=>{
    const caller = document('Use.c', 'VOID Run(VOID) { STORE_PROTOCOL* Ops; gBS->LocateProtocol(&gMyGuid,NULL,&Ops); Ops->Read(); }');
    const decoy = document('Wrong.c', 'VOID Wrong(VOID) {} STORE_PROTOCOL Dev = {.Read = Wrong};');
    const r = await run(caller,'Read',[caller,decoy]);
    assert.equal(r.shown,undefined);
    assert.equal(r.query.query,'gMyGuid');
    const provider = document('Provider.c','VOID Correct(VOID) {} STORE_PROTOCOL Dev = {.Read = Correct};\n' +
        'VOID Register(VOID) { gBS->InstallProtocolInterface(&H, &gMyGuid, EFI_NATIVE_INTERFACE, &Dev); }');
    const found = await run(caller,'Read',[caller,decoy,provider]);
    assert.deepEqual(found.shown,{uri:provider.uri,line:0});
});

test('PEI GUID command shows descriptor registration independently of function body', async()=>{
    const caller = document('Peim.c','VOID Run(VOID) { PeiServicesLocatePpi(&gStoragePpiGuid,0,NULL,&Storage); }');
    const r = await run(caller,'&gStoragePpiGuid',[caller,matchingPpi,uninstalledPpi]);
    assert.match(r.options[0].detail,/PEI PPI registration; interface: mStorage/);
    assert.deepEqual(r.shown,{uri:'Matching.c',line:3});
});

test('PEI member command keeps multiple installed providers as separate candidates', async()=>{
    const second = makeProvider('Second.c','gStoragePpiGuid','BoardOtherRead');
    const r = await run(ppiCaller,'ReadByte',[ppiCaller,ppiHeader,matchingPpi,second]);
    assert.deepEqual(r.options.filter(x=>x.hit && !x.showBinding).map(x=>x.hit.name).sort(),['BoardOtherRead','ProviderRead']);
});

test('PEI member command reports a NULL PPI registration without a function body', async()=>{
    const marker = document('Marker.c',matchingPpi.text.replace('(VOID *)&mStorage','NULL'));
    const r = await run(ppiCaller,'ReadByte',[ppiCaller,ppiHeader,marker]);
    assert.match(r.options[0].detail,/NULL interface, no function body/);
    assert.match(r.options[0].label,/registration/);
});

test('PEI member command follows the second formal parameter to the caller actual argument and installed PPI', async()=>{
    const caller = document('PreMemPolicy.c',
        '#include <Ppi/Storage.h>\n' +
        'BOOLEAN\nEFIAPI\nCheckPolicy(IN CONST EFI_PEI_SERVICES **PeiServices, IN BOARD_STORAGE_PPI *Passed)\n' +
        '{ return Passed->ReadByte(PeiServices, 0, 7, &Value); }\n' +
        'VOID Configure(VOID) {\n' +
        ' BOARD_STORAGE_PPI *BoardStorage;\n' +
        ' (*PeiServices)->LocatePpi(PeiServices, &gStoragePpiGuid, 0, NULL, (VOID **)&BoardStorage);\n' +
        ' if (CheckPolicy(PeiServices, BoardStorage)) { Apply(); }\n' +
        '}\n' +
        'VOID Unrelated(VOID) { BOARD_STORAGE_PPI *Passed; PeiServicesLocatePpi(&gOtherPpiGuid,0,NULL,(VOID **)&Passed); }');
    const r = await run(caller,'ReadByte',[caller,ppiHeader,matchingPpi,otherGuidPpi]);
    assert.deepEqual(r.shown,{uri:'Matching.c',line:0});
    assert.equal(r.options,undefined);
    assert.match(r.info,/CheckPolicy arg 2 ← BoardStorage.*gStoragePpiGuid/);
});

const forwardedPpi = document('Consumer.c',
    'BOOLEAN CheckPolicy(IN VOID *Svc, IN BOARD_STORAGE_PPI *Passed) { return Passed->ReadByte(Svc); }');

test('unknown PPI parameter origin shows even a single source binding as a candidate', async()=>{
    const decoy = document('SameName.c',
        'VOID ReadByte(VOID) {}\nVOID WrongImpl(VOID) {}\nDIFFERENT_PPI Other = {.ReadByte = WrongImpl};');
    const r = await run(forwardedPpi,'ReadByte',[forwardedPpi,ppiHeader,matchingPpi,decoy]);
    assert.deepEqual(r.shown,{uri:'Matching.c',line:0});
    assert.match(r.options[0].detail,/runtime PPI instance not verified/);
    assert.equal(r.query,undefined);
    assert.equal(r.options[0].hit.name,'ProviderRead');
});

test('unknown runtime PPI instance shows multiple bound bodies instead of caller search', async()=>{
    const r = await run(forwardedPpi,'ReadByte',[forwardedPpi,ppiHeader,matchingPpi,otherGuidPpi]);
    const bodies = r.options.filter(x=>x.hit && !x.showBinding);
    assert.deepEqual(bodies.map(x=>x.hit.name).sort(),['OtherRead','ProviderRead']);
    assert.ok(bodies.every(x=>x.detail.includes('runtime PPI instance not verified')));
});

test('unresolved implementation searches interface type, not callers of the surrounding function', async()=>{
    const sameName = document('Other.c','VOID ReadByte(VOID) {}');
    const r = await run(forwardedPpi,'ReadByte',[forwardedPpi,ppiHeader,sameName]);
    assert.equal(r.shown,undefined);
    assert.equal(r.query.query,'BOARD_STORAGE_PPI');
});

test('PPI with no available header still resolves explicitly named member assignment, never guesses ordinal', async()=>{
    const provider = document('Named.c','VOID NamedProvider(VOID) {}\nBOARD_STORAGE_PPI mNamed = {.ReadByte = NamedProvider};');
    const r = await run(forwardedPpi,'ReadByte',[forwardedPpi,matchingPpi,provider]);
    assert.deepEqual(r.shown,{uri:provider.uri,line:0});
    assert.equal(r.options[0].hit.name,'NamedProvider');
    assert.match(r.options[0].detail,/runtime PPI instance not verified/);
});

test('bound symbol with no body falls back to searching that symbol rather than the surrounding function', async()=>{
    const provider = document('Table.c','BOARD_STORAGE_PPI mProvider = {.ReadByte = ExternRead};');
    const r = await run(forwardedPpi,'ReadByte',[forwardedPpi,ppiHeader,provider]);
    assert.equal(r.shown,undefined);
    assert.equal(r.query.query,'ExternRead');
});

test('two-hop same-file PPI forwarding resolves caller local narrowed to before the call', async()=>{
    const caller = document('Consumer.c',
        'BOOLEAN CheckPolicy(IN VOID *Svc, IN BOARD_STORAGE_PPI *Passed) { return Passed->ReadByte(Svc); }\n' +
        'BOOLEAN Wrapper(IN BOARD_STORAGE_PPI *FromOuter) { return CheckPolicy(Svc, FromOuter); }\n' +
        'BOOLEAN Setup(VOID) {\n BOARD_STORAGE_PPI *Actual;\n' +
        ' PeiServicesLocatePpi(&gStoragePpiGuid,0,NULL,(VOID **)&Actual);\n' +
        ' BOOLEAN Result = Wrapper(Actual);\n' +
        ' PeiServicesLocatePpi(&gOtherPpiGuid,0,NULL,(VOID **)&Actual);\n' +
        ' return Result;\n}');
    const r = await run(caller,'ReadByte',[caller,ppiHeader,matchingPpi,otherGuidPpi]);
    assert.deepEqual(r.shown,{uri:'Matching.c',line:0});
    assert.equal(r.options,undefined);
    assert.match(r.info,/CheckPolicy arg 2 ← FromOuter.*Wrapper arg 1 ← Actual/);
});

test('F12 can stop at a three-member EEPROM PPI header; BIOS Buddy opens the first slot’s differently named body', async()=>{
    const header = document('Include/Ppi/ExampleEeprom.h',
        'typedef struct _PEI_EXAMPLE_EEPROM_IF_PPI {\n' +
        '  EFI_EXAMPLE_EEPROM_READ_BYTE EepromReadByte;\n' +
        '  EFI_EXAMPLE_EEPROM_WRITE_BYTE EepromWriteByte;\n' +
        '  EFI_EXAMPLE_EEPROM_PROTECT_ACCESS EepromProtectAccess;\n' +
        '} PEI_EXAMPLE_EEPROM_IF_PPI;');
    const caller = document('PeiPolicy.c',
        'BOOLEAN CheckPolicy(IN VOID *Svc, IN PEI_EXAMPLE_EEPROM_IF_PPI *Passed) { return Passed->EepromReadByte(Svc); }');
    const body = document('EepromProvider.c',
        'STATIC EFI_STATUS EFIAPI BoardReadByte(VOID) {}\n' +
        'STATIC EFI_STATUS EFIAPI BoardWriteByte(VOID) {}\n' +
        'STATIC EFI_STATUS EFIAPI BoardProtect(VOID) {}\n' +
        'STATIC PEI_EXAMPLE_EEPROM_IF_PPI mEeprom = {BoardReadByte, BoardWriteByte, BoardProtect};');
    const def = new Location(header.uri,header.positionAt(header.text.indexOf('EepromReadByte')));
    for (const doc of [caller,header]) {
        const r=await run(doc,'EepromReadByte',[caller,header,body],()=>[def]);
        assert.deepEqual(r.shown,{uri:body.uri,line:0});
        assert.match(r.options[0].detail,/EepromReadByte → BoardReadByte/);
    }
});

test('PPI source after 1,700 unrelated files is no longer discarded by the file-count cutoff', async()=>{
    const noise = Array.from({length:1700}, (_,i)=>document('File'+i+'.c','VOID Unrelated(VOID) {}'));
    const provider = document('Last.c', matchingPpi.text);
    const r = await run(forwardedPpi,'ReadByte',[forwardedPpi,ppiHeader,...noise,provider]);
    assert.deepEqual(r.shown,{uri:'Last.c',line:0});
    assert.equal(r.query,undefined);
});

test('portable search excludes longer identifiers before consuming the match budget', async()=>{
    const noise = Array.from({length:1650}, (_,i)=>document('Noise'+i+'.c','BOARD_STORAGE_PPI_REVISION Rev;'));
    const r = await run(forwardedPpi,'ReadByte',[forwardedPpi,ppiHeader,...noise,matchingPpi]);
    assert.deepEqual(r.shown,{uri:matchingPpi.uri,line:0});
    assert.equal(r.options[0].hit.name,'ProviderRead');
});

test('a common GUID in consumer files does not exhaust the installation search', async()=>{
    const consumers = Array.from({length:1610}, (_,i)=>document('Consumer'+i+'.c',
        'VOID Client(VOID) { PeiServicesLocatePpi(&gStoragePpiGuid,0,NULL,&Out); }'));
    const r = await run(ppiCaller,'ReadByte',[ppiCaller,ppiHeader,...consumers,matchingPpi]);
    assert.deepEqual(r.shown,{uri:matchingPpi.uri,line:0});
    assert.equal(r.options,undefined);
});

test('command uses bundled full-text candidates in a real local fixture before asking to list the workspace', async (t)=>{
    const fs = require('node:fs/promises'), os = require('node:os');
    const cp = require('node:child_process');
    const win = process.platform === 'win32', exe = win ? 'rg.exe' : 'rg';
    let rg;
    try { rg = cp.execFileSync(win ? 'where.exe' : 'which',[exe],{encoding:'utf8'}).trim().split(/\r?\n/)[0]; }
    catch { return t.skip('standalone ripgrep not available'); }
    const temp = await fs.mkdtemp(path.join(os.tmpdir(),'bios-buddy-workspace-'));
    t.after(()=>fs.rm(temp,{recursive:true,force:true}));
    const app = path.join(temp,'app');
    const bin = path.join(app,'node_modules.asar.unpacked','@vscode','ripgrep-universal','bin',process.platform+'-'+process.arch);
    await fs.mkdir(bin,{recursive:true});
    await fs.copyFile(rg,path.join(bin,exe));
    if (!win) await fs.chmod(path.join(bin,exe),0o755);
    const workspace = path.join(temp,'workspace');
    await fs.mkdir(path.join(workspace,'Firmware'),{recursive:true});
    await fs.mkdir(path.join(workspace,'IgnoreMe'));
    const providerPath = path.join(workspace,'Firmware','Provider.c');
    await fs.writeFile(providerPath,matchingPpi.text);
    await fs.writeFile(path.join(workspace,'IgnoreMe','Decoy.c'),otherGuidPpi.text);
    const uri = (file) => ({scheme:'file',path:file,fsPath:file,toString:()=>file});
    const active = document(uri(path.join(workspace,'Caller.c')),forwardedPpi.text);
    const header = document(uri(path.join(workspace,'Storage.h')),ppiHeader.text);
    await fs.writeFile(active.uri.fsPath,active.text);
    await fs.writeFile(header.uri.fsPath,header.text);
    await fs.writeFile(path.join(workspace,'Constants.h'),'#define SIZE 42\n#define FLAG BASE_FLAG\n');
    await fs.writeFile(path.join(workspace,'Id.h'),'#define ALIAS (BOARD_GUID)\n');
    await fs.writeFile(path.join(workspace,'Id.c'),'EFI_GUID\ngId = '+eepromInit+';');
    await fs.writeFile(path.join(workspace,'Commented.inc'),'EFI_GUID /* declaration split */ gSplit = '+eepromInit+';');
    await fs.writeFile(path.join(workspace,'Directive.h'),'# /* split directive */ define TEST_GUID '+eepromInit+'\n');
    await fs.writeFile(path.join(workspace,'Board.h'),macroHeader.text);
    await fs.writeFile(path.join(workspace,'Board.dec'),packageDec.text);
    const {searchSourceFiles}=require('../out/implementationTextSearch');
    const metadata=await searchSourceFiles(rg,workspace,[],[],new AbortController().signal,true);
    assert.deepEqual(metadata.map(p=>path.basename(p)).sort(),['Board.dec','Board.h','Commented.inc','Directive.h','Id.c','Id.h']);
    const root = {uri:uri(workspace)};
    const opened = [];
    const r = await run(active,'ReadByte',[active,header],()=>[],0,v=>{
        v.env={appRoot:app};
        v.Uri={file:uri};
        Object.assign(v.workspace,{
            isTrusted:true,workspaceFolders:[root],getWorkspaceFolder:()=>root,
            getConfiguration:()=>({get:()=>({'**/IgnoreMe/**':true})}),
            findFiles:()=>{throw new Error('the bundled search should discover candidate files');},
            fs:{stat:u=>fs.stat(u.fsPath)},
            openTextDocument:async u=>{opened.push(u.fsPath);return document(u,await fs.readFile(u.fsPath,'utf8'));},
        });
    });
    assert.deepEqual(opened,[providerPath]);
    assert.equal(r.shown.uri.fsPath,providerPath);
    assert.equal(r.shown.line,0);

    // Count actual workspace searches, so this check does not depend on CPU or disk speed.
    const backend = require('../out/implementationTextSearch');
    const scans=[], visits=[], events={};
    t.after(()=>{backend.searchSourceFiles=searchSourceFiles;});
    backend.searchSourceFiles=(...args)=>{
        scans.push(args[2]);
        return searchSourceFiles(...args);
    };
    const caller=document(active.uri,ppiCaller.text);
    await fs.writeFile(active.uri.fsPath,caller.text);
    const query=await run(caller,'ReadByte',[caller],()=>[],0,v=>{
        watchWorkspace(v,events);
        v.env={appRoot:app};
        v.Uri={file:uri};
        Object.assign(v.workspace,{
            isTrusted:true,workspaceFolders:[root],getWorkspaceFolder:()=>root,
            getConfiguration:()=>({get:()=>({'**/IgnoreMe/**':true})}),
            findFiles:async()=>[],fs:{stat:u=>fs.stat(u.fsPath)},
            openTextDocument:async u=>document(u,await fs.readFile(u.fsPath,'utf8')),
        });
        v.window.showTextDocument=async u=>visits.push(u.fsPath);
    });
    await query.repeat();
    assert.deepEqual(scans,[['BOARD_STORAGE_PPI','gStoragePpiGuid']]);
    assert.deepEqual(visits,[providerPath,providerPath]);
    const replacement=path.join(workspace,'Firmware','Replacement.c');
    await fs.rename(providerPath,replacement);
    events.delete(uri(providerPath));
    events.create(uri(replacement));
    await query.repeat();
    assert.equal(scans.length,2);
    assert.equal(visits.at(-1),replacement);
});

// Focus on the selection the user actually makes: the member token at a call,
// not a declaration or an implementation function with the same spelling.
const serviceInf=(path,type,names)=>document(path,'[Defines]\nMODULE_TYPE = '+type+'\n[Sources]\n'+names.join('\n'));
test('both PEI service dereferences follow the declared parameter, actual slot and PEI_CORE module',async()=>{
    const header=document('Include/PiPeiCis.h','typedef struct _PS EFI_PEI_SERVICES;\nstruct _PS { H Hdr; READ LocatePpi; };');
    const table=document('ZCore/Main.c','EFI_PEI_SERVICES gPs = {{0, 1}, (READ)CoreFind};');
    const body=document('ZCore/Ppi.c','EFI_STATUS EFIAPI CoreFind (VOID) {\n return 0;\n}');
    const decoy=document('AAA/Mock.c','STATIC VOID Mock(VOID) {}\nEFI_PEI_SERVICES Fake = {{0, 1}, Mock};');
    const files=[header,decoy,serviceInf('AAA/Mock.inf','PEIM',['Mock.c']),table,body,
        serviceInf('ZCore/Core.inf','PEI_CORE',['Main.c','Ppi.c'])];
    for(const expr of ['(*Services)->','(**Services).']) {
        const caller=document('Lib.c','VOID Run(IN CONST EFI_PEI_SERVICES **Services) {\n '+expr+'LocatePpi(Services,&gK,0,NULL,&P);\n}');
        const r=await run(caller,'LocatePpi',[caller,...files],()=>[]);
        assert.deepEqual(r.shown,{uri:body.uri,line:0});
        assert.deepEqual(r.options.filter(x=>x.hit&&!x.showBinding).map(x=>x.hit.name),['CoreFind']);
        assert.match(r.options[0].detail,/PEI_CORE table/);
    }
    const wrong=document('Client.c','VOID Other(EFI_PEI_SERVICES **Services) {}\nVOID Run(OTHER **Services) { (*Services)->LocatePpi(); }');
    const r=await run(wrong,'LocatePpi',[wrong,...files]);
    assert.equal(r.shown,undefined);
});

test('SMM global with library evidence selects SMM_CORE and rejects same-phase mock tables',async()=>{
    const caller=document('Client.c','#include <Library/SmmServicesTableLib.h>\nVOID Client(VOID){ gSmst->SmmLocateProtocol(&Guid,0,&P); }');
    const header=document('Include/PiSmmCis.h','typedef struct { H Hdr; LOCATE SmmLocateProtocol; } EFI_SMM_SYSTEM_TABLE2;');
    const table=document('Core/Main.c','EFI_SMM_SYSTEM_TABLE2 gCore = {{0},CoreLookup};');
    const body=document('Core/Locate.c','EFI_STATUS EFIAPI CoreLookup(VOID){return 0;}');
    const wrong=document('AAA/Mock.c','VOID Other(VOID) {}\nEFI_SMM_SYSTEM_TABLE2 Fake = {{0}, Other};');
    const inf=serviceInf('Core/Smm.inf','SMM_CORE',['Main.c','Locate.c']);
    const r=await run(caller,'SmmLocateProtocol',[caller,header,wrong,serviceInf('AAA/Test.inf','DXE_SMM_DRIVER',['Mock.c']),table,body,inf]);
    assert.deepEqual(r.shown,{uri:body.uri,line:0});
    assert.deepEqual(r.options.filter(x=>x.hit&&!x.showBinding).map(x=>x.hit.name),['CoreLookup']);
    assert.match(r.options[0].detail,/SMM_CORE table/);
});

test('traditional gMmst is never routed to a native standalone table; unknown gets an explicit candidate, standalone gets a binding',async()=>{
    const source='#include <Library/MmServicesTableLib.h>\nVOID Run(VOID){gMmst->MmLocateProtocol(&G,0,&P);}';
    const header=document('Include/PiMmCis.h','typedef struct { FN MmLocateProtocol; } EFI_MM_SYSTEM_TABLE;');
    const core=document('Core/Mm.c','VOID Native(VOID) {}\nEFI_MM_SYSTEM_TABLE gMmCore = {Native};');
    const inf=serviceInf('Core/Core.inf','MM_CORE_STANDALONE',['Mm.c']);
    for(const role of ['DXE_SMM_DRIVER','MM_STANDALONE','UNKNOWN']) {
        const caller=document('Call/Run.c',source);
        const docs=[caller,header,core,inf];
        if(role!=='UNKNOWN') docs.push(serviceInf('Call/User.inf',role,['Run.c']));
        const r=await run(caller,'MmLocateProtocol',docs);
        if(role==='DXE_SMM_DRIVER') {
            assert.equal(r.shown,undefined);assert.equal(r.query.query,'MmLocateProtocol');assert.match(r.info,/MM Base provider/);
        } else {
            assert.deepEqual(r.shown,{uri:core.uri,line:0});
            assert.match(r.options[0].detail,/MM_CORE_STANDALONE table/);
            assert.equal(r.options[0].detail.includes('environment not verified'),role==='UNKNOWN');
        }
    }
});

test('same-file direct call skips language and workspace lookups; unrelated file-static provider is rejected',async()=>{
    const caller=document('A.c','VOID Caller(VOID) { Work(); }\nSTATIC VOID Work(VOID) {}');
    let requests=0;
    const r=await run(caller,'Work',[caller],()=>{requests++;return[];},0,v=>{
        v.workspace.findFiles=async()=>{requests++;return[];};
    });
    assert.deepEqual(r.shown,{uri:caller.uri,line:1});assert.equal(requests,0);
    const client=document('Consumer.c','VOID Caller(VOID) { Work(); }');
    const foreign=document('Alien.c','STATIC VOID Work(VOID) {}');
    const no=await run(client,'Work',[client,foreign],()=>[new Location(foreign.uri,new Range(0,12,0,16))]);
    assert.equal(no.shown,undefined);assert.equal(no.query.query,'Work');
});

test('PeiServicesLib wrapper calls with local table cache jump to the exact Core service bodies',async()=>{
    const table = document('Core/PeiMain.c','EFI_PEI_SERVICES gPs = {{0},PeiInstallPpi,PeiGetHobList,PeiCreateHob};');
    const ppi = document('Core/Ppi.c','EFI_STATUS PeiInstallPpi (VOID) { return 0; }');
    const hob = document('Core/Hob.c','EFI_STATUS PeiGetHobList (VOID) { return 0; }\nEFI_STATUS PeiCreateHob (VOID) { return 0; }');
    const header = document('Include/PiPeiCis.h',
        'typedef struct _PEI_SERVICES EFI_PEI_SERVICES;\nstruct _PEI_SERVICES { HEADER Hdr; FN InstallPpi; FN GetHobList; FN CreateHob; };');
    const inf = serviceInf('Core/Pei.inf','PEI_CORE',['PeiMain.c','Ppi.c','Hob.c']);
    const prefix = '#include <Library/PeiServicesTablePointerLib.h>\nEFI_STATUS Wrapper (VOID) {\n';
    const source=(member, locals)=>document('Library/PeiServicesLib.c',prefix+locals+
        '\n return (*PeiServices)->'+member+'(PeiServices, Argument);\n}');
    const before = ' CONST EFI_PEI_SERVICES **PeiServices;\n PeiServices = GetPeiServicesTablePointer ();';
    for (const [member, body, line, symbol] of [
        ['InstallPpi',ppi,0,'PeiInstallPpi'],['GetHobList',hob,0,'PeiGetHobList'],['CreateHob',hob,1,'PeiCreateHob'],
    ]) {
        const caller = source(member,before);
        const r = await run(caller,member,[caller,table,ppi,hob,header,inf]);
        assert.deepEqual(r.shown,{uri:body.uri,line});
        assert.equal(r.options[0].hit.name,symbol);
        assert.match(r.options[0].detail,/PEI_CORE table/);
    }
    const ambiguous = source('InstallPpi',before+'\n PeiServices = SelectMockOrLibrary ();');
    const r = await run(ambiguous,'InstallPpi',[ambiguous,table,ppi,hob,header,inf]);
    assert.equal(r.shown,undefined);
    assert.equal(r.query.query,'InstallPpi');
});


// EDK-II-shaped no-report fixtures: same API name, different real library classes,
// module constraints, and architecture-specific [Sources].
const ioLibraryHeader=document('Pkg/Include/Library/IoLib.h','UINT16 EFIAPI MmioRead16 (IN UINTN Address);');
const ioLibrarySource=(file)=>document(file,'UINT16 EFIAPI MmioRead16 (IN UINTN Address) { return 0; }');
const ioLibraryInf=(file,lib,sources)=>document(file,'[Defines]\nMODULE_TYPE = BASE\nLIBRARY_CLASS = '+lib+'\n'+sources);
const ioLibraryOptions=r=>r.options?.filter(o=>o.hit&&!o.showBinding) ?? [];
test('IoLib callers resolve genuine LibraryClass implementations with no language index or build report',async()=>{
    const viaInf=document('Client/Main.c','#include "Device.h"\nUINT16 Run(VOID) { return MmioRead16 (BASE); }');
    const direct=document('Client/Main.c','#include <Library/IoLib.h>\nUINT16 Run(VOID) { return MmioRead16 (BASE); }');
    const consumer=document('Client/Client.inf','[Defines]\nMODULE_TYPE = PEIM\n[Sources.X64]\nMain.c\n[LibraryClasses.X64.PEIM]\nIoLib');
    const native=ioLibrarySource('Native/IoLib.c'), pei=ioLibrarySource('Pei/IoLib.c');
    const arm=ioLibrarySource('Native/IoLibNoIo.c'), dxe=ioLibrarySource('AAA/DxeIoLib.c');
    const orphan=ioLibrarySource('AAA/SameName.c'), other=ioLibrarySource('AAA/Other.c');
    const providerInf=ioLibraryInf('Native/BaseIoLib.inf','IoLib','[Sources.IA32, Sources.X64]\nIoLib.c\n[Sources.AARCH64]\nIoLibNoIo.c');
    const shared=ioLibraryInf('Native/BaseIoLibSev.inf','IoLib','[Sources.X64]\nIoLib.c');
    const peiInf=ioLibraryInf('Pei/PeiIoLib.inf','IoLib|PEIM PEI_CORE','[Sources]\nIoLib.c');
    const dxeInf=ioLibraryInf('AAA/DxeIoLib.inf','IoLib|DXE_DRIVER','[Sources]\nDxeIoLib.c');
    const otherInf=ioLibraryInf('AAA/Other.inf','OtherLib','[Sources]\nOther.c');
    const files=[consumer,orphan,other,otherInf,dxe,dxeInf,arm,pei,peiInf,native,shared,providerInf,ioLibraryHeader];
    for (const caller of [viaInf,direct]) {
        const r=await run(caller,'MmioRead16',[caller,...files],()=>[new Location(dxe.uri,new Position(0,14))]);
        assert.deepEqual(ioLibraryOptions(r).map(o=>o.hit.file),[native.uri,pei.uri]);
        assert.match(r.options[0].detail,/BaseIoLib.inf \[X64\].*BaseIoLibSev.inf \[X64\].*active build not verified/);
    }
    const headerResult=await run(ioLibraryHeader,'MmioRead16',files);
    assert.deepEqual(ioLibraryOptions(headerResult).map(o=>o.hit.file),[dxe.uri,native.uri,arm.uri,pei.uri]);
    assert.ok(ioLibraryOptions(headerResult).every(o=>o.detail.includes('active build not verified')));
});

test('a single library candidate stays in the picker; a same-module body still takes priority',async()=>{
    const caller=document('Client/Main.c','#include <Library/IoLib.h>\nUINT16 Run(VOID) { return MmioRead16 (BASE); }');
    const inf=document('Client/Client.inf','[Defines]\nMODULE_TYPE = PEIM\n[Sources]\nMain.c\n[LibraryClasses]\nIoLib');
    const native=ioLibrarySource('Native/IoLib.c');
    const provider=ioLibraryInf('Native/BaseIoLib.inf','IoLib','[Sources]\nIoLib.c');
    const r=await run(caller,'MmioRead16',[caller,inf,native,provider,ioLibraryHeader],()=>[]);
    assert.equal(ioLibraryOptions(r).length,1);
    assert.match(r.options[0].detail,/active build not verified/);
    const withSibling=document(inf.uri,inf.text.replace('Main.c','Main.c\nOverride.c'));
    const override=ioLibrarySource('Client/Override.c');
    const local=await run(caller,'MmioRead16',[caller,withSibling,native,provider,ioLibraryHeader,override],()=>[]);
    assert.deepEqual(local.shown,{uri:override.uri,line:0});
    assert.equal(local.options,undefined);
});

test('an IoLib include alone cannot prove an unrelated symbol belongs to IoLib',async()=>{
    const caller=document('Client/Main.c','#include <Library/IoLib.h>\nUINT16 Run(VOID) { return MmioRead16 (BASE); }');
    const consumer=document('Client/Client.inf','[Defines]\nMODULE_TYPE = PEIM\n[Sources]\nMain.c\n[LibraryClasses]\nIoLib');
    const provider=ioLibraryInf('Native/BaseIoLib.inf','IoLib','[Sources]\nIoLib.c');
    const impl=ioLibrarySource('Native/IoLib.c');
    const notDeclaration=document(ioLibraryHeader.uri,'// UINT16 MmioRead16(UINTN);\n#define Read(a) MmioRead16(a)\nVOID Other(VOID) { MmioRead16(0); }');
    const r=await run(caller,'MmioRead16',[caller,consumer,provider,impl,notDeclaration],()=>[]);
    assert.equal(r.shown,undefined);
    assert.equal(r.query.query,'MmioRead16');
});


test('F12 receiver declaration anchors nested calls when local type inference has no answer', async()=>{
    const caller=document('Caller.c','VOID Caller(VOID) { Context->Workers.Adapter->Process(); }');
    const owner=document('Owner.h','typedef struct { EFI_DEMO_PROTOCOL *Adapter; } WRAPPER;');
    const proto=document('Proto.h','typedef struct { PROCESS_FN Process; } EFI_DEMO_PROTOCOL;');
    const body=document('Provider.c','VOID ActualWorker(VOID) {}\nEFI_DEMO_PROTOCOL Api = {ActualWorker};');
    const ghost=document('Decoy.c','VOID Process(VOID) {}');
    const at=caller.text.indexOf('Adapter');
    const target=owner.positionAt(owner.text.indexOf('Adapter'));
    const seen=[];
    const actual=await run(caller,'Process',[caller,owner,proto,body,ghost],(uri,p)=>{
       seen.push([uri,p.line,p.character]);
       return uri===caller.uri&&p.character===at ? [new Location(owner.uri,target)] : [];
    });
    assert.ok(seen.some(([uri,line,c])=>uri===caller.uri&&line===0&&c===at));
    assert.deepEqual(actual.shown,{uri:body.uri,line:0});
    assert.equal(actual.options[0].hit.name,'ActualWorker');
});
test('F12 returning competing receiver declarations does not invent a type', async()=>{
    const caller=document('Caller.c','VOID Caller(VOID) { Context->Workers.Adapter->Process(); }');
    const first=document('One.h','typedef struct { EFI_ONE_PROTOCOL *Adapter; } WRAPPER1;');
    const second=document('Two.h','typedef struct { EFI_TWO_PROTOCOL *Adapter; } WRAPPER2;');
    const at=caller.text.indexOf('Adapter');
    const actual=await run(caller,'Process',[caller,first,second],(uri,p)=>
       uri===caller.uri&&p.character===at ? [first,second].map(d=>new Location(d.uri,d.positionAt(d.text.indexOf('Adapter')))) : []);
    assert.equal(actual.shown,undefined);
});

test('standalone command follows accepted-child style Protocol calls to the variant installed through a typed record', async()=>{
    const protocol=document('Pkg/Include/Protocol/Net.h',
        'typedef struct { CB Poll; CB Send; } V1_PROTOCOL;\n'+
        'typedef struct { CB Send; CB Poll; } V2_PROTOCOL;');
    const caller=(n)=>document('Client.c',
        'STATIC V'+n+'_PROTOCOL *Connection;\n'+
        'VOID Created(TOKEN *Accepted){gBS->OpenProtocol(Accepted->Child,&gV'+n+'Guid,(VOID **)&Connection,Image,NULL,EFI_OPEN_PROTOCOL_GET_PROTOCOL);}\n'+
        'VOID Run(VOID){Connection->Send(Connection);}');
    const setupText='CONFIG Config;\n'+
        'V1_PROTOCOL V1Ops={PollOne,SendOne};\nV2_PROTOCOL V2Ops={SendTwo,PollTwo};\n'+
        'V1_PROTOCOL Other={PollOther,SendOther};\n'+
        'VOID Spawn(SERVICE *Svc){\nConfig.Selector=Svc->Selector;\n'+
        'if(Svc->Selector==VERSION_ONE){Config.Ops=&V1Ops;}else{Config.Ops=&V2Ops;}\n'+
        'Obj=Create(&Config);\n}';
    const allocateText='INSTANCE *Allocate(CONFIG *Options){\nINSTANCE *Obj;\nEFI_GUID *Guid;\nUINTN Size;\n'+
        'if(Options->Selector==VERSION_ONE){Guid=&gV1Guid; Size=sizeof(V1_PROTOCOL);}\n'+
        'else{Size=sizeof(V2_PROTOCOL); Guid=&gV2Guid;}\n'+
        'CopyMem(&Obj->Interface,Options->Ops,Size);\n'+
        'gBS->InstallMultipleProtocolInterfaces(&Obj->Handle,Guid,&Obj->Interface,NULL);\nreturn Obj;\n}\n'+
        'VOID Clone(INSTANCE *Old){ CONFIG Reuse; Reuse.Selector=Old->Selector; Reuse.Ops=&(Old->Interface); Allocate(&Reuse); }';
    const forwardText='INSTANCE *Create(CONFIG *Cfg){INSTANCE *Obj; Obj=Allocate(Cfg); return Obj;}';
    const withSources=(allocate=allocateText,setup=setupText,forward=forwardText,infSources='Allocate.c\nSetup.c\nCreate.c\nBodies.c')=>{
        const inf=document('Driver/Net.inf','[Defines]\nMODULE_TYPE=DXE_DRIVER\n[Sources]\n'+infSources);
        return [protocol,inf,document('Driver/Allocate.c',allocate),document('Driver/Setup.c',setup),
            document('Driver/Create.c',forward),document('Driver/Bodies.c','VOID SendOne(VOID) {}\nVOID SendTwo(VOID) {}\nVOID SendOther(VOID) {}')];
    };
    for(const version of [1,2]){
        const doc=caller(version),r=await run(doc,'Send',[doc,...withSources()]);
        assert.deepEqual(r.shown,{uri:'Driver/Bodies.c',line:version-1});
        assert.deepEqual(r.options.filter(o=>o.hit && !o.showBinding).map(o=>o.hit.name),[version===1?'SendOne':'SendTwo']);
        assert.match(r.options[0].detail,/template V[12]Ops.*runtime instance not verified/);
    }
    const doc=caller(1);
    for(const [i,docs] of [
        withSources(allocateText.replace('Guid=&gV1Guid','Guid=&gWrongGuid')),
        withSources(allocateText.replace('Size=sizeof(V1_PROTOCOL)','Size=sizeof(UNRELATED_PROTOCOL)')),
        withSources(allocateText.replace('Options->Ops,Size','Options->Other,Size')),
        withSources(allocateText.replace('Guid,&Obj->Interface','Guid,&Obj->Other')),
        withSources(undefined,setupText.replace('Svc->Selector==VERSION_ONE','Svc->Alternate==VERSION_ONE')),
        withSources(undefined,setupText.replace('Obj=Create','Config.Ops=&Other; Obj=Create')),
        withSources(undefined,setupText.replace('Obj=Create','Config.Selector=Unknown; Obj=Create')),
        withSources(undefined,undefined,forwardText.replace('Allocate(Cfg)','Allocate(Other)')),
        withSources(undefined,undefined,forwardText.replace('Obj=Allocate','Cfg->Selector=Unknown; Obj=Allocate')),
        withSources(undefined,undefined,undefined,'Allocate.c\nSetup.c\nBodies.c'),
        withSources(undefined,undefined,undefined,'Setup.c\nBodies.c\n[Sources.ARM]\nCreate.c\n[Sources.X64]\nAllocate.c')
    ].entries()) {
        const r=await run(doc,'Send',[doc,...docs]);
        assert.equal(r.shown,undefined,'negative variant fixture '+i);
        assert.ok(r.query.triggerSearch);
    }
});

test('standalone PEI lookup follows the installed descriptor chain through private fields without crossing GUIDs', async()=>{
    const caller = document('Client.c',
        'VOID Run(VOID){ EFI_STORAGE_IO2_PPI *Port; PeiServicesLocatePpi(&gIo2Guid,Index,NULL,(VOID **)&Port); Port->Count(Port); }');
    const unprovided = document('Other.c',
        'VOID Run(VOID){ EFI_OTHER_IO_PPI *Port; PeiServicesLocatePpi(&gOtherIoGuid,0,NULL,(VOID **)&Port); Port->Count(Port); }');
    const header = document('Include/Ppi/Io.h',
        'typedef struct { CB Count; } EFI_STORAGE_IO_PPI;\n'+
        'typedef struct { UINTN Revision; CB Count; } EFI_STORAGE_IO2_PPI;\n'+
        'typedef struct { UINTN Revision; CB Count; } EFI_OTHER_IO_PPI;');
    const privateType = 'typedef struct { EFI_STORAGE_IO_PPI Io; EFI_STORAGE_IO2_PPI Io2; '+
        'EFI_PEI_PPI_DESCRIPTOR First; EFI_PEI_PPI_DESCRIPTOR Last; } DEV;\n';
    const kind = 'EFI_PEI_PPI_DESCRIPTOR_PPI';
    const last = 'EFI_PEI_PPI_DESCRIPTOR_TERMINATE_LIST';
    const start = 'VOID Install(VOID){ DEV *P; ';
    const end = 'PeiServicesInstallPpi(&P->First); }';
    const assign = 'P->Last.Ppi=(VOID *)&P->Io2; ';
    const array = 'STATIC EFI_PEI_PPI_DESCRIPTOR Rows[]={ {'+kind+', &gIoGuid, NULL}, {'+kind+'|'+last+', &gIo2Guid, NULL} };\n';
    const copies = 'CopyMem(&(P->First),&Rows[0],sizeof(EFI_PEI_PPI_DESCRIPTOR)); '+
        'CopyMem(&(P->Last),&Rows[1],sizeof(EFI_PEI_PPI_DESCRIPTOR)); P->First.Ppi=&P->Io; '+assign;
    const tables = 'VOID CountOne(VOID){}\nVOID CountTwo(VOID){}\nEFI_STORAGE_IO2_PPI Two={REV,CountTwo};\n';
    const input = 'CopyMem(&P->Io2,&Two,sizeof(EFI_STORAGE_IO2_PPI)); ';
    const intake = tables+array+start+input+copies+end;
    const direct = tables+start+'P->Io2.Count=CountTwo; P->First.Flags='+kind+'; P->First.Guid=&gIoGuid; P->First.Ppi=&P->Io; '+
        'P->Last.Flags='+kind+'|'+last+'; P->Last.Guid=&gIo2Guid; '+assign+end;
    const aggregate = tables+'STATIC DEV Template={{CountOne},{REV,CountTwo},'+
        '{'+kind+', &gIoGuid, NULL},{'+kind+'|'+last+', &gIo2Guid, NULL}};\n'+
        start+'P=AllocateCopyPool(sizeof(DEV),&Template); P->First.Ppi=&P->Io; '+assign+'Slot->P=P; '+end;
    const docs=(file,layout=privateType)=>[header,document('Driver/Private.h',layout),document('Driver/Impl.c',file),
        document('Driver/Impl.inf','[Defines]\nMODULE_TYPE=PEIM\n[Sources]\nImpl.c\nPrivate.h')];
    for(const f of [intake,direct,aggregate]){
        const r=await run(caller,'Count',[caller,...docs(f)]);
        assert.deepEqual(r.shown,{uri:'Driver/Impl.c',line:1});
        assert.deepEqual(r.options.filter(x=>x.hit&&!x.showBinding).map(x=>x.hit.name),['CountTwo']);
        assert.match(r.options[0].detail,/active build \/ runtime PPI instance not verified/);
    }
    const wrong=await run(unprovided,'Count',[unprovided,...docs(intake)]);
    assert.equal(wrong.shown,undefined);
    assert.match(wrong.info,/PPI GUID traced; no matching installed source binding verified in this workspace/);
    for(const [idx,files] of [
        docs(intake.replace(/&Rows\[(0|1)\]/g, (_m,i)=>'&Rows['+(1-i)+']')),
        docs(intake.replace('&gIo2Guid','&gWrongGuid')),
        docs(intake.replace('&P->First); }','&P->Different); }')),
        docs(intake.replace(assign,assign.replace('&P->Io2','&P->Io'))),
        docs(intake.replace(copies,copies+' P=Other; ')),
        docs(intake.replace(copies,copies+' P->Last.Guid=&gWrongGuid; ')),
        docs(intake.replace(copies,copies+' P->Last.Ppi=&Other; ')),
        docs(intake.replace(copies,copies+' P->Io2.Count=CountOne; ')),
        docs(intake,privateType.replace('First;','First; UINTN Gap;')),
        docs(intake.replace(kind+', &gIoGuid',kind+'|'+last+', &gIoGuid')),
    ].entries()) {
        const r=await run(caller,'Count',[caller,...files]);
        if(idx===7) {
            assert.deepEqual(r.shown,{uri:'Driver/Impl.c',line:0},'the explicit overwrite is a new binding');
        } else {
            assert.equal(r.shown,undefined,'negative PPI fixture '+idx);
        }
    }
});


test('optional exact F12 in the sole calling INF takes the fast path without native file discovery',async()=>{
    const caller=document('App/Call.c','VOID Run(VOID) { Target(); }');
    const implementation=document('App/Target.c','VOID Target(VOID) {}');
    const inf=document('App/Module.inf','[Defines]\nMODULE_TYPE=DXE_DRIVER\n[Sources]\nCall.c\nTarget.c');
    const files=[caller,implementation,inf];
    let requests=0,discovery=0,picker=0;
    const r=await run(caller,'Target',files,()=>{
        requests++;
        return [{targetUri:implementation.uri,targetRange:new Range(0,0,0,18),
            targetSelectionRange:new Range(0,5,0,11)}];
    },0,v=>{
        v.workspace.findFiles=async()=>{discovery++;return files.map(d=>d.uri);};
        v.window.showQuickPick=async()=>{picker++;};
    });
    assert.deepEqual(r.shown,{uri:implementation.uri,line:0});
    assert.equal(requests,1);
    assert.equal(discovery,0);
    assert.equal(picker,0);
});

test('ordinary resolution is standalone by default and rejects foreign-F12 linkage when enabled',async()=>{
    const caller=document('App/Call.c','VOID Run(VOID) { Target(); }');
    const inf=document('App/Module.inf','[Defines]\nMODULE_TYPE=DXE_DRIVER\n[Sources]\nCall.c');
    const foreign=document('Different/Target.c','VOID Target(VOID) {}');
    const other=document('Different/Other.inf','[Defines]\nMODULE_TYPE=DXE_DRIVER\n[Sources]\nTarget.c');
    let requests=0;
    const provider=()=>{requests++;return [new Location(foreign.uri,new Range(0,5,0,11))];};
    const disabled=await run(caller,'Target',[caller,inf,foreign,other],provider,0,()=>{},false);
    assert.equal(requests,0);
    assert.equal(disabled.shown,undefined);
    assert.equal(disabled.query.query,'Target');
    const enabled=await run(caller,'Target',[caller,inf,foreign,other],provider);
    assert.equal(requests,1);
    assert.equal(enabled.shown,undefined);
    assert.equal(enabled.query.query,'Target');
});

test('separate API declaration or disabled C branch cannot stand in for a function body',async()=>{
    const caller=document('App/Call.c','VOID Run(VOID) { Target(); }');
    const disabled=document('App/Disabled.c','#if 0\nVOID Target(VOID) {}\n#endif');
    const api=document('App/Api.h','VOID Target(VOID);');
    const inf=document('App/Module.inf','[Defines]\nMODULE_TYPE=PEIM\n[Sources]\nCall.c\nDisabled.c');
    for(const def of [new Location(api.uri,new Range(0,5,0,11)),new Location(disabled.uri,new Range(1,5,1,11))]) {
        const r=await run(caller,'Target',[caller,inf,disabled,api],()=>[def]);
        assert.equal(r.shown,undefined);
        assert.equal(r.query.query,'Target');
    }
});

test('a second result can be reached from both the retained sidebar and reopened picker without searching again',async()=>{
    const caller=document('consumer.c','VOID Caller(VOID) { Work(); }');
    const a=document('Alpha.c','VOID Work(VOID) {}');
    const b=document('Beta.c','VOID Work(VOID) {}');
    let lookups=0,pickers=0;
    const r=await run(caller,'Work',[caller,a,b],undefined,0,v=>{
        v.window.withProgress=async(_o,fn)=>{lookups++;return fn({}, {isCancellationRequested:false});};
        v.window.showQuickPick=async(list,opts)=>{
            assert.match(opts.title,/Work/);
            if (++pickers===1) return list[0];
            v.window.activeTextEditor=undefined;
            return list[1];
        };
    });
    assert.deepEqual(r.shown,{uri:a.uri,line:0});
    assert.equal(r.tree.id,'biosBuddy.implementationResults');
    const rows=r.tree.provider.getChildren();
    assert.equal(rows.length,3);
    assert.match(r.tree.provider.getTreeItem(rows[0]).description,/Source candidate.*Alpha\.c/);
    assert.match(r.tree.provider.getTreeItem(rows[1]).tooltip,/Workspace candidate/);
    const rowCommand=r.tree.provider.getTreeItem(rows[1]).command;
    await r.commands.get(rowCommand.command)(...rowCommand.arguments);
    assert.deepEqual(r.getShown(),{uri:b.uri,line:0});
    await r.commands.get('biosBuddy.reopenImplementationResults')();
    assert.deepEqual(r.getShown(),{uri:b.uri,line:0});
    const native=r.tree.provider.getTreeItem(rows.at(-1)).command;
    await r.commands.get(native.command)(...native.arguments);
    assert.equal(r.getQuery().query,'Work');
    assert.equal(lookups,1);
});

test('binding rows survive first navigation; a new completed search invalidates stale row actions',async()=>{
    const header=document('proto.h','typedef struct { FN Verify; } DEMO_PROTOCOL;');
    const impl=document('provider.c','VOID Handle(VOID) {}\nDEMO_PROTOCOL Instance = {.Verify = Handle};');
    let fake,lookups=0,opens=0;
    const r=await run(header,'Verify',[header,impl],undefined,0,v=>{
        fake=v;
        v.window.withProgress=async(_o,fn)=>{lookups++;return fn({}, {isCancellationRequested:false});};
        const open=v.window.showTextDocument;
        v.window.showTextDocument=(...args)=>{opens++;return open(...args);};
    });
    assert.deepEqual(r.shown,{uri:impl.uri,line:0});
    const provider=r.tree.provider;
    const binding=provider.getChildren().map(row=>provider.getTreeItem(row)).find(row=>row.label.startsWith('Show binding'));
    await r.commands.get(binding.command.command)(...binding.command.arguments);
    assert.deepEqual(r.getShown(),{uri:impl.uri,line:1});
    assert.equal(lookups,1);

    const other=document('next.c','VOID Next(VOID) { Missing(); }');
    const col=other.text.indexOf('Missing'),start=new Position(0,col),end=new Position(0,col+7);
    fake.window.activeTextEditor={document:other,selection:{start,end,active:start,isEmpty:false}};
    await r.repeat();
    assert.equal(r.getQuery().query,'Missing');
    assert.equal(provider.getChildren().length,1);
    assert.equal(opens,2);
    await r.commands.get(binding.command.command)(...binding.command.arguments);
    assert.equal(opens,2);
    assert.equal(lookups,2);
});
