const {test} = require('node:test');
const assert = require('node:assert/strict');
const {findCBodies, memberAt, findBindings, findMarkerInstalls} = require('../out/implementationCore');

test('protocol interface addresses allow pointer casts and balanced parentheses only',()=>{
    const {addressOf} = require('../out/implementationCore');
    assert.equal(addressOf('(VOID *)(&mShellProtocol)'),'mShellProtocol');
    assert.equal(addressOf('(&Data)+1'),undefined);
    assert.equal(addressOf('(&a, &b)'),undefined);
});

test('GUID normalization respects EFI fields, byte widths, and initializer boundaries',()=>{
    const {guidValue} = require('../out/guidMapping');
    const expected = '8750AA8D-871E-43A7-8297-825ED73B3B16';
    for (const literal of [expected.toLowerCase(),'{'+expected+'}',
        '{ 0x8750aa8d,0x871e,0x43a7,0x82,0x97,0x82,0x5e,0xd7,0x3b,0x3b,0x16 }',
        '{ 0x8750aa8dUL,0x871e,0x43a7,{130,151,130,94,215,59,59,22} }']) {
        assert.equal(guidValue(literal),expected);
    }
    assert.equal(guidValue('{1,2,3,{4,5,6,7,8,9,10,11}}'),'00000001-0002-0003-0405-060708090A0B');
    for(const bad of ['0x8750aa8d','{1,2,3,4,5,6,7,8,9,10,256}','{1,2,3,4,5,6,7,8,9,10}',expected+'0']) {
        assert.equal(guidValue(bad),undefined);
    }
});

test('GUID mapping joins macro aliases, DEC and AutoGen without crossing domains or ambiguous symbols',()=>{
    const {GuidMap} = require('../out/guidMapping');
    const db = new GuidMap();
    const a = '{1,2,3,{4,5,6,7,8,9,10,11}}', b = a.replace('11','12');
    db.add('Pkg.dec','[Ppis.X64]\ngReadPpiGuid = '+a+' # test\n[Protocols]\ngOtherProtocolGuid = '+a+
        '\n[Guids]\ngConflictGuid = '+a+'\n[PcdsFixedAtBuild]\nBogus = '+a);
    db.add('Read.h','#define BOARD_READ_GUID \\\r\n '+a+'\n#define AN_ALIAS BOARD_READ_GUID\n// #define BAD_GUID '+a+
        '\n#define LOOP_A_GUID LOOP_B_GUID\n#define LOOP_B_GUID LOOP_A_GUID');
    db.add('Build/AutoGen.c','GLOBAL_REMOVE_IF_UNREFERENCED EFI_GUID gAltGuid = AN_ALIAS;\nGUID gConflictGuid = '+b+';');
    const group = db.resolve('BOARD_READ_GUID','ppi');
    assert.equal(group.value,'00000001-0002-0003-0405-060708090A0B');
    assert.deepEqual(group.names.sort(),['AN_ALIAS','BOARD_READ_GUID','gAltGuid','gReadPpiGuid']);
    assert.equal(db.resolve('gConflictGuid').ambiguous,true);
    assert.equal(db.resolve('LOOP_A_GUID').value,undefined);
    assert.ok(!db.resolve(group.value,'protocol').names.includes('gReadPpiGuid'));
});

test('direct C body, not a prototype, call, comment, or preprocessor macro body', () => {
    const s = '#define MACRO(x) '+String.fromCharCode(92)+'\nVOID Foo(void) { x; }\n'
        + 'VOID Foo (void);\nVOID Call(void) { Foo(); }\n// VOID Foo() {}\n'
        + 'EFI_STATUS\nEFIAPI\nFoo (IN VOID (*cb)(INTN))\n{\n}';
    assert.deepEqual(findCBodies(s,'Foo'), [s.lastIndexOf('Foo')]);
    assert.equal(findCBodies('STATIC VOID Foo (VOID) {}','Foo',false).length, 0);
});

