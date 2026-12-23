const {test}=require('node:test');
const assert=require('node:assert/strict');
const {sameHandleOwnership,handleRecoveryField,sameHandleRegistration,findProtocolRegistrations}=require('../out/implementationCore');

const a='gPresentProtocolGuid', b='gExtendedProtocolGuid';
const one='gBS->OpenProtocol (Handles[I], &'+a+', (VOID **)&Present, Agent, Parent, EFI_OPEN_PROTOCOL_GET_PROTOCOL);';
const two='gBS->OpenProtocol (Handles [ I ], &'+b+', (VOID **)&Extended, Agent, Parent, EFI_OPEN_PROTOCOL_GET_PROTOCOL);';
const recover='Dev = FROM_PRESENT (Present);';
const use='if (Extended != NULL) { Dev->Flags = 1; Extended->Clear(); }';
const caller = body=>'EFI_STATUS Stop (IN EFI_HANDLE *Handles) {\n'+
    'UINTN I;\nCURRENT_PROTOCOL *Present;\nEXTENDED_PROTOCOL *Extended;\nLOCAL_INSTANCE *Dev;\n'+
    'for (I=0; I<Count; I++) {\n'+body+'\n}\n}';
const solve = (body)=>{const s=caller(body);return sameHandleOwnership(s,'Extended',s.indexOf('->Clear')+2);};
const macro='#define FROM_PRESENT(x) \\\n ((CR ((x), LOCAL_INSTANCE, PresentInterface, LOCAL_INSTANCE_SIGNATURE)))';
const install='gBS->InstallMultipleProtocolInterfaces (&Local->DeviceHandle, &'+a+', &Local->PresentInterface, &'+b+', &Local->Ext, NULL);';
const provider=(stmt=install,type='LOCAL_INSTANCE')=>'VOID Export (VOID) { '+type+' *Local; '+stmt+' }';
const registered = (s)=>findProtocolRegistrations(s,b).some(reg=>
    sameHandleRegistration(s,reg,solve(one+two+recover+use),'PresentInterface'));

test('same-handle evidence joins a stable indexed lookup and verified CR anchor to its exact installation',()=>{
    const evidence=solve(one+'\n'+two+'\n'+recover+'\n'+use);
    assert.deepEqual(evidence,{targetGuid:b,anchorGuid:a,handle:'Handles[I]',ownerType:'LOCAL_INSTANCE',
        recoveryMacro:'FROM_PRESENT',anchorField:undefined});
    assert.equal(handleRecoveryField(macro,evidence),'PresentInterface');
    assert.equal(registered(provider()),true);
    const direct=solve(one+two+recover.replace('FROM_PRESENT (Present)','CR (Present, LOCAL_INSTANCE, PresentInterface, SIG)')+use);
    assert.equal(direct.anchorField,'PresentInterface');
    const fromHandleProto=solve(one.replace(/gBS->OpenProtocol.*;/,
        'gBS->HandleProtocol (Handles[I], &'+a+', (VOID **)&Present);')+two+recover+use);
    assert.equal(fromHandleProto.anchorGuid,a);
});

test('a shared GUID, index spelling, or pointer name alone is not same-handle ownership',()=>{
    assert.equal(solve(one+two+use),undefined);
    assert.equal(solve(one+two+recover+use.replace('Dev->Flags = 1;','')),undefined);
    assert.equal(solve(one+two+recover+'Dev = Other;'+use),undefined);
    assert.equal(solve(one+two.replace('Handles [ I ]','Handles[J]')+recover+use),undefined);
    assert.equal(solve(one+two.replace('Handles [ I ]','Parent')+recover+use),undefined);
    assert.equal(solve(one+'I++;'+two+recover+use),undefined);
    assert.equal(solve(one+'Mutate(Handles);'+two+recover+use),undefined);
    assert.equal(solve(one+'Replace(&Present);'+two+recover+use),undefined);
    assert.equal(solve(one+two+recover+'Extended = Other;'+use),undefined);
    assert.equal(solve(one+two+recover+'if (Flag) { Extended = Other; }'+use),undefined);
    assert.equal(solve(one+two+recover+'{ EXTENDED_PROTOCOL *Extended; '+use+' }'),undefined);
    assert.equal(solve(one+two+recover+use.replace('if (Extended != NULL)', 'if (MayEscape(&Extended))')),undefined);
    assert.equal(solve('if (Enabled) {'+one+'}'+two+recover+use),undefined);
    assert.equal(solve('if (Enabled) '+one+two+recover+use),undefined);
    assert.equal(solve(one+'if (Enabled) '+two+recover+use),undefined);
    assert.equal(solve(one+two+recover+'\n#if CONFIG\n'+use+'\n#endif\n'),undefined);
    assert.equal(solve(one+two+recover.replace('FROM_PRESENT (Present)','CR (Present, OTHER_OWNER, PresentInterface, SIG)')+use),undefined);
});

test('recovery must be one matching function macro with a real CR owner and field',()=>{
    const evidence=solve(one+two+recover+use);
    for (const bad of [
        macro.replace('LOCAL_INSTANCE,','OTHER_INSTANCE,'),
        macro.replace('define FROM_PRESENT(x)','define FROM_PRESENT (x)'),
        macro.replace('define FROM_PRESENT(x)','define FROM_PRESENT Redirect(x)'),
        macro.replace('CR ((x)','CR ((other)'),
        '/*\n'+macro+'\n*/',
        macro+'\n#define FROM_PRESENT(y) CR(y, LOCAL_INSTANCE, Another, SIG)',
        macro+'\n#undef FROM_PRESENT',
    ]) assert.equal(handleRecoveryField(bad,evidence),undefined,bad);
});

test('the provider must register both embedded fields of the same object through the same handle',()=>{
    assert.equal(registered(provider(install,'WRONG_INSTANCE')),false);
    assert.equal(registered(provider(install.replace('&Local->PresentInterface','&Other->PresentInterface'))),false);
    assert.equal(registered(provider(install.replace('&Local->DeviceHandle','&Global.Handle'))),false);
    assert.equal(registered(provider(install.replace('&Local->PresentInterface','NULL'))),false);
    assert.equal(registered(provider(install.replace('&Local->Ext','&Local->PresentInterface'))),false);
    assert.equal(registered(provider(install.replace('&'+a+', &Local->PresentInterface, ',''))),false);
    assert.equal(registered(provider(install.replace('&'+a+', &Local->PresentInterface, ','')+install.replace('&'+b+', &Local->Ext, ',''))),false);
    const d=provider(install.replace(a,'gAnchorAlias'));
    const r=findProtocolRegistrations(d,b)[0], e=solve(one+two+recover+use);
    assert.equal(sameHandleRegistration(d,r,e,'PresentInterface',new Set([a,'gAnchorAlias'])),true);
});