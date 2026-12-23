import * as vscode from 'vscode';
import { TextDecoder } from 'util';

export interface SearchDocument {
    uri: vscode.Uri;
    getText(): string;
    positionAt(offset:number): vscode.Position;
}

// Keep C/C++ language-service state out of text discovery. Only a necessary
// navigation/definition operation needs to open a full editor document.
export function utf8SearchDocument(uri:vscode.Uri, bytes:Uint8Array):SearchDocument|undefined {
    let text:string;
    try { text=new TextDecoder('utf-8',{fatal:true}).decode(bytes); }
    catch { return; }
    if (text.includes('\u0000')) return; // binary or UTF-16 without a BOM
    let starts:number[]|undefined, ends:number[]|undefined;
    return {uri,getText:()=>text,positionAt(offset:number){
        if (!starts || !ends) {
            starts=[0]; ends=[];
            for (const m of text.matchAll(/\r\n|\r|\n/g)) {
                ends.push(m.index!); starts.push(m.index!+m[0].length);
            }
            ends.push(text.length);
        }
        let lo=0,hi=starts.length;
        offset=Math.max(0,Math.min(text.length,offset));
        while (hi-lo>1) {
            const mid=(lo+hi)>>>1;
            if(starts[mid]>offset) hi=mid; else lo=mid;
        }
        return new vscode.Position(lo,Math.min(ends[lo],offset)-starts[lo]);
    }};
}
