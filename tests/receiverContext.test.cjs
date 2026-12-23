const {test} = require('node:test');
const assert = require('node:assert/strict');
const {receiverContext, interfaceAlias, memberAccess, memberInType,
    externInterfaceType, interfaceFieldType} = require('../out/implementationCore');

test('an opaque handle uses a matching forward struct typedef, independent of spelling',()=>{
    const call = 'VOID Read(IN FS_HANDLE File) { File->Read(File); }';
    const header = 'typedef struct _IO *FS_HANDLE;\ntypedef struct _IO EFI_FILE_PROTOCOL;\n' +
        'struct _IO { UINT64 Revision; READ Read; };';
    const {type} = receiverContext(call,'File',call.lastIndexOf('Read'));
    assert.equal(type,'FS_HANDLE');
    const base = interfaceAlias(header,type);
    assert.equal(base,'EFI_FILE_PROTOCOL');
    assert.deepEqual(memberInType(header,base,'Read'),{type:base,index:1});
    assert.equal(interfaceAlias(header.replace('_IO *','_OTHER *'),type),undefined);
    assert.equal(interfaceAlias(header+'\ntypedef struct _IO OTHER_PROTOCOL;',type),undefined);
    assert.equal(interfaceAlias('typedef EFI_FILE_PROTOCOL *FS_HANDLE;',type),base);
});

test('the RNG Protocol and PPI may both alias one interface layout',()=>{
    const header = 'typedef EFI_RNG_INTERFACE RNG_PPI;\ntypedef EFI_RNG_INTERFACE EFI_RNG_PROTOCOL;';
    assert.equal(interfaceAlias(header,'EFI_RNG_PROTOCOL'),'EFI_RNG_INTERFACE');
    assert.equal(interfaceAlias(header,'RNG_PPI'),'EFI_RNG_INTERFACE');
});

test('resolve an extern interface declaration without matching local variables or comments',()=>{
    const header = '// extern BAD_PROTOCOL *gDb;\nVOID Read(OTHER_PROTOCOL *gDb);\nextern EFI_HII_DATABASE_PROTOCOL *gDb;';
    assert.equal(externInterfaceType(header,'gDb'),'EFI_HII_DATABASE_PROTOCOL');
    assert.equal(externInterfaceType(header+'\nextern OTHER_PROTOCOL *gDb;','gDb'),undefined);
    assert.equal(externInterfaceType('extern VOID *gDb;','gDb'),undefined);
    assert.equal(externInterfaceType('EFI_HII_DATABASE_PROTOCOL *gDb;','gDb'),undefined);
    assert.equal(externInterfaceType('VOID Local(VOID) { extern BAD_PROTOCOL *gDb; }','gDb'),undefined);
});

test('nested receiver fields are resolved only on the declared owner type',()=>{
    const call = 'VOID Run(PRIVATE *P){ return P->DiskIo->WriteDisk(P->DiskIo); }';
    const header = 'typedef struct { BAD_PROTOCOL *DiskIo; } OTHER;\n' +
        'typedef struct { UINTN Size; EFI_DISK_IO_PROTOCOL *DiskIo; } PRIVATE;';
    const at = call.indexOf('WriteDisk');
    const {field} = memberAccess(call,at);
    assert.deepEqual(field,{owner:'P',name:'DiskIo'});
    const {type} = receiverContext(call,field.owner,at);
    assert.equal(interfaceFieldType(header,type,field.name),'EFI_DISK_IO_PROTOCOL');
    assert.equal(interfaceFieldType(header,'MISSING',field.name),undefined);
    assert.equal(interfaceFieldType(header.replace('*DiskIo; } PRIVATE','DiskIo; } PRIVATE'),type,field.name),undefined);
    const deeper = 'Outer->P->DiskIo->WriteDisk();';
    assert.deepEqual(memberAccess(deeper,deeper.indexOf('WriteDisk')),{indirect:true});
});
