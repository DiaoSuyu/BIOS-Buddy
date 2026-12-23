const {test}=require('node:test');
const assert=require('node:assert/strict');
const {privateProtocolListAnchor,privateProtocolListBindings}=require('../out/implementationPrivateInit');
const {findProtocolRegistrations}=require('../out/implementationCore');

const layout={fields:['Mem','Write'],indexes:[0,1]};
const declarations=[{owner:'DEVICE',field:'Interface',index:2}];
const cr='#define FROM_NODE(Node) CR (Node, DEVICE, Link, DEV_SIG)';
const file=(name,text)=>({name,text});
function fixture() {
 const install=file('Install.c',[
  'EFI_STATUS RegisterDevice (DEVICE *Dev) {',
  ' Status = gBS->InstallMultipleProtocolInterfaces (&Dev->Handle, &gExampleGuid, &Dev->Interface, NULL);',
  ' return Status;',
  '}',
  'VOID RegisterChildren (DEVICE *Parent) {',
  ' DEVICE *Child;',
  ' LIST_ENTRY *Node;',
  ' Node = Parent->Children.ForwardLink;',
  ' while (Node != NULL && Node != &Parent->Children) {',
  '   Child = FROM_NODE (Node);',
  '   RegisterDevice (Child);',
  '   Node = Node->ForwardLink;',
  ' }',
  '}',
  'VOID AddToList (DEVICE *Parent, DEVICE *Child) {',
  ' InsertTailList (&Parent->Children, &(Child->Link));',
  '}',
 ].join('\n'));
 const build=file('Enumerate.c',[
  'DEVICE *NewDevice (UINTN Unit) {',
  ' DEVICE *Dev;',
  ' Dev = AllocateZeroPool (sizeof (DEVICE));',
  ' if (Dev == NULL) { return NULL; }',
  ' FillInterface (Dev);',
  ' return Dev;',
  '}',
  'DEVICE *IdentifyDevice (UINTN Unit) {',
  ' DEVICE *Dev;',
  ' Dev = NewDevice (Unit);',
  ' if (Dev == NULL) { return NULL; }',
  ' return Dev;',
  '}',
  'VOID Enumerate (DEVICE *Root) {',
  ' DEVICE *Found;',
  ' Found = IdentifyDevice (0);',
  ' if (Found == NULL) { return; }',
  ' AddToList (Root, Found);',
  '}',
 ].join('\n'));
 const template=file('Table.c',[
  'DEMO_PROTOCOL MainTable = {{ActualMemRead, ActualMemWrite}, {ActualIoRead, ActualIoWrite}};',
  'VOID FillInterface (DEVICE *Owner) {',
  ' CopyMem (&Owner->Interface, &MainTable, sizeof (DEMO_PROTOCOL));',
  '}',
 ].join('\n'));
 return {install,build,template,headers:[cr]};
}

function hits(f,nested=layout) {
 const reg=findProtocolRegistrations(f.install.text).find(x=>x.guid==='gExampleGuid');
 const anchor=privateProtocolListAnchor(f.install.text,reg.interfaceText,reg.offset,declarations,nested);
 return anchor ? privateProtocolListBindings(anchor,f.install,[f.install,f.build,f.template],f.headers,
  'DEMO_PROTOCOL',nested.fields.at(-1),nested) : [];
}
test('cross-file typed list flow proves precise nested protocol slot and carries its source path',()=>{
 const f=fixture();
 const found=hits(f);
 assert.deepEqual(found.map(h=>h.name),['ActualMemWrite']);
 assert.match(found[0].route,/RegisterDevice.*FROM_NODE\(Children\).*AddToList.*NewDevice.*FillInterface/);
 assert.deepEqual(new Set(found[0].via.map(f=>f.name)),new Set(['Install.c','Enumerate.c','Table.c']));
 assert.deepEqual(hits(f,{fields:['Mem','Read'],indexes:[0,0]}).map(h=>h.name),['ActualMemRead']);
 assert.deepEqual(hits(f,{fields:['Io','Write'],indexes:[1,1]}).map(h=>h.name),['ActualIoWrite']);
});
test('list recovery excludes the wrong root head, linkage field, object or helper compilation unit',()=>{
 for (const [target,from,to] of [
  ['install','&Parent->Children, &(Child->Link)','&Parent->Others, &(Child->Link)'],
  ['install','&(Child->Link)','&(Child->OtherLink)'],
  ['install','RegisterDevice (Child)','RegisterDevice (Parent)'],
  ['build','AddToList (Root, Found)','AddToList (Root, Another)'],
  ['build','FillInterface (Dev)','FillInterface (Other)'],
  ['template','VOID FillInterface','STATIC VOID FillInterface'],
  ['template','&Owner->Interface','&Owner->OtherInterface'],
 ]) {
  const f=fixture(); f[target].text=f[target].text.replace(from,to);
  assert.deepEqual(hits(f),[],from+' → '+to);
 }
 const f=fixture();f.headers=['#define FROM_NODE(Node) CR (Node, OTHER_DEVICE, Link, DEV_SIG)'];
 assert.deepEqual(hits(f),[]);
});
test('checked slot rejects concrete overwrites and address escapes; another leaf does not invalidate it',()=>{
 for (const mutation of [
  'Owner->Interface.Mem.Write = Wrong;',
  'Owner->Interface.Mem = WrongTable;',
  'CopyMem (&Owner->Interface, &Other, sizeof (DEMO_PROTOCOL));',
  'Poison (&Owner->Interface.Mem.Write);',
  'P = &Owner->Interface; P->Mem.Write = Wrong;',
 ]) {
  const f=fixture();
  f.template.text=f.template.text.replace('sizeof (DEMO_PROTOCOL));','sizeof (DEMO_PROTOCOL));\n '+mutation);
  // The generalized wrapper must not restore an overwritten binding.
  assert.deepEqual(hits(f),[],mutation);
 }
 const a=fixture();
 a.build.text=a.build.text.replace('FillInterface (Dev);','FillInterface (Dev); Dev->Interface.Mem.Write = Wrong;');
 assert.deepEqual(hits(a),[]);
 const b=fixture();
 b.install.text=b.install.text.replace('RegisterDevice (Child);','Child->Interface.Mem.Write = Wrong; RegisterDevice (Child);');
 assert.deepEqual(hits(b),[]);
 const c=fixture();
 c.build.text=c.build.text.replace('FillInterface (Dev);','FillInterface (Dev); Dev->Interface.Io.Write = Other;');
 assert.deepEqual(hits(c).map(h=>h.name),['ActualMemWrite']);
});
