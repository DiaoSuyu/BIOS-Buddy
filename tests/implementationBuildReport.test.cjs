const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {BuildReportCache,parseBuildReport,workspaceReportPath,resolveBuildLibrary,includedLibraryClasses}=require('../out/implementationBuildReport');

// Minimal synthetic extracts in the exact BaseTools BuildReport.py format;
// these are parser fixtures, not evidence of a real firmware build.
const line=(edge,char,end)=>edge+char.repeat(118)+end;
const moduleBlock = (file,arch,libraries)=>{
    const entries=libraries.flatMap(([provider,lib])=>[provider,'{'+lib+'}']);
    return [line('>','=','<'),'Module Summary','Module Name:          Consumer',
        'Module Arch:          '+arch,'Module INF Path:      '+file,
        'File GUID:            018D8A8A-FA34-DEAD-BEEF-123456781234','='.repeat(120),
        line('>','-','<'),'Library','-'.repeat(120),...entries,line('<','-','>'),line('<','=','>'),''].join('\r\n');
};
const report=(dsc,modules,arches='IA32 X64')=>[
    'Platform Summary','Platform Name:        Demo','Platform DSC Path:    '+dsc,
    'Architectures:        '+arches,'Tool Chain:           VS2022','Target:               DEBUG','='.repeat(120),
    modules.join('\r\n'),
].join('\r\n');

test('parse exact BaseTools report grammar and normalize windows paths without basenames or workspace escapes',()=>{
    const root='D:\\Code\\edk2 full';
    const b=report('Board/Board.dsc',[moduleBlock('Pkg\\Peim\\Consumer.inf','X64',[
        ['d:\\code\\EDK2 FULL\\Pkg\\Real\\PeiServicesLib.inf','PeiServicesLib:  C = Init D = Done Time = 5ms'],
        ['D:\\Outside\\CtorA.inf','NULL'],['Pkg\\CtorB.inf','NULL'],
    ])]);
    const parsed=parseBuildReport('\uFEFF'+b,root);
    assert.equal(parsed.dsc,root+'\\Board\\Board.dsc');
    const row=parsed.modules.get('d:\\code\\edk2 full\\pkg\\peim\\consumer.inf')[0];
    assert.equal(row.arch,'X64');
    assert.equal(row.libraries.get('PeiServicesLib'),'d:\\code\\EDK2 FULL\\Pkg\\Real\\PeiServicesLib.inf');
    assert.equal(row.libraries.get('NULL'),undefined);
    assert.equal(row.malformed,false);
    assert.equal(workspaceReportPath(root,'../Foreign/Board.txt'),undefined);
    assert.equal(workspaceReportPath(root,'D:\\Code\\edk2 full2\\Board.txt'),undefined);
    assert.equal(workspaceReportPath(root,'\\\\Host\\Share\\report.txt'),undefined);
    assert.equal(workspaceReportPath(root,'D:Build\\Report.txt'),undefined);
    assert.equal(parseBuildReport(b+'\n'+b,root),undefined);
    assert.equal(parseBuildReport(b.replace(line('<','-','>'),''),root).modules.values().next().value[0].malformed,true);
});

async function fixture(t) {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'bios-buddy-report-'));
    t.after(()=>fs.rm(root,{force:true,recursive:true}));
    const write=async(file,text)=>{
        const p=path.join(root,...file.split('/'));
        await fs.mkdir(path.dirname(p),{recursive:true});await fs.writeFile(p,text);
        return p;
    };
    const callerText='#include <Library/PeiServicesLib.h>\nVOID Client (VOID) { PeiServicesLocatePpi (); }';
    const caller=await write('Caller/Client.c',callerText);
    const owner=await write('Caller/Client.inf','[Defines]\nMODULE_TYPE = PEIM\n[Sources.X64]\nClient.c\n[LibraryClasses]\nPeiServicesLib');
    const dsc=await write('Platform/Board.dsc','[Defines]\nPLATFORM_NAME = Fixture');
    const provider='Chosen/Relocated.inf';
    const src=await write('Chosen/Actual.c','EFI_STATUS\nPeiServicesLocatePpi (VOID) { return 0; }\n');
    await write('Chosen/AdjacentButUnlisted.c','EFI_STATUS PeiServicesLocatePpi (VOID) { return 2; }');
    await write('Chosen/Ia32Other.c','EFI_STATUS PeiServicesLocatePpi (VOID) { return 3; }');
    const manifest='[Defines]\nLIBRARY_CLASS = PeiServicesLib|PEIM\n[Sources.X64, Sources.AARCH64]\nActual.c\n[Sources.IA32]\nIa32Other.c';
    const inf=await write(provider,manifest);
    const defaultRow=moduleBlock('Caller/Client.inf','X64',[[inf,'PeiServicesLib']]);
    const saveReport=async(...rows)=>write('Build/Report.txt',report(dsc,rows.length ? rows : [defaultRow]));
    const reportFile=await saveReport();
    const input={root,report:'Build/Report.txt',caller,callerText,ownerFiles:[owner],name:'PeiServicesLocatePpi',
        dirtyFiles:[],cache:new BuildReportCache(),cancelled:()=>false};
    return {root,write,caller,owner,dsc,inf,src,provider,manifest,input,defaultRow,saveReport,reportFile};
}

test('resolve exact provider INF and X64 source, never adjacent or IA32 same-name bodies',async t=>{
    const f=await fixture(t);
    const found=await resolveBuildLibrary(f.input);
    assert.deepEqual(found,{file:f.src,offset:11,owner:f.owner,provider:f.inf,library:'PeiServicesLib',arch:'X64',report:f.reportFile,evidence:'direct-include'});
    assert.ok(f.input.cache.current,'reuse only verified report parse');
    assert.deepEqual(await resolveBuildLibrary(f.input),found);
    assert.equal(await resolveBuildLibrary({...f.input,ownerFiles:[path.join(f.root,'Different','Client.inf')]}),undefined);
    assert.equal(await resolveBuildLibrary({...f.input,dirtyFiles:[f.owner]}),undefined);
    assert.equal(await resolveBuildLibrary({...f.input,dirtyFiles:[f.src]}),undefined);
    assert.equal(await resolveBuildLibrary({...f.input,cancelled:()=>true}),undefined);
    assert.equal(await resolveBuildLibrary({...f.input,callerText:f.input.callerText.replace('#include','// #include')}),undefined);
});

test('no match with conflicting architectures, duplicate library class, or other INF manifests',async t=>{
    const f=await fixture(t);
    await f.saveReport(f.defaultRow,moduleBlock('Caller/Client.inf','IA32',[[f.inf,'PeiServicesLib']]));
    assert.equal(await resolveBuildLibrary(f.input),undefined);
    await f.saveReport(moduleBlock('Caller/Client.inf','X64',[[f.inf,'PeiServicesLib'],[f.inf,'PeiServicesLib']]));
    assert.equal(await resolveBuildLibrary(f.input),undefined);
    await f.saveReport(moduleBlock('Unrelated/Client.inf','X64',[[f.inf,'PeiServicesLib']]));
    assert.equal(await resolveBuildLibrary(f.input),undefined);
    await f.saveReport();
    await f.write(f.provider,f.manifest.replace('LIBRARY_CLASS = PeiServicesLib','LIBRARY_CLASS = Lookalike'));
    await f.saveReport();
    assert.equal(await resolveBuildLibrary(f.input),undefined);
    await f.write(f.provider,f.manifest.replace('Actual.c','Actual.c|MSFT'));
    await f.saveReport();
    assert.equal(await resolveBuildLibrary(f.input),undefined);
    await f.write(f.provider,f.manifest.replace('Actual.c','Actual.c\nAdjacentButUnlisted.c'));
    await f.saveReport();
    assert.equal(await resolveBuildLibrary(f.input),undefined);
});

test('verified symbol-specific LibraryClass reaches a provider through indirect inclusion only',async t=>{
    const f=await fixture(t);
    const callerText=f.input.callerText.replace('<Library/PeiServicesLib.h>','"Common.h"');
    await f.write('Caller/Client.c',callerText);
    await f.write('Caller/Common.h','#include <Library/PeiServicesLib.h>\n');
    await f.saveReport();
    const input={...f.input,callerText};
    assert.equal(await resolveBuildLibrary(input),undefined);
    const found=await resolveBuildLibrary({...input,verifiedLibraryClasses:new Set(['PeiServicesLib'])});
    assert.equal(found?.file,f.src);
    assert.equal(found?.evidence,'verified-library-class');
    assert.equal(await resolveBuildLibrary({...input,verifiedLibraryClasses:['WrongLib']}),undefined);
    assert.equal(await resolveBuildLibrary({...f.input,verifiedLibraryClasses:['WrongLib']}),undefined);

    // Symbol evidence does not override the actual report/consumer INF graph.
    await f.write('Caller/Client.inf','[Sources.X64]\nClient.c\n[LibraryClasses]\nOtherLib');
    await f.saveReport();
    assert.equal(await resolveBuildLibrary({...input,verifiedLibraryClasses:['PeiServicesLib']}),undefined);
});

