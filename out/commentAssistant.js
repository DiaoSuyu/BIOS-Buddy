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
exports.registerCommentAssistant = registerCommentAssistant;
const vscode = __importStar(require("vscode"));
const commentCore_1 = require("./commentCore");
let busy = false;
function openCommentSettings() {
    const keys = ['commentProjectName', 'commentProjectCounter', 'commentLcfcAdd', 'commentLcfcModify', 'commentLcfcRemove'];
    return vscode.commands.executeCommand('workbench.action.openSettings', keys.map(key => `@id:biosBuddy.${key}`).join(' '));
}
function registerCommentAssistant(context) {
    context.subscriptions.push(vscode.commands.registerCommand('biosBuddy.commentAssistant', async () => {
        if (busy)
            return;
        busy = true;
        try {
            await wrapSelection();
        }
        catch (error) {
            void vscode.window.showErrorMessage(`Comment Assistant: ${error instanceof Error ? error.message : String(error)}`);
        }
        finally {
            busy = false;
        }
    }), vscode.commands.registerCommand('biosBuddy.configureComments', openCommentSettings));
}
async function wrapSelection() {
    const editor = vscode.window.activeTextEditor;
    const document = editor?.document;
    const selection = editor?.selection;
    const version = document?.version;
    const choices = [];
    for (const style of ['lcfc', 'project']) {
        for (const action of ['ADD', 'MODIFY', 'REMOVE']) {
            choices.push({ label: `${style === 'lcfc' ? 'LCFC' : 'Project'}: ${action}`, style, action });
        }
    }
    choices.push({ label: '$(gear) Settings', description: 'Configure your name, counter and LCFC comment content' });
    const choice = await vscode.window.showQuickPick(choices, { title: 'Comment Assistant', placeHolder: 'Wrap selected lines (or the current line)' });
    if (!choice)
        return;
    if (!choice.style || !choice.action) {
        await vscode.commands.executeCommand('biosBuddy.configureComments');
        return;
    }
    if (!editor || !document || !selection) {
        void vscode.window.showInformationMessage('Open a text file and select the lines to wrap first.');
        return;
    }
    if (editor.selections.length !== 1) {
        void vscode.window.showInformationMessage('Select one continuous block of lines to wrap.');
        return;
    }
    const cfg = vscode.workspace.getConfiguration('biosBuddy', document.uri);
    const name = cfg.get('commentProjectName', '').trim();
    const counter = cfg.get('commentProjectCounter', 1);
    if (choice.style === 'project' && !name) {
        const button = await vscode.window.showInformationMessage('Please configure your name and counter in Settings first.', 'Open Settings');
        if (button)
            await openCommentSettings();
        return;
    }
    const content = cfg.get(`commentLcfc${choice.action[0]}${choice.action.slice(1).toLowerCase()}`, `${choice.action} LCFC Customize for NEC`);
    const pair = (0, commentCore_1.commentPair)(choice.style, choice.action, content, name, counter, new Date());
    // Do not apply an old selection after the document changes while a prompt is open.
    if (document.isClosed || document.version !== version) {
        void vscode.window.showWarningMessage('The document changed. Select the lines again and retry.');
        return;
    }
    const start = selection.start.line;
    const end = (0, commentCore_1.lastSelectedLine)(start, selection.end.line, selection.end.character);
    const range = new vscode.Range(start, 0, end, document.lineAt(end).text.length);
    const indent = document.lineAt(start).text.match(/^[\t ]*/)[0];
    const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    await editor.edit(edit => edit.replace(range, (0, commentCore_1.wrapComment)(document.getText(range), pair, indent, eol)));
}
//# sourceMappingURL=commentAssistant.js.map