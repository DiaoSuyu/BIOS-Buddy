const {test}=require('node:test');
const assert=require('node:assert/strict');
const {initializerCalls,initializerTemplates}=require('../out/implementationInitializer');
const {findProtocolRegistrations,findBindings}=require('../out/implementationCore');

const reg='gBS->InstallMultipleProtocolInterfaces (&H, &gGuid, &Obj->Io, NULL); }';
const open='VOID Start (VOID) { DEV *Obj; ';
const init='Setup (Service, Obj); ';
const setup='VOID Setup (SVC *Service, DEV *Private) { Private->Service=Service; CopyMem (&Private->Io,&IoTable,sizeof(Private->Io)); }';
const types=new Set(['DEVICE_PROTOCOL']);
const plan=text=>{
    const install=findProtocolRegistrations(text)[0];
    return initializerCalls(text,install.interfaceText,install.offset,'Execute');
};
const hits=(text,helper,same=false)=>initializerTemplates(plan(text),helper,types,same);

test('same-INF helpers bind the exact multi-argument slot and copied table, independent of the template file',()=>{
    const t=open+init+'Obj->State=READY; '+reg;
    const binding=hits(t,setup);
    assert.deepEqual(binding,[{instance:'IoTable',helper:'Setup'}]);
    const templates='DEVICE_PROTOCOL IoTable={RealImpl}; DEVICE_PROTOCOL Other={NotIt};';
    assert.equal(findBindings(templates,'DEVICE_PROTOCOL','Execute',0,true).find(r=>r.instance===binding[0].instance).name,'RealImpl');
    for(const [installer,helper] of [
        [t.replace('Setup (Service, Obj)','Setup (Obj, Service)'),setup],
        [t.replace(init,'if (Flag) '+init),setup],
        [t.replace(init,'if (Flag) { '+init+' } '),setup],
        [t.replace(init,init+'Obj->Io.Execute=Override; '),setup],
        [t.replace(init,init+'Reset(&Obj->Io); '),setup],
        [t.replace(init,init+'SetupAnother(Obj); '),setup],
        [t.replace(init,init+'Obj=Other; '),setup],
        [t,'STATIC '+setup],
        [t,setup.replace('DEV *Private','WRONG *Private')],
        [t,setup.replace('sizeof(Private->Io)','sizeof(OTHER_PROTOCOL)')],
        [t,setup.replace('&Private->Io','&Private->Other')],
        [t,setup.replace('CopyMem','if (Failure) return; CopyMem')],
        [t,setup.replace('CopyMem','\n#if ENABLE\nCopyMem').replace(')); }','));\n#endif\n }')],
    ]) assert.deepEqual(hits(installer,helper),[],installer+' '+helper);
});

test('conditional output factories report the correct arm, never claim it is active',()=>{
    const setup='EFI_STATUS Make (SVC *Service, DEV **Out) { DEV *Local; *Out=NULL; '+
        'Local=AllocateZeroPool(sizeof(DEV)); if (Local==NULL) { return EFI_OUT_OF_RESOURCES; } '+
        'if (Service->Version==V4) { CopyMem(&Local->Io,&IoTable,sizeof(Local->Io)); } '+
        'else { CopyMem(&Local->Io2,&Io2Table,sizeof(Local->Io2)); } '+
        '*Out=Local; return EFI_SUCCESS; } ';
    const call='Status=Make(Service,&Obj); if(EFI_ERROR(Status)){return Status;} ';
    const x=setup+open+call+reg;
    assert.deepEqual(hits(x,x,true),[{instance:'IoTable',helper:'Make',guard:'Service->Version == V4'}]);
    const y=x.replace('&Obj->Io,','&Obj->Io2,');
    assert.deepEqual(hits(y,y,true),[{instance:'Io2Table',helper:'Make',guard:'Service->Version != V4'}]);
    for(const bad of [
        x.replace('*Out=NULL; ',''), x.replace('*Out=Local;', '*Out=Other;'),
        x.replace('DEV *Local','WRONG *Local'), x.replace('if(EFI_ERROR(Status)){return Status;}',''),
        x.replace('&Local->Io2','&Local->Io'), x.replace('else { CopyMem', 'if (Other) { CopyMem'),
        x.replace('*Out=Local;', 'Local->Io.Execute=Different; *Out=Local;'),
        x.replace('CopyMem(&Local->Io,', 'if (Other) CopyMem(&Local->Io,'),
        x.replace('*Out=Local;', 'Pass(&Out); *Out=Local;'),
        x.replace('*Out=Local;', 'if (Other) { return EFI_SUCCESS; } *Out=Local;'),
    ]) assert.deepEqual(hits(bad,bad,true),[],bad);
});
