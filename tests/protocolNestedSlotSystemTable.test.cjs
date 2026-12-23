const {test}=require('node:test');
const assert=require('node:assert/strict');
const {nestedProtocolCall,nestedProtocolSlot,nestedProtocolBindings}=require('../out/implementationNestedSlot');
const {hasSystemTableDeclaration, installedSystemTableFields, isSystemTableReceiver}=require('../out/implementationSystemTable');
const {privateProtocolRoutes,privateProtocolRouteBindings}=require('../out/implementationPrivateInit');
const h='typedef INT (EFIAPI *DEMO_FN)(VOID);\n'+
    'typedef struct { DEMO_FN Read; DEMO_FN Write; } DEMO_ACCESS;\n'+
    'typedef struct { INT Rev; DEMO_ACCESS Mem; DEMO_ACCESS Io; } DEVICE_PROTOCOL;\n'+
    'typedef struct { DEVICE_PROTOCOL *Api; } PRIVATE;';
const call='VOID Service(PRIVATE *X) { X->Api->Mem.Write (); }';
const nested=()=>nestedProtocolCall(call,call.indexOf('Write'),'Write');
const table='STATIC DEVICE_PROTOCOL Demo = { 0, { MemRead, MemWrite }, { IoRead, IoWrite } };';

test('outer protocol and member ordinals distinguish Mem.Write from Io.Write',()=>{
    const r=nested();
    assert.deepEqual(r.fields,['Mem','Write']);
    assert.deepEqual(r.receiver.fields,[{name:'Api',access:'->'}]);
    assert.equal(r.receiver.callAccess,'->');
    const slot=nestedProtocolSlot(h,'DEVICE_PROTOCOL',r.fields);
    assert.deepEqual(slot,{fields:['Mem','Write'],indexes:[1,1]});
    assert.deepEqual(nestedProtocolBindings(table,'DEVICE_PROTOCOL',slot),
        [{name:'MemWrite',offset:table.indexOf('MemWrite'),instance:'Demo'}]);
    const named='DEVICE_PROTOCOL T = {.Io = {.Write = Wrong}, .Mem = {.Read = Other, .Write = Correct}};';
    assert.equal(nestedProtocolBindings(named,'DEVICE_PROTOCOL',slot)[0].name,'Correct');
    const io=nestedProtocolSlot(h,'DEVICE_PROTOCOL',['Io','Write']);
    assert.equal(nestedProtocolBindings(table,'DEVICE_PROTOCOL',io)[0].name,'IoWrite');
});

test('nested paths require complete types and exact initializer layout, not same-named slots',()=>{
    const slot=nestedProtocolSlot(h,'DEVICE_PROTOCOL',nested().fields);
    assert.equal(nestedProtocolSlot(h.replace('DEMO_ACCESS Mem','DEMO_ACCESS *Mem'),'DEVICE_PROTOCOL',['Mem','Write']),undefined);
    assert.equal(nestedProtocolSlot(h.replace('DEMO_FN Write','INT Write'),'DEVICE_PROTOCOL',['Mem','Write']),undefined);
    assert.equal(nestedProtocolSlot(h,'DEVICE_PROTOCOL',['Missing','Write']),undefined);
    assert.equal(nestedProtocolSlot(h+'typedef struct { DEMO_ACCESS Mem; } DEVICE_PROTOCOL;',
        'DEVICE_PROTOCOL',['Mem','Write']),undefined);
    assert.deepEqual(nestedProtocolBindings(table.replace('{ MemRead, MemWrite }','0'),'DEVICE_PROTOCOL',slot),[]);
    assert.deepEqual(nestedProtocolBindings(table.replace('MemWrite','NULL'),'DEVICE_PROTOCOL',slot),[]);
    assert.deepEqual(nestedProtocolBindings(table,'DEVICE_PROTOCOL',slot,true),[]);
    const init='VOID Export (DEVICE *Dev) { Fill (Dev); gBS->InstallProtocolInterface(&Dev->Handle,&gProto,EFI_NATIVE_INTERFACE,&Dev->Interface); }';
    const route=privateProtocolRoutes(init,'&Dev->Interface',init.indexOf('InstallProtocolInterface'),
        [{owner:'DEVICE',field:'Interface',index:0}])[0];
    const fill=table+' VOID Fill(DEVICE *Dev) { CopyMem (&Dev->Interface, &Demo, sizeof Demo); }';
    assert.equal(privateProtocolRouteBindings(route,fill,'DEVICE_PROTOCOL','Write',undefined,[],true,slot)[0].name,'MemWrite');
    assert.deepEqual(privateProtocolRouteBindings(route,fill.replace('sizeof Demo);','sizeof Demo); Dev->Interface.Mem.Write = Other;'),
        'DEVICE_PROTOCOL','Write',undefined,[],true,slot),[]);
});

