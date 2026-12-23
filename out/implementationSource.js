"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.utf8SearchDocument = utf8SearchDocument;
const vscode = __importStar(require("vscode"));
const util_1 = require("util");
// Keep C/C++ language-service state out of text discovery. Only a necessary
// navigation/definition operation needs to open a full editor document.
function utf8SearchDocument(uri, bytes) {
    let text;
    try {
        text = new util_1.TextDecoder('utf-8', { fatal: true }).decode(bytes);
    }
    catch {
        return;
    }
    if (text.includes('\u0000'))
        return; // binary or UTF-16 without a BOM
    let starts, ends;
    return { uri, getText: () => text, positionAt(offset) {
            if (!starts || !ends) {
                starts = [0];
                ends = [];
                for (const m of text.matchAll(/\r\n|\r|\n/g)) {
                    ends.push(m.index);
                    starts.push(m.index + m[0].length);
                }
                ends.push(text.length);
            }
            let lo = 0, hi = starts.length;
            offset = Math.max(0, Math.min(text.length, offset));
            while (hi - lo > 1) {
                const mid = (lo + hi) >>> 1;
                if (starts[mid] > offset)
                    hi = mid;
                else
                    lo = mid;
            }
            return new vscode.Position(lo, Math.min(ends[lo], offset) - starts[lo]);
        } };
}
//# sourceMappingURL=implementationSource.js.map