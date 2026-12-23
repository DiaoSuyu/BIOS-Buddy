const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DefinitionBudget,definitionBodyAt,sourceBranch}=require('../out/implementationDefinition');

test('F12 definition proof needs the precise function name and one callable body',()=>{
    const source='VOID Target(VOID); VOID Target(VOID) {}';
    const body=source.lastIndexOf('Target');
    assert.equal(definitionBodyAt(source,'Target',body,false),body);
    assert.equal(definitionBodyAt(source,'Target',body+2,false),body);
    assert.equal(definitionBodyAt(source,'Target',source.indexOf('Target'),false),undefined);
    assert.equal(definitionBodyAt(source,'Target',body-5,false),undefined);
    assert.equal(definitionBodyAt('STATIC VOID Target(VOID) {}','Target',12,false),undefined);
    assert.equal(definitionBodyAt(source+' VOID Target(VOID) {}','Target',body,false),undefined);
});
test('unconfigured preprocessor branches do not authorize a fast definition jump',()=>{
    const disabled='#if 0\nVOID Target(VOID) {}\n#endif';
    const branch='#if DEBUG\nVOID Target(VOID) {}\n#endif';
    const both='#if 0\nVOID Target(VOID) {}\n#else\nVOID Target(VOID) {}\n#endif';
    assert.equal(sourceBranch(disabled,disabled.indexOf('Target')),'disabled');
    assert.equal(sourceBranch(branch,branch.indexOf('Target')),'conditional');
    assert.equal(sourceBranch(both,both.lastIndexOf('Target')),'conditional');
    for (const s of [disabled,branch,both]) assert.equal(definitionBodyAt(s,'Target',s.indexOf('Target'),false),undefined);
});
test('hung provider expires the total F12 budget and never starts a secondary query',async()=>{
    const budget=new DefinitionBudget(15), token={isCancellationRequested:false};
    assert.deepEqual(await budget.run(()=>new Promise(()=>{}),token),[]);
    let issued=0;
    assert.deepEqual(await budget.run(async()=>{issued++;return ['late'];},token),[]);
    assert.equal(issued,0);
});
test('cancellation of F12 treats unfinished evidence as unavailable and clears its subscription',async()=>{
    const budget=new DefinitionBudget(300);
    let finish,disposed=false, resolveProvider;
    const token={isCancellationRequested:false,onCancellationRequested(callback){
        finish=callback;
        return {dispose(){disposed=true;}};
    }};
    const request=budget.run(()=>new Promise(resolve=>{resolveProvider=resolve;}),token);
    finish();
    assert.deepEqual(await request,[]);
    resolveProvider(['late']);
    assert.equal(disposed,true);
});
test('standalone inline bodies allow a normal header guard but not an inner platform branch',()=>{
    const {inlineHeaderBodies}=require('../out/implementationDefinition');
    const plain='#ifndef LOCAL_H\n#define LOCAL_H\nSTATIC INLINE VOID Target(VOID) {}\n#endif';
    const conditional=plain.replace('STATIC','#if DEBUG\nSTATIC').replace('\n#endif','\n#endif\n#endif');
    assert.deepEqual(inlineHeaderBodies(plain,'Target'),[plain.indexOf('Target')]);
    assert.deepEqual(inlineHeaderBodies(conditional,'Target'),[]);
    assert.deepEqual(inlineHeaderBodies(plain.replace('STATIC ',''),'Target'),[]);
    assert.deepEqual(inlineHeaderBodies(plain.replace('LOCAL_H\nSTATIC','OTHER_H\nSTATIC'),'Target'),[]);
});