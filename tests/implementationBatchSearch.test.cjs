const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const cp=require('node:child_process');
const Module=require('node:module');
const output=process.env.BIOS_BUDDY_TEST_OUT || path.join(__dirname,'../out');
const helper=require.resolve(path.join(output,'implementationTextSearch.js'));
const {searchSourceFiles,searchSourceFilesByTerm}=require(helper);

function ripgrep(t) {
    if (process.env.BIOS_BUDDY_TEST_RG) return process.env.BIOS_BUDDY_TEST_RG;
    try {return cp.execFileSync(process.platform==='win32' ? 'where.exe' : 'which',['rg'],
        {encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim().split(/\r?\n/)[0];}
    catch {t.skip('ripgrep unavailable (BIOS_BUDDY_TEST_RG can point at VS Code bundled binary)');}
}

async function fixture(t) {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'bios-buddy-rg-batch-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    return root;
}

test('batched native search equals each existing native query for word rules, paths, encoding, ignore and globs',async t=>{
    const rg=ripgrep(t); if (!rg) return;
    const root=await fixture(t);
    const text=(name,data)=>fs.writeFile(path.join(root,name),data);
    await fs.mkdir(path.join(root,'Excluded'));
    const odd=process.platform==='win32' ? 'Café-空间.c' : 'Café:\n\n空间.c';
    await Promise.all([
        text(odd,'\ufeffAlpha Alpha\nBeta\nSource_One\néOnlyUnicode OnlyUnicodeé\n'),
        text('Data.H','Alpha2 _Alpha Alpha_ BetaTwo\nBeta\nalpha\n'),
        text('Case.h','beta Alpha_1\n'),
        text('Tables.c','int ALPHA = 0;'),
        text('NoFinalNewline.h','Alpha'),
        text('Binary.efi','Alpha Beta'),
        text('Excluded/Data.c','Alpha Beta'),
        text('ignored.c','Beta'),
        text('.ignore','ignored.c\n'),
        text('Large.c',Buffer.concat([Buffer.from('Alpha\n'),Buffer.alloc(2*1024*1024,32)])),
        text('Wide.h',Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from('Beta\r\n','utf16le')])),
    ]);
    const list=['Alpha','Beta','Source_One','ALPHA','OnlyUnicode','Missing','Beta'];
    const exclude=['**/Excluded/**'];
    const signal=new AbortController().signal;
    const batch=await searchSourceFilesByTerm(rg,root,list,exclude,signal);
    assert.ok(batch,'expected a complete text batch');
    for (const term of new Set(list)) {
        const single=await searchSourceFiles(rg,root,[term],exclude,signal);
        assert.deepEqual([...batch.get(term)].sort(),[...single].sort(),term);
    }
    assert.deepEqual(batch.get('OnlyUnicode'),[]);
    assert.deepEqual(batch.get('Missing'),[]);
    assert.deepEqual(batch.get('Alpha').map(file=>path.basename(file)).sort(),[odd,'NoFinalNewline.h'].sort());
});

test('no native matches returns complete empty sets; cancellation and bad executable fail closed',async t=>{
    const rg=ripgrep(t); if (!rg) return;
    const root=await fixture(t);
    await fs.writeFile(path.join(root,'Good.c'),'Alpha Beta');
    const controller=new AbortController();
    assert.deepEqual(await searchSourceFilesByTerm(rg,root,['Missing','Other'],[],controller.signal),
        new Map([['Missing',[]],['Other',[]]]));
    const pending=searchSourceFilesByTerm(rg,root,['Alpha','Beta'],[],controller.signal);
    controller.abort();
    assert.equal(await pending,undefined);
    assert.equal(await searchSourceFilesByTerm(rg,root,['Alpha','Beta'],[],controller.signal),undefined);
    assert.equal(await searchSourceFilesByTerm(path.join(root,'bad-rg'),root,['Alpha','Beta'],[],new AbortController().signal),undefined);
});

test('binary source warnings never turn into apparently complete cached candidates',async t=>{
    const rg=ripgrep(t); if (!rg) return;
    const root=await fixture(t);
    const signal=new AbortController().signal;
    const bytes=Buffer.alloc(140*1024,32);
    bytes.write('Alpha\n');
    bytes[131072]=0;
    bytes.write('\nBeta\n',131073);
    await fs.writeFile(path.join(root,'Odd.c'),bytes);
    await fs.writeFile(path.join(root,'Valid.c'),'Alpha Beta');
    const batch=await searchSourceFilesByTerm(rg,root,['Alpha','Beta'],[],signal);
    // Whether rg emits the documented suppressed-match warning depends on
    // its reader and memory mapping. A complete batch must match -l exactly.
    if (batch) for (const term of ['Alpha','Beta'])
        assert.deepEqual([...batch.get(term)].sort(),[...(await searchSourceFiles(rg,root,[term],[],signal))].sort());
    else assert.equal(batch,undefined);
});

function injected(execFile) {
    const old=Module._load;
    const cached=require.cache[helper];
    try {
        delete require.cache[helper];
        Module._load=function(name,...args){return name==='child_process' ? {execFile} : old.call(this,name,...args);};
        return require(helper).searchSourceFilesByTerm;
    } finally {
        Module._load=old;
        require.cache[helper]=cached;
    }
}

test('malformed output, diagnostics, missing separators and out-of-root paths return no partial sets',async()=>{
    const root=path.resolve('.');
    const cases=[
        Buffer.from('./A.c\0Alpha\n\n./B.c\0Beta\nLOST MATCH\n'),
        Buffer.from('./A.c\0Alpha'),
        Buffer.from('./A.c\0Alpha\n\n'),
        Buffer.from('../A.c\0Alpha\n'),
        Buffer.from('./A.c\0\n'),
        Buffer.concat([Buffer.from('./'),Buffer.from([0xff]),Buffer.from('.c\0Alpha\n')]),
    ];
    for (const stdout of cases) {
        const search=injected((_exe,_args,_options,cb)=>cb(null,stdout,Buffer.alloc(0)));
        assert.equal(await search('rg',root,['Alpha','Beta'],[],new AbortController().signal),undefined);
    }
    const denied=injected((_exe,_args,_options,cb)=>cb({code:1},Buffer.alloc(0),Buffer.from('permission warning')));
    assert.equal(await denied('rg',root,['Alpha','Beta'],[],new AbortController().signal),undefined);
});

test('one spawned command preserves native arguments; unsupported batches do not spawn',async()=>{
    let spawned=0;
    const root=path.resolve('.');
    const search=injected((_exe,args,options,cb)=>{
        spawned++;
        assert.ok(args.includes('--no-config'));
        assert.ok(args.includes('--fixed-strings'));
        assert.ok(args.includes('--word-regexp'));
        assert.ok(args.includes('2M'));
        assert.ok(args.includes('!**/Other/**'));
        assert.equal(args.filter(arg=>arg==='-e').length,2);
        assert.equal(options.encoding,'buffer');
        cb(null,Buffer.from('./A.c\0Alpha\r\nAlpha\r\nBeta\r\n\r\n./B.c\0Beta\r\n'),Buffer.alloc(0));
    });
    const signal=new AbortController().signal;
    const batch=await search('rg',root,['Alpha','Beta','Alpha'],['**/Other/**'],signal);
    assert.deepEqual(batch,new Map([['Alpha',[path.join(root,'A.c')]],['Beta',[path.join(root,'A.c'),path.join(root,'B.c')]]]));
    assert.equal(await search('rg',root,['Bad-Term'],[],signal),undefined);
    assert.equal(await search('rg',root,Array.from({length:25},(_,i)=>'Term_'+i),[],signal),undefined);
    assert.equal(spawned,1);
});