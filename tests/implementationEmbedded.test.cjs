const {test} = require('node:test');
const assert = require('node:assert/strict');
const {embeddedFields, embeddedBindings, embeddedTemplate} = require('../out/implementationEmbedded');
const {findProtocolRegistrations} = require('../out/implementationCore');

const fields = embeddedFields('typedef struct { UINT32 Signature; PROTO *Parent; PROTO Io; PROTO Aux; } DEV;', 'PROTO');
const bindings = text => embeddedBindings(text,fields,'Read',1);

test('embedded tables bind exact struct slots and each field to its installed GUID',()=>{
    assert.deepEqual(fields,[{owner:'DEV',field:'Io',index:2},{owner:'DEV',field:'Aux',index:3}]);
    const text='DEV mDev = {SIG(1,2), NULL, {0, ReadIo}, {0, ReadAux}};\n'+
        'VOID Init(VOID){gBS->InstallMultipleProtocolInterfaces(&H,&gAuxGuid,&mDev.Aux,&gIoGuid,&mDev.Io,NULL);}';
    const hits=bindings(text);
    assert.deepEqual(hits.map(h=>[h.name,h.guid]),[['ReadIo','gIoGuid'],['ReadAux','gAuxGuid']]);
    for (const hit of hits) assert.equal(text.slice(hit.offset,hit.offset+hit.name.length),hit.name);
    assert.deepEqual(bindings(text.replace('NULL,','NULL,\n#if A\n')),[]);
    assert.deepEqual(embeddedBindings(text,fields,'Read',undefined),[]);
    assert.deepEqual(embeddedBindings(text,[...fields,{owner:'DEV',field:'Io',index:3}],'Read',1),[]);
});

test('a named field in a copied container is validated against the installation in its own function',()=>{
    const init='STATIC CONST DEV mTemplate = {.Io = {.Read = ReadIo}};\n';
    const create='VOID Init(VOID){ DEV *P; P=AllocateCopyPool(sizeof(DEV),&mTemplate);';
    const reg='gBS->InstallProtocolInterface(&H,&gDemoGuid,EFI_NATIVE_INTERFACE,&(P->Io));}';
    const hit=bindings(init+create+' P->Io.Mode=&Mode; '+reg)[0];
    assert.equal(hit.guid,'gDemoGuid');
    assert.equal(hit.name,'ReadIo');
    for (const extra of ['P = Other;', 'P->Io = Other;', '} VOID Other(VOID){ DEV *P;']) {
        assert.equal(bindings(init+create+extra+reg)[0].guid,undefined);
    }
    const override=bindings(init+create+'P->Io.Read = Other;'+reg);
    assert.deepEqual(override.filter(h=>h.guid==='gDemoGuid').map(h=>h.name),['Other']);
    assert.equal(bindings(init+create+reg.replace('P->Io','P->Aux'))[0].guid,undefined);
});

const lookup = (source,sibling) => {
    const reg=findProtocolRegistrations(source)[0];
    return embeddedTemplate(source,reg.interfaceText,reg.offset,'PROTO',sibling,'Read');
};
const open='VOID Start(VOID) { DEV *Device; ';
const copy='CopyMem (&(Device->Io), &gTable, sizeof (Device->Io)); ';
const install='gBS->InstallMultipleProtocolInterfaces (&H, &gGuid, &Device->Io, NULL); }';

test('direct writes must reach the registered field of the same typed object',()=>{
    const write='Device->Io.Read = &ReadIo; ';
    const source=open+write+install;
    assert.deepEqual(bindings(source),[{name:'ReadIo',offset:source.indexOf('ReadIo'),instance:'Device->Io',guid:'gGuid',registrationOffset:source.indexOf('InstallMultipleProtocolInterfaces')}]);
    for (const stmt of ['if (Ok) '+write, 'if (Ok) { '+write+' }', write+write, write+'Device = Other;',
        write+'Device->Io = Other;',write+'Device->Io.Read = NULL;',write.replace('Io.Read','Aux.Read'),
        '\n#if ENABLED\n'+write+'\n#endif\n']) {
        assert.deepEqual(bindings(open+stmt+install),[]);
    }
    assert.deepEqual(bindings(source.replace('DEV *','OTHER *')),[]);
});

test('CopyMem must initialize the installed field before registration with no competing copy or overwrite',()=>{
    assert.equal(lookup(open+copy+'Device->Io.Media = M; '+install),'gTable');
    for (const stmt of [copy.replace('Device->Io','Device->Aux'),copy.replace('sizeof (Device->Io)','sizeof (OTHER)'),
        copy+copy.replace('gTable','gOther'),copy+'Device->Io.Read=Other;',copy+'} '+open,'/* '+copy+' */',
        'if (Flag) { '+copy+' }','if (Flag) '+copy]) {
        assert.equal(lookup(open+stmt+install),undefined);
    }
    assert.equal(lookup(open+install.slice(0,-1)+copy+'}'),undefined);
});

test('a sibling initializer must receive the installed object and copy a table into the selected field',()=>{
    const init='VOID Configure(DEV *Arg) { PROTO *Io; Io = &Arg->Io; CopyMem(Io,&mTemplate,sizeof(PROTO)); }';
    const start=open+'Configure(Device); '+install;
    assert.equal(lookup(start,init),'mTemplate');
    assert.equal(lookup(start,'STATIC '+init),undefined);
    assert.equal(lookup(start,init.replace('DEV *Arg','OTHER *Arg')),undefined);
    assert.equal(lookup(start.replace('Configure(Device)','Configure(Other)'),init),undefined);
    assert.equal(lookup(start,init.replace('&Arg->Io','&Arg->Aux')),undefined);
    assert.equal(lookup(start,init.replace('CopyMem','Io = Other; CopyMem')),undefined);
});


test('two sibling guarded blocks need the same stable predicate, not just a matching field',()=>{
    const write='Device->Io.Read = LocalCallback;';
    const reg='gBS->InstallMultipleProtocolInterfaces(&H,&gGuid,&Device->Io,NULL);';
    function run(guard,between='',writeBody=write,installBody=reg) {
        return bindings(open+'if (Device->Backend != NULL) { '+writeBody+' } '+between+
            ' if ('+guard+') { '+installBody+' } }');
    }
    const guard='Device -> Backend != NULL';
    const pick=run(guard,'Device->Io.Mode = 3; if (Device->Status == NULL) { Release(Device); return EFI_NOT_FOUND; }');
    assert.equal(pick.length,1);
    assert.deepEqual([pick[0].guid,pick[0].name],['gGuid','LocalCallback']);
    for (const change of ['Device->Backend = NewBackend;', 'Device=Other;', 'Update(&Device->Backend);',
        'Update(Device);', 'if (Device->Backend) { Update(Device); if (Flag) return; }',
        'Device->Backend++;', 'goto pass; pass: ;']) assert.deepEqual(run(guard,change),[],change);
    assert.deepEqual(run('Device->Other != NULL'),[]);
    assert.deepEqual(run('Device->Backend == NULL'),[]);
    assert.deepEqual(run(guard,'','if (Enabled) { '+write+' }'),[]);
    assert.deepEqual(run(guard,'','if (Enabled) '+write),[]);
    assert.deepEqual(run(guard,'',write,'if (Other) { '+reg+' }'),[]);
});

test('a by-value object is bound by its declared type, exact member and registration',()=>{
    const source='STATIC DEV mDevice;\nVOID Start(VOID){ mDevice.Io.Read = ReadImpl; '+
        'gBS->InstallProtocolInterface(&A,&gFirst,EFI_NATIVE_INTERFACE,&mDevice.Io); '+
        'gBS->InstallProtocolInterface(&B,&gSecond,EFI_NATIVE_INTERFACE,&mDevice.Io); }';
    const hits=bindings(source);
    assert.deepEqual(hits.map(h=>[h.name,h.instance,h.guid,h.registrationOffset]),[
        ['ReadImpl','mDevice.Io','gFirst',source.indexOf('InstallProtocolInterface')],
        ['ReadImpl','mDevice.Io','gSecond',source.lastIndexOf('InstallProtocolInterface')]]);
    for (const bad of [source.replace('DEV mDevice','OTHER mDevice'),
        source.replace('STATIC DEV','STATIC DEV *'),source.replace('{ mDevice.', '{ OTHER mDevice; mDevice.'),
        source.replace('mDevice.Io.Read','mDevice.Aux.Read')]) assert.deepEqual(bindings(bad),[]);
});