test('extract member ordinal from both typedef and forward-typedef formats', () => {
    const a = 'typedef struct _TEST { EFI_GUID Type; CAPS Capabilities; QUERY Query; SET Set; VERIFY Verify; } TEST, *PTEST;';
    const b = 'typedef struct _TEST TEST;\nstruct _TEST { EFI_GUID Type; CAPS Capabilities; QUERY Query; SET Set; VERIFY Verify; };';
    for (const s of [a,b]) assert.deepEqual(memberAt(s,s.indexOf('Verify'),'Verify'), {type:'TEST',index:4});
    assert.equal(memberAt('TEST *x; x->Verify();',12,'Verify'), undefined);
});

test('resolve direct named, positional with nested GUID, and pointer assignment', () => {
    const s = 'TEST A = {{1,2,3,{4,5,6}}, Caps(1,2), Q, S, VerifyBoard};\n'
        + 'TEST B = {.Verify = OtherBoard};\nTEST *C;\nC->Verify = &ThirdBoard;\n';
    const bindings = findBindings(s,'TEST','Verify',4);
    assert.deepEqual(bindings.map(x=>x.name), ['VerifyBoard','OtherBoard','ThirdBoard']);
    for (const x of bindings) assert.equal(s.slice(x.offset,x.offset+x.name.length),x.name);
});

test('skip NULL and unverified expressions, comments, conditional aggregate and duplicate identifiers', () => {
    const s = 'TEST A = {.Verify = NULL}; TEST B = {.Verify = GetCallback()};\n'
        + '/* TEST X = {.Verify = Ignore}; */\n'
        + 'TEST E = {0,0,0,0,\n#if FLAG\n Foo\n#else\n Bar\n#endif\n};\n'
        + 'TEST *D; TEST *D; D->Verify = Ignore;';
    assert.deepEqual(findBindings(s,'TEST','Verify',4), []);
});

test('marker install reports NULL, not consumers or non-null implementation', () => {
    const s = 'gBS->LocateProtocol(&gDemoGuid,NULL,&p);\n'
        + 'gBS->InstallProtocolInterface(&H,&gDemoGuid,EFI_NATIVE_INTERFACE,NULL);\n'
        + 'gBS->InstallMultipleProtocolInterfaces(&H,&gOtherGuid,&X,&gDemoGuid,NULL,NULL);\n'
        + 'gBS->InstallProtocolInterface(&H,&gDemoGuid,EFI_NATIVE_INTERFACE,&Y);';
    assert.deepEqual(findMarkerInstalls(s,'gDemoGuid'), [s.indexOf('InstallProtocolInterface'),s.indexOf('InstallMultipleProtocolInterfaces')]);
});

test('accept function pointer typedef casts without accepting arbitrary expressions',()=>{
    const s='DEMO A={ (EFI_HANDLE_PROTOCOL)CoreHandleProtocol }; DEMO B = {.Member = (VOID *)(GetBody())};';
    const hits=findBindings(s,'DEMO','Member',0);
    assert.deepEqual(hits.map(x=>x.name),['CoreHandleProtocol']);
    assert.equal(hits[0].offset,s.indexOf('CoreHandleProtocol'));
});

test('non-null registrations pair each GUID with its own interface argument',()=>{
    const {findProtocolRegistrations}=require('../out/implementationCore');
    const s='CoreInstallMultipleProtocolInterfaces(&H, &gOtherGuid, &Other, &gDemoGuid, &Image->Info, NULL);\n'
        +'CoreInstallProtocolInterfaceNotify(&H, &gDemoGuid, EFI_NATIVE_INTERFACE, &P, TRUE);\n'
        +'gBS->LocateProtocol(&gDemoGuid,NULL,&Consumer);';
    assert.deepEqual(findProtocolRegistrations(s,'gDemoGuid').map(({interfaceText,marker})=>({interfaceText,marker})),
        [{interfaceText:'&Image->Info',marker:false},{interfaceText:'&P',marker:false}]);
    assert.equal(findProtocolRegistrations(s,'gDemoGuid')[0].guidOffset,s.indexOf('gDemoGuid'));
});

test('PEI lookup handles the helper, pointer form and typed output pointers but not notification or other receivers',()=>{
    const {findPpiLookups} = require('../out/implementationCore');
    const s = `
      PeiServicesLocatePpi(&gOnePpiGuid, 0, NULL, (VOID **)&Ppi);
      (*PeiServices)->LocatePpi(PeiServices, &gTwoPpiGuid, Number, &Descriptor, (VOID **)&Ppi);
      PeiServicesLocatePpi(&gOtherPpiGuid, 0, NULL, (VOID **)&Other);
      gBS->LocateProtocol(&gWrongGuid, NULL, (VOID **)&Ppi);
      // PeiServicesLocatePpi(&gHiddenGuid, 0, NULL, &Ppi);
    `;
    assert.deepEqual(findPpiLookups(s,'Ppi'),['gOnePpiGuid','gTwoPpiGuid']);
});

test('PEI descriptor list respects start index and terminator and accepts designated reinstall',()=>{
    const {findInstalledPpis} = require('../out/implementationCore');
    const s = `
       EFI_PEI_PPI_DESCRIPTOR List[] = {
         {EFI_PEI_PPI_DESCRIPTOR_PPI, &gPpiGuid, &Skipped},
         {.Ppi = (VOID *)&Found, .Guid = &gPpiGuid, .Flags = EFI_PEI_PPI_DESCRIPTOR_PPI | EFI_PEI_PPI_DESCRIPTOR_TERMINATE_LIST},
         {EFI_PEI_PPI_DESCRIPTOR_PPI, &gPpiGuid, &AfterEnd},
       };
       EFI_PEI_NOTIFY_DESCRIPTOR Notify = {EFI_PEI_PPI_DESCRIPTOR_NOTIFY_DISPATCH, &gPpiGuid, Callback};
       VOID Register(VOID) {
          PeiServicesNotifyPpi(&Notify);
          (*PeiServices)->ReInstallPpi(PeiServices, Old, &List[1]);
       }
    `;
    assert.deepEqual(findInstalledPpis(s,'gPpiGuid').map(x=>x.instance),['Found']);
    assert.equal(findInstalledPpis(s,'gPpiGuid')[0].offset,s.indexOf('gPpiGuid',s.indexOf('.Guid')));
});

test('PEI resolves a same-file zero-argument getter returning the LocatePpi output',()=>{
    const {findPpiLookups} = require('../out/implementationCore');
    const s = `
       STATIC TEST_PPI *GetProvider (VOID) {
          TEST_PPI *Result;
          PeiServicesLocatePpi(&gPpiGuid, 0, NULL, (VOID **)&Result);
          return Result;
       }
       VOID Run(VOID) { TEST_PPI *Provider = GetProvider(); Provider->Read(); }
    `;
    assert.deepEqual(findPpiLookups(s,'Provider'),['gPpiGuid']);
});

test('ReInstallPpi replaces only the specified descriptor, not following rows',()=>{
    const {findInstalledPpis} = require('../out/implementationCore');
    const s = `
       EFI_PEI_PPI_DESCRIPTOR List[] = {
         {EFI_PEI_PPI_DESCRIPTOR_PPI, &gOtherGuid, &Replacement},
         {EFI_PEI_PPI_DESCRIPTOR_PPI | EFI_PEI_PPI_DESCRIPTOR_TERMINATE_LIST, &gPpiGuid, &NotInstalled},
       };
       VOID Register(VOID) { PeiServicesReInstallPpi(Old, &List[0]); }
    `;
    assert.deepEqual(findInstalledPpis(s,'gPpiGuid'),[]);
});

test('named binding can survive conditional neighbors, but an ordinal is never guessed',()=>{
    const s = `
       TEST_PPI mTest = {
       #if OPTIONAL
         .First = EarlyProvider,
       #endif
         .ReadByte = ReadImpl
       #if OTHER
         , .Other = OtherImpl
       #endif
       };
    `;
    assert.deepEqual(findBindings(s,'TEST_PPI','ReadByte',undefined).map(x=>x.name),['ReadImpl']);
    const ambiguous = `TEST_PPI mTest = {
       #if OPTIONAL
       EarlyProvider,
       #endif
       ReadImpl
    };`;
    assert.deepEqual(findBindings(ambiguous,'TEST_PPI','ReadByte',0),[]);
});

test('getter receivers unwrap a direct nullary call but never an enclosing call or member',()=>{
    const {memberAccess} = require('../out/implementationCore');
    for (const expr of ['Getter ()','(Getter ())','( (Getter(/* void */)) )']) {
        const text = 'return '+expr+'->Get8(Token);';
        assert.deepEqual(memberAccess(text,text.indexOf('Get8')), {indirect:true,getter:'Getter'});
    }
    for (const expr of ['Wrapper(Getter())','(Wrapper(Getter()))','Obj->Getter()','(X.Getter())',
        'ns::Getter()','Getter(Index)','(*Getter)()','(TEST *)Getter(42)']) {
        const text = 'return '+expr+'->Get8(Token);';
        assert.deepEqual(memberAccess(text,text.indexOf('Get8')), {indirect:true});
    }
});

test('PCD and PI PCD getter receivers with an identically named slot keep separate types and lookup GUIDs',()=>{
    const {getterContext,memberAccess} = require('../out/implementationCore');
    const cases = [['PCD_PPI','GetPcdPpiPointer','gPcdPpiGuid'],
        ['EFI_PEI_PCD_PPI','GetPiPcdPpiPointer','gEfiPeiPcdPpiGuid']];
    const text = cases.map(([type,get,guid])=>type+' *\n'+get+' (VOID) {\n'+type+' *Ppi;\n'+
        'Status = PeiServicesLocatePpi (&'+guid+', 0, NULL, (VOID **)&Ppi);\n'+
        'ASSERT_EFI_ERROR (Status);\nreturn Ppi; }\n').join('')+
        cases.map(([,get])=>'UINT8 Use'+get+' (VOID) {return ('+get+' ())->Get8 (1);}\n').join('');
    for (const [type,get,guid] of cases) {
        const use=text.indexOf('Get8',text.indexOf('return ('+get));
        assert.equal(memberAccess(text,use).getter,get);
        assert.deepEqual(getterContext(text,get),{type,guids:[guid],forwardedFrom:get+'() returns Ppi'});
    }
});

test('getter uses the exact protocol lookup output; reassignment, branches and ambiguity do not establish a GUID',()=>{
    const {getterContext} = require('../out/implementationCore');
    const lookup='gBS->HandleProtocol (Handle,&gSelectedGuid,(VOID **)&P);';
    const make = b=>'STATIC CONST TEST_PROTOCOL * EFIAPI Getter (VOID) {TEST_PROTOCOL *P; '+b+'}';
    const context=b=>getterContext(make(b),'Getter');
    assert.equal(context(lookup+' return P;').guids[0],'gSelectedGuid');
    for(const body of [lookup+' P=Other; return P;', 'if (Enabled) '+lookup+' return P;',
        lookup+' Mutate(&P); return P;',lookup+' return Enabled ? P : Other;',
        lookup+' return Other;',lookup+' if (Enabled) return P; return NULL;',
        '#if ON\n'+lookup+'\n#endif\nreturn P;']) {
        assert.deepEqual(context(body),{type:'TEST_PROTOCOL',guids:[]});
    }
    assert.equal(getterContext(make('return P;')+make('return P;'),'Getter'),undefined);
    assert.equal(getterContext(make('return P;').replace('(VOID)','(UINTN Id)'),'Getter'),undefined);
    assert.equal(getterContext('#define Getter() Wrapper()\n'+make('return P;'),'Getter'),undefined);
});

test('source views keep exact UTF-16 offsets and never reuse bindings after same-length edits',()=>{
    const source='/*'+ '('.repeat(520) +'\u{1F642}*/\r\n#define IGNORE(x) x\r\n'+
        'TYPE Table = { .Read = ReadImpl };\r\nEFI_STATUS ReadImpl (VOID) { return Call("}])",(A[B])); }';
    const edit=source.replaceAll('ReadImpl','NextImpl');
    for (const [s,target,missing] of [[source,'ReadImpl','NextImpl'],[edit,'NextImpl','ReadImpl'],[source,'ReadImpl','NextImpl']]) {
        const b=findBindings(s,'TYPE','Read',0);
        assert.deepEqual(b,[{name:target,offset:s.indexOf(target),instance:'Table'}]);
        assert.deepEqual(findCBodies(s,target),[s.lastIndexOf(target)]);
        assert.deepEqual(findCBodies(s,missing),[]);
    }
});

test('mixed or mismatched delimiters cannot shift a positional function binding',()=>{
    const valid='TYPE Table = { First, FN (Arr[(A+B)]), Third };';
    assert.deepEqual(findBindings(valid,'TYPE','Read',2).map(x=>x.name),['Third']);
    assert.deepEqual(findBindings(valid.replace(')]','])'),'TYPE','Read',2),[]);
});

test('ripgrep uses hardware defaults alone, limits extra overlapping scans and releases its slot',async t=>{
    const cp=require('node:child_process'), path=require('node:path'), pending=[];
    const {searchSourceFiles}=require('../out/implementationTextSearch');
    t.mock.method(cp,'execFile',(_bin,args,_opts,cb)=>{
        pending.push({threads:args[args.indexOf('--threads')+1],cb});
    });
    const run=()=>searchSourceFiles('rg',path.resolve('.'),['Get8'],[],new AbortController().signal);
    const first=run(), parallel=run();
    assert.deepEqual(pending.map(p=>p.threads),['0','4']);
    pending[0].cb(Object.assign(new Error('no hits'),{code:1}),'');
    pending[1].cb(Object.assign(new Error('cancelled'),{code:'ABORT_ERR'}),'');
    assert.deepEqual(await first,[]);
    assert.equal(await parallel,undefined);
    const next=run();
    assert.equal(pending[2].threads,'0');
    pending[2].cb(null,'');
    assert.deepEqual(await next,[]);
});


test('local PEI service receivers require the canonical getter on a straight-line, unmodified typed local',()=>{
    const {peiServiceDereference} = require('../out/implementationCore');
    const include = '#include <Library/PeiServicesTablePointerLib.h>\n';
    const typed = 'CONST EFI_PEI_SERVICES **Services';
    const getter = 'GetPeiServicesTablePointer (/* void */)';
    const assignment = 'Services = '+getter+';';
    const decl = typed+';';
    const match = s=>peiServiceDereference(s,s.lastIndexOf('LocatePpi'));
    const call = (locals, expr='return (*Services)->', prep=include)=>prep+
        'EFI_STATUS F (VOID) { '+locals+' '+expr+'LocatePpi(Services, &Guid, 0, NULL, &Out); }';
    for (const locals of [decl+'\n'+assignment, typed+' = '+getter+';', 'EFI_STATUS Status; '+decl+assignment]) {
        assert.equal(match(call(locals)),true,locals);
        assert.equal(match(call(locals,'Status = (**Services).')),true,locals);
    }
    for (const locals of [
        decl, decl+assignment+'Services = Other;', decl+assignment+'Services += Offset;',
        decl+assignment+'Replace (&Services);', decl+assignment+'*Services = Other;',
        decl+assignment+'Replace (Services);', decl+assignment+'VOID *Services;',
        decl+'if (Enabled) '+assignment, decl+'while (Enabled) { '+assignment+' }',
        'if (Enabled) return Failure; '+decl+assignment, decl+'Jump: '+assignment,
        'return Failure; '+decl+assignment, decl+assignment+'return Failure;',
        decl+'\n#if ENABLED\n'+assignment+'\n#endif\n', decl+assignment+'\n#if ENABLED\n',
        decl+'Services = OtherPointerLib ();', decl+'Services = Wrapper ('+getter+');',
        decl+'Services = GetPeiServicesTablePointer (Other);',
        decl+'Services = This->GetPeiServicesTablePointer ();',
        decl+'Services = Enabled ? '+getter+' : Other;',
        decl+assignment+'SetPeiServicesTablePointer (Elsewhere);',
        'CONST EFI_PEI_SERVICES *Services; '+assignment, 'CONST OTHER **Services; '+assignment,
    ]) assert.equal(match(call(locals)),false,locals);

    assert.equal(match(call(decl+assignment,'return Proxy(*Services)->')),false);
    assert.equal(match(call(decl+assignment,'return (*Services).')),false);
    assert.equal(match(call(decl+assignment,'return (**Services)->')),false);
    assert.equal(match(call(decl+assignment,undefined,'')),false);
    assert.equal(match(call(decl+assignment,undefined,'/*\n'+include+'*/\n')),false);
    assert.equal(match(call(decl+assignment,undefined,include+'#define GetPeiServicesTablePointer OtherGetter\n')),false);
    assert.equal(match(call(decl+assignment,undefined,include+'#define Services Alias\n')),false);
    assert.equal(match(call(decl+assignment,undefined,include+'CONST EFI_PEI_SERVICES ** GetPeiServicesTablePointer (VOID) { return Mock; }\n')),false);
    assert.equal(match(include+'VOID Other (VOID) { '+decl+assignment+' } VOID F (VOID) { (*Services)->LocatePpi(); }'),false);
    assert.equal(match('VOID F (IN CONST EFI_PEI_SERVICES **Services) { if (Ready) { (*Services)->LocatePpi(); } }'),true);
});

test('GUID lexer preserves commented and continued aliases, coordinates, and full-width conflicts',()=>{
    const {GuidMap,guidDefinitions}=require('../out/guidMapping');
    const fixed = '{1,2,3,{4,5,6,7,8,9,10,11}}';
    const file = 'Board.inc';
    const src = ['# /* macro */ define BOARD_GUID '+fixed,
        'EFI_GUID /* comment split */ CONST gBoardGuid = BOARD_GUID;',
        '#define BoardAlias '+String.fromCharCode(92),
        '    (BOARD_GUID)',
        'const char *s = "EFI_GUID FakeGuid = BOARD_GUID;";',
        '#define ORDINARY FALSE'].join('\r\n');
    const db = new GuidMap();
    db.add(file,src);
    const recs = [...guidDefinitions(file,src)];
    assert.deepEqual(recs.map(d=>[d.name,d.line,d.column,d.start]),
        [['BOARD_GUID',0,21,src.indexOf('BOARD_GUID')],
            ['gBoardGuid',1,35,src.indexOf('gBoardGuid')],
            ['BoardAlias',2,8,src.indexOf('BoardAlias')]]);
    const value = '00000001-0002-0003-0405-060708090A0B';
    assert.equal(db.resolve('BoardAlias','protocol').value,value);
    db.add('Conflict.c','EFI_GUID /* split */ gBoardGuid = '+fixed.replace('11','12')+';');
    assert.equal(db.resolve('gBoardGuid').ambiguous,true);
    assert.deepEqual(db.resolve(value,'protocol').names.sort(),['BOARD_GUID','BoardAlias']);
});