test('only active direct includes are evidence; ignore macro continuations and #if 0',()=>{
    const include='#include <Library/PeiServicesLib.h>';
    assert.deepEqual([...includedLibraryClasses('#if 0\r\n'+include+'\r\n#endif')],[]);
    assert.deepEqual([...includedLibraryClasses('#ifdef BOARD_FLAG\n'+include+'\n#endif')],[]);
    assert.deepEqual([...includedLibraryClasses('#define TEXT \\\n'+include)],[]);
    assert.deepEqual([...includedLibraryClasses('/* prefix */ #if 0\n#else\n'+include+'\n#endif')],['PeiServicesLib']);
});

test('literal dead branches are excluded without losing the active source offset',async t=>{
    const f=await fixture(t);
    const body='EFI_STATUS\nPeiServicesLocatePpi (VOID) { return 0; }\n';
    await f.write('Chosen/Actual.c','#if 0\n'+body+'#endif\n');
    await f.saveReport();
    assert.equal(await resolveBuildLibrary(f.input),undefined);

    const src='#if 0 /* dead */\r\n#if 1\r\n'+body+'#endif\r\n#elif 1\r\n'+body+'#else\r\n'+body+'#endif\r\n';
    await f.write('Chosen/Actual.c',src);
    await f.saveReport();
    const found=await resolveBuildLibrary(f.input);
    assert.equal(found?.offset,src.indexOf('PeiServicesLocatePpi',src.indexOf('#elif')));
});

test('unknown preprocessor context cannot confirm a same-named conditional body',async t=>{
    const f=await fixture(t);
    const body='EFI_STATUS\nPeiServicesLocatePpi (VOID) { return 0; }\n';
    for (const src of ['#if BOARD_FLAG\n'+body+'#endif\n',
        body+'#ifdef BOARD_FLAG\n'+body+'#endif\n',
        '#if BOARD_FLAG\nstatic\n#endif\n'+body,
        '#if 0\n#else\n'+body]) {
        await f.write('Chosen/Actual.c',src);
        await f.saveReport();
        assert.equal(await resolveBuildLibrary(f.input),undefined);
    }
    const src='#ifdef BOARD_FLAG\nint Unrelated;\n#endif\n'+body;
    await f.write('Chosen/Actual.c',src);
    await f.saveReport();
    assert.equal((await resolveBuildLibrary(f.input))?.offset,src.indexOf('PeiServicesLocatePpi'));
});

test('reject stale and escaping paths instead of reusing a cached build selection',async t=>{
    const f=await fixture(t);
    assert.ok(await resolveBuildLibrary(f.input));
    const moved=new Date(Date.now()+5000);
    await fs.utimes(f.dsc,moved,moved);
    assert.equal(await resolveBuildLibrary(f.input),undefined);
    await fs.utimes(f.dsc,new Date(0),new Date(0));
    const outside=await fs.mkdtemp(path.join(os.tmpdir(),'bios-buddy-report-outside-'));
    t.after(()=>fs.rm(outside,{force:true,recursive:true}));
    await fs.writeFile(path.join(outside,'Escaped.inf'),f.manifest);
    await fs.symlink(outside,path.join(f.root,'External'),process.platform==='win32' ? 'junction' : 'dir');
    await f.saveReport(moduleBlock('Caller/Client.inf','X64',[['External/Escaped.inf','PeiServicesLib']]));
    assert.equal(await resolveBuildLibrary(f.input),undefined);
    await fs.writeFile(path.join(outside,'Report.txt'),report(f.dsc,[f.defaultRow]));
    assert.equal(await resolveBuildLibrary({...f.input,report:'External/Report.txt'}),undefined);
});
