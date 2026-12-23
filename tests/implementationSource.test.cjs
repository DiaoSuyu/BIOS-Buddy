const test=require('node:test'), assert=require('node:assert/strict'), Module=require('node:module');
const old=Module._load;
let utf8SearchDocument;
try { Module._load=function(n,...a) {return n==='vscode'?{Position:class {constructor(line,character){this.line=line;this.character=character;}}}:old.call(this,n,...a);}; ({utf8SearchDocument}=require('../out/implementationSource')); }
finally {Module._load=old;}
test('text scan offsets follow VS Code CRLF/LF, BOM and UTF-16 character counts',()=>{
 const d=utf8SearchDocument('f',Buffer.from('\uFEFFα😀\r\nfoo\nbaz\rbar'));
 assert.equal(d.getText(),'α😀\r\nfoo\nbaz\rbar');
 const point=(offset)=>{const p=d.positionAt(offset);return [p.line,p.character];};
 assert.deepEqual(point(3),[0,3]); assert.deepEqual(point(4),[0,3]);
 assert.deepEqual(point(d.getText().indexOf('foo')),[1,0]);
 assert.deepEqual(point(d.getText().indexOf('bar')),[3,0]);
});
test('unknown encodings stay on the editor document path',()=>{
 assert.equal(utf8SearchDocument('f',Uint8Array.from([0xff,0xfe,0x61,0])),undefined);
 assert.equal(utf8SearchDocument('f',Uint8Array.from([0xc0,0xaf])),undefined);
 assert.equal(utf8SearchDocument('f',Uint8Array.from([0x61,0])),undefined);
});
