const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const file = (uri,text)=>({uri,getText:()=>text});

async function callbacks(files, names) {
    const load = Module._load;
    const workspace = {
        textDocuments:files,
        getWorkspaceFolder:uri=>({uri:uri.split('/')[0]}),
        asRelativePath:uri=>uri
    };
    Module._load = function(name,...args) {
        return name==='vscode' ? {workspace} : load.call(this,name,...args);
    };
    let index, libraryCallbacks;
    try {
        for (const source of ['../out/uefiModules','../out/implementationCallback']) delete require.cache[require.resolve(source)];
        index = new (require('../out/uefiModules').ModuleIndex)({isCancellationRequested:false});
        ({libraryCallbacks}=require('../out/implementationCallback'));
    } finally { Module._load=load; }
    return libraryCallbacks(index,'Pkg/Driver/Table.c','Pkg/Caller.c',names,
        async (terms,_,visit,accept,relevant)=>{
            for (const d of files) {
                if (accept(d.uri) && terms.some(t=>d.getText().includes(t)) && (!relevant || relevant(d.getText()))) await visit(d);
            }
        });
}

test('a protocol callback can come from a library consumed by the table owner',async()=>{
    const files = [
        file('Pkg/Driver/Driver.inf','[Defines]\nMODULE_TYPE=DXE_DRIVER\n[Sources.X64]\nTable.c\n[LibraryClasses]\nPathLib\nFileLib'),
        file('Pkg/Include/Library/PathLib.h','VOID Append(VOID);'),
        file('Pkg/Include/Library/FileLib.h','VOID Seek(VOID);\n// VOID Unknown(VOID);'),
        file('Pkg/Paths/Paths.inf','[Defines]\nLIBRARY_CLASS=PathLib|DXE_DRIVER\n[Sources.X64]\nNative.c\nWrapper.c\n[Sources.AARCH64]\nArm.c'),
        file('Pkg/Paths/Native.c','VOID Append(VOID){ Native(); }\nVOID Seek(VOID) {}'),
        file('Pkg/Paths/Wrapper.c','VOID Append(VOID){ if (P) P->Append(); else Native(); }'),
        file('Pkg/Paths/Arm.c','VOID Append(VOID) {}'),
        file('Pkg/Files/Files.inf','[Defines]\nLIBRARY_CLASS=FileLib\n[Sources]\nImpl.c\nLocal.c'),
        file('Pkg/Files/Impl.c','VOID Seek(VOID){ Handle->SetPosition(); }\nVOID Unknown(VOID) {}'),
        file('Pkg/Files/Local.c','STATIC VOID Seek(VOID) {}'),
        file('Pkg/Caller.inf','[Defines]\nLIBRARY_CLASS=PathLib\n[Sources]\nCaller.c'),
        file('Pkg/Caller.c','VOID Append(VOID) {}'),
        file('Other/Foreign.inf','[Defines]\nLIBRARY_CLASS=FileLib\n[Sources]\nAnother.c'),
        file('Other/Another.c','VOID Seek(VOID) {}'),
    ];
    const hits=await callbacks(files,['Append','Seek','Unknown']);
    assert.deepEqual(hits.map(h=>[h.symbol,h.d.uri]),[['Append','Pkg/Paths/Native.c'],['Seek','Pkg/Files/Impl.c']]);
    assert.match(hits[0].evidence,/PathLib.*Paths.inf.*active build not verified/);
    assert.match(hits[1].evidence,/FileLib.*Files.inf/);
    assert.deepEqual(await callbacks(files.slice(1),['Append','Seek']),[]);
});
