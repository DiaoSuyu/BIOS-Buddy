const {test}=require('node:test');
const assert=require('node:assert/strict');
const {typedReceiverPath, resolveReceiverPath, receiverPathLookups}=require('../out/implementationCore');

const header=[
    'typedef struct _SESSION SESSION;',
    'struct _SESSION { union { SAMPLE_V1_PROTOCOL *V1; SAMPLE_V2_PROTOCOL *V2; } Api; };',
    'typedef union { SAMPLE_V1_PROTOCOL *V1; SAMPLE_V2_PROTOCOL *V2; } API_UNION;',
    'typedef struct { API_UNION Api; } OTHER_SESSION;',
    'typedef struct { SESSION *Owner; } REQUEST;',
    'typedef struct { OTHER_BODY_PROTOCOL *V2; VOID *Api; } UNRELATED;',
].join('\n');
const selected = (src, method='Read')=>typedReceiverPath(src,src.lastIndexOf(method));

test('the exact typed chain follows inline and named union fields, including by-value locals',()=>{
    const ptr='VOID Run (REQUEST *Req) { Req->Owner->Api.V2->Read (); }';
    const path=selected(ptr);
    assert.equal(path.ownerType,'REQUEST');
    assert.deepEqual(path.fields,[{name:'Owner',access:'->'},{name:'Api',access:'->'},{name:'V2',access:'.'}]);
    assert.equal(resolveReceiverPath(header,path),'SAMPLE_V2_PROTOCOL');
    const local='VOID Run (VOID) { API_UNION Value; Value.V1->Read (); }';
    assert.equal(resolveReceiverPath(header,selected(local)),'SAMPLE_V1_PROTOCOL');
    const named='VOID Run (OTHER_SESSION *P) { P->Api.V2->Read (); }';
    assert.equal(resolveReceiverPath(header,selected(named)),'SAMPLE_V2_PROTOCOL');
    assert.equal(resolveReceiverPath(header,selected('VOID Run (SESSION *P) { P->Api.V1->Read (); }')),'SAMPLE_V1_PROTOCOL');
    const byValue='VOID Run (OWN *P) { P->Inline.Read (); }';
    assert.equal(resolveReceiverPath('typedef struct { SAMPLE_V1_PROTOCOL Inline; } OWN;',selected(byValue)),'SAMPLE_V1_PROTOCOL');
});

test('same member spelling never substitutes for a missing field, wrong access, or ambiguous type',()=>{
    const good=selected('VOID Run (SESSION *P) { P->Api.V2->Read (); }');
    const bad=[
        'VOID Run (SESSION *P) { P.Api.V2->Read (); }',
        'VOID Run (SESSION *P) { Ptrs[0]->P->Api.V2->Read (); }',
        'VOID Run (VOID) { Args.P->Api.V2->Read (); }',
        'VOID Other (SESSION *P) {} VOID Run (VOID) { P->Api.V2->Read (); }',
        'VOID Run (SESSION *P) { { SESSION *Q; } Q->Api.V2->Read (); }',
    ];
    for (const src of bad) assert.equal(selected(src),undefined,src);
    assert.equal(resolveReceiverPath(header,selected('VOID Run (SESSION *P) { P->Api->V2->Read (); }')),undefined);
    const other=selected('VOID Run (SESSION *P) { P->Api.Absent->Read (); }');
    assert.equal(resolveReceiverPath(header,other),undefined);
    assert.equal(resolveReceiverPath(header.replace('SAMPLE_V2_PROTOCOL *V2; } Api','SAMPLE_V2_PROTOCOL **V2; } Api'),good),undefined);
    assert.equal(resolveReceiverPath(header.replace('*V2; } Api','*V2[2]; } Api'),good),undefined);
    assert.equal(resolveReceiverPath(header+'\ntypedef struct { union { WRONG_PROTOCOL *V2; } Api; } SESSION;',good),undefined);
    // The inner shadow wins, and another function's similarly named variable is irrelevant.
    const shadow=selected('VOID Run (SESSION *P) { { OTHER_SESSION *P; P->Api.V2->Read (); } }');
    assert.equal(shadow.ownerType,'OTHER_SESSION');
});

test('constructor GUID evidence requires the same typed nested destination, not just a verb or field name',()=>{
    const path=selected('VOID Run (SESSION *P) { P->Api.V2->Read (); }');
    const write=(guid,where)=>'gBS->OpenProtocol (H, &'+guid+', (VOID **)&('+where+'), A, C, FLAG);';
    const src='VOID Init (SESSION *Device) { '+write('gGoodGuid','Device->Api.V2')+' }\n'+
        'VOID Other (UNRELATED *Device) { '+write('gWrongGuid','Device->Api.V2')+' }\n'+
        'VOID Other2 (SESSION *Device) { '+write('gAnotherGuid','Device->Api.V1')+' }';
    assert.deepEqual(receiverPathLookups(src,path),['gGoodGuid']);
    assert.deepEqual(receiverPathLookups(src.replace('&gGoodGuid','GetGuid()'),path),[]);
    assert.deepEqual(receiverPathLookups(src.replace('gBS->OpenProtocol (H, &gGoodGuid','Other->OpenProtocol (H, &gGoodGuid'),path),[]);
});

test('same-scope local lookup output can initialize a private field, but not after it escaped or a branch ended',()=>{
    const path=selected('VOID Run(DEVICE *P) { P->Interface->Read (); }');
    const make=body=>'VOID Init (DEVICE *Local) { SAMPLE_PROTOCOL *Value; '+body+' }';
    const open='Status = gBS->HandleProtocol (H, &gGoodGuid, (VOID **)&Value);';
    const store='Local->Interface = Value;';
    assert.deepEqual(receiverPathLookups(make(open+store),path),['gGoodGuid']);
    assert.deepEqual(receiverPathLookups(make(open+'if (Enabled) { '+store+' }'),path),['gGoodGuid']);
    assert.deepEqual(receiverPathLookups(make('if (Enabled) { '+open+' } '+store),path),[]);
    assert.deepEqual(receiverPathLookups(make(open+'Value = Other; '+store),path),[]);
    assert.deepEqual(receiverPathLookups(make(open+'Replace(&Value); '+store),path),[]);
    assert.deepEqual(receiverPathLookups(make(open+'SomeContainer->'+store),path),[]);
});