test('repeated installation of one aggregate preserves distinct registration call sites',()=>{
    const source='DEV mDev = {.Io = {.Read = ReadIo}};\nVOID Start(VOID) {'+
        'gBS->InstallProtocolInterface(&A,&gIoGuid,EFI_NATIVE_INTERFACE,&mDev.Io);'+
        'gBS->InstallProtocolInterface(&B,&gIoGuid,EFI_NATIVE_INTERFACE,&mDev.Io);}';
    assert.deepEqual(bindings(source).map(h=>h.registrationOffset),[
        source.indexOf('InstallProtocolInterface'),source.lastIndexOf('InstallProtocolInterface')]);
});

test('a same-file initializer binds a positional container argument, not an arbitrary same-named parameter',()=>{
    const helper='STATIC VOID Setup(SERVICE *Svc, DEV *Private) { CopyMem(&Private->Io, &gOps, sizeof(PROTO)); } ';
    const call='Setup(Svc, Device); ';
    const source=helper+open+call+install;
    assert.equal(lookup(source),'gOps');
    for (const bad of [
        source.replace('Setup(Svc, Device)','Setup(Device, Svc)'),
        source.replace('DEV *Private','OTHER *Private'), source.replace('&Private->Io','&Private->Aux'),
        source.replace(call,'if (Flag) { '+call+'} '), source.replace(call,call+'Device->Io.Read=Other; '),
        source.replace(call,call+'SetupAgain(Device); '), source.replace('CopyMem','if (Skip) return; CopyMem'),
        source.replace(helper,helper+helper), '#define Setup(x,y) Mock(x,y)\n'+source
    ]) assert.equal(lookup(bad),undefined,bad);
});

test('output factories require the exact copied local, checked status, and an unconditional published table',()=>{
    const helper='EFI_STATUS Create(SERVICE *Svc, DEV **Out) { DEV *Local; *Out=NULL; Local=AllocatePool(sizeof(DEV)); '+
        'if (Local==NULL) { return EFI_OUT_OF_RESOURCES; } CopyMem(&Local->Io,&gOps,sizeof(Local->Io)); '+
        '*Out=Local; return EFI_SUCCESS; } ';
    const call='Status=Create(Svc, &Device); if(EFI_ERROR(Status)){ return Status; } ';
    const source=helper+open+call+install;
    assert.equal(lookup(source),'gOps');
    for(const bad of [
        source.replace('&Device); if','&Other); if'), source.replace('DEV **Out','OTHER **Out'),
        source.replace('*Out=Local;','*Out=Other;'), source.replace('DEV *Local;','OTHER *Local;'),
        source.replace('if(EFI_ERROR(Status)){ return Status; }',''),
        source.replace('CopyMem(&Local->Io,&gOps,sizeof(Local->Io));','if (Version==V4) { CopyMem(&Local->Io,&gOps,sizeof(Local->Io)); }'),
        source.replace('*Out=Local;', 'if (Alt) { *Out=Other; return EFI_SUCCESS; } *Out=Local;'),
        source.replace('CopyMem', 'SaveOutput(Out); CopyMem'),
        source.replace('*Out=Local;', 'Local->Io.Read=Other; *Out=Local;'),
        source.replace('return Status; } ', 'return Status; } Reset(&Device); '),
        source.replace('CopyMem', '\n#if FEATURE\nCopyMem').replace('*Out=Local;', '\n#endif\n*Out=Local;')
    ]) assert.equal(lookup(bad),undefined,bad);
});