const good='VOID Register (VOID) {\n'+
    'Status = gBS->InstallMultipleProtocolInterfaces (&D.Handle, &gIn, &D.Input, NULL);\n'+
    'if (!Error(Status)) { Table->Input = &D.Input; }\n}\n';
const store=s=>installedSystemTableFields(s,'Table','Input');
test('typed system-table selection is not limited to a variable spelling',()=>{
    assert.equal(hasSystemTableDeclaration('extern EFI_SYSTEM_TABLE *Table;','Table'),true);
    assert.equal(hasSystemTableDeclaration('extern OTHER *Table;','Table'),false);
    assert.equal(hasSystemTableDeclaration('/* extern EFI_SYSTEM_TABLE *Table; */','Table'),false);
    const call='VOID Read (VOID) { Table->Input->ReadKey (); }';
    assert.equal(isSystemTableReceiver(call,call.indexOf('ReadKey'),'Table'),true);
    const hits=store(good);
    assert.deepEqual(hits.map(r=>[r.guid,r.interfaceText]),[['gIn','&D.Input']]);
});

test('system-table assignments require the actual registered field; refuse shadow or root reassignment',()=>{
    const call='VOID Read (VOID) { PREFIX Table->Input->ReadKey (); }';
    for (const prefix of ['EFI_SYSTEM_TABLE *Table;', 'Table = Other;', 'SetExternal(&Table);']) {
        const decoy=call.replace('PREFIX',prefix);
        assert.equal(isSystemTableReceiver(decoy,decoy.indexOf('ReadKey'),'Table'),false,prefix);
        assert.deepEqual(store(good.replace('Status =',prefix+' Status =')),[]);
    }
    assert.deepEqual(store(good.replace('Table->Input = &D.Input','Table->Input = &Other.Input')),[]);
    assert.deepEqual(store(good.replace('Table->Input = &D.Input','Table->Input = &D.Other')),[]);
    assert.deepEqual(store(good.replace('&gIn, &D.Input','&gIn, NULL')),[]);
    assert.deepEqual(store(good.replace('Status = gBS->', 'if (Conditional) { Status = gBS->').replace(', NULL);',', NULL); }')),[]);
    assert.deepEqual(store(good.replace('Status =','/*').replace(', NULL);', ', NULL); */')),[]);
});

test('a later compatibility typedef cannot hide the system-table protocol member index',()=>{
    const {memberInType}=require('../out/implementationCore');
    const {embeddedBindings,embeddedFields}=require('../out/implementationEmbedded');
    const header='typedef struct _INPUT DEMO_INPUT_PROTOCOL;\n'+
        'typedef struct _INPUT *POINTER_ALIAS;\n'+
        'typedef struct _INPUT OLD_INPUT_INTERFACE;\n'+
        'struct _INPUT { DEMO_FN Reset; DEMO_FN Read; VOID *Event; };';
    const index=memberInType(header,'DEMO_INPUT_PROTOCOL','Read').index;
    assert.equal(index,1);
    assert.equal(memberInType(header,'OLD_INPUT_INTERFACE','Read').index,index);
    assert.equal(memberInType(header,'POINTER_ALIAS','Read'),undefined);
    const text='typedef struct { UINTN Tag; DEMO_INPUT_PROTOCOL Input; } PRIVATE;\n'+
        'PRIVATE D = { 42, { ResetKey, ReadKey, NULL } };\n'+good;
    const registrations=store(text);
    assert.equal(registrations.length,1);
    const bindings=embeddedBindings(text,embeddedFields(text,'DEMO_INPUT_PROTOCOL'),'Read',index,registrations);
    assert.deepEqual(bindings.map(x=>[x.name,x.instance,x.registrationOffset]),
        [['ReadKey','D.Input',registrations[0].offset]]);
});
