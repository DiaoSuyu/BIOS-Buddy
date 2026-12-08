const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const core = require('../out/commentCore');

test('all six marker pairs use matching actions and exact syntax', () => {
    const date = new Date(2026, 11, 2);
    for (const action of ['ADD', 'MODIFY', 'REMOVE']) {
        assert.deepEqual(core.commentPair('lcfc', action, `${action} LCFC Customize for NEC`, '', 1, date),
            [`//>> ${action} LCFC Customize for NEC`, `//<< ${action} LCFC Customize for NEC`]);
        assert.deepEqual(core.commentPair('project', action, '', 'NAME', 42, date),
            [`//[-start-20261202-NAME000042-${action.toLowerCase()}]//`, `//[-end-20261202-NAME000042-${action.toLowerCase()}]//`]);
    }
});

test('custom content, local calendar date, zero counter and Unicode name', () => {
    assert.deepEqual(core.commentPair('lcfc', 'ADD', 'Custom text', '', 0, new Date()), ['//>> Custom text', '//<< Custom text']);
    assert.equal(core.projectDate(new Date(2027, 0, 3)), '20270103');
    assert.match(core.commentPair('project', 'ADD', '', '张三', 0, new Date())[0], /-张三000000-add/);
    for (const counter of [-1, 1.5, NaN, Number.MAX_SAFE_INTEGER]) {
        assert.throws(() => core.commentPair('project', 'ADD', '', 'NAME', counter, new Date()));
    }
    assert.throws(() => core.commentPair('lcfc', 'ADD', 'bad\ntext', '', 0, new Date()));
});

test('selection bounds exclude next line at column zero; wrapping preserves bytes and EOL', () => {
    assert.equal(core.lastSelectedLine(1, 3, 0), 2);
    assert.equal(core.lastSelectedLine(3, 3, 0), 3);
    assert.equal(core.lastSelectedLine(1, 3, 2), 3);
    assert.equal(core.wrapComment('\tfoo();\r\n\tbar();', ['START', 'END'], '\t', '\r\n'),
        '\tSTART\r\n\tfoo();\r\n\tbar();\r\n\tEND');
    assert.equal(core.wrapComment('last line', ['START', 'END'], '', '\n'), 'START\nlast line\nEND');
    assert.equal(core.wrapComment('', ['START', 'END'], '', '\n'), 'START\n\nEND');
});

test('manifest exposes commands, settings and a settings gear; patterns accept defaults', () => {
    const manifest = require('../package.json');
    for (const id of ['biosBuddy.commentAssistant', 'biosBuddy.configureComments']) {
        assert.ok(manifest.contributes.commands.some(command => command.command === id));
    }
    const properties = manifest.contributes.configuration.properties;
    for (const action of ['Add', 'Modify', 'Remove']) {
        const setting = properties[`biosBuddy.commentLcfc${action}`];
        assert.ok(new RegExp(setting.pattern).test(setting.default));
        assert.equal(new RegExp(setting.pattern).test('bad\ntext'), false);
    }
    assert.ok(manifest.contributes.menus['view/item/context'].some(item =>
        item.command === 'biosBuddy.configureComments' && item.when.includes('actionCommentTool')));
});

function harness(options = {}) {
    const commands = {};
    const updates = [];
    const replacements = [];
    const notices = [];
    const executed = [];
    let inputCalls = 0;
    const values = { commentProjectName: 'DSY', commentProjectCounter: 7, ...options.values };
    const lines = ['  first();', '  second();', 'untouched();'];
    const document = { uri: {}, version: 1, eol: 2, isClosed: false,
        lineAt: line => ({ text: lines[line] }),
        getText: range => lines.slice(range.start.line, range.end.line + 1).join('\r\n') };
    const editor = { document, selection: { start: { line: 0, character: 2 }, end: { line: 2, character: 0 } },
        selections: [1], edit: async fn => { if (options.editFails) return false;
            fn({ replace: (range, text) => replacements.push({ range, text }) }); document.version++; return true; } };
    const vscode = {
        ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 }, EndOfLine: { CRLF: 2 },
        Range: class { constructor(sl, sc, el, ec) { this.start = { line: sl, character: sc }; this.end = { line: el, character: ec }; } },
        workspace: { getConfiguration: () => ({
            get: (key, fallback) => values[key] ?? fallback,
            inspect: () => options.workspace ? { workspaceValue: 7 } : {},
            update: async (key, value, target) => { updates.push({ key, value, target }); values[key] = value; },
        }) },
        commands: { registerCommand: (name, callback) => { commands[name] = callback; return { dispose() {} }; },
            executeCommand: async (...args) => { executed.push(args); } },
        window: { activeTextEditor: editor,
            showQuickPick: async () => { if (options.stale) document.version++; return options.cancel ? undefined : { style: options.style || 'project', action: 'ADD' }; },
            showInputBox: async () => { inputCalls++; return 'NEW'; },
            showErrorMessage: message => notices.push(message), showInformationMessage: async (message, ...buttons) => {
                notices.push({ message, buttons }); return options.openSettings ? buttons[0] : undefined;
            },
            showWarningMessage: message => notices.push(message) },
    };
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(require.resolve('../out/commentAssistant'), 'utf8'), {
        module, exports: module.exports, require: id => id === 'vscode' ? vscode : core,
    });
    module.exports.registerCommentAssistant({ subscriptions: [] });
    return { run: commands['biosBuddy.commentAssistant'], configure: commands['biosBuddy.configureComments'], replacements, updates, values, notices, executed,
        inputCalls: () => inputCalls };
}

test('project insertion preserves the saved counter until manually changed', async () => {
    const h = harness({ workspace: true });
    await h.run();
    assert.match(h.replacements[0].text, /-DSY000007-add\]\/\/\r\n  first\(\);\r\n  second\(\);\r\n/);
    assert.equal(h.replacements[0].range.end.line, 1);
    assert.deepEqual(h.updates, []);
    await h.run();
    assert.match(h.replacements[1].text, /-DSY000007-add/);
    assert.equal(h.values.commentProjectCounter, 7);
    h.values.commentProjectCounter = 42;
    await h.run();
    assert.match(h.replacements[2].text, /-DSY000042-add/);
    assert.equal(h.values.commentProjectCounter, 42);
    assert.deepEqual(h.updates, []);
    const reopened = harness({ values: { ...h.values } });
    await reopened.run();
    assert.match(reopened.replacements[0].text, /-DSY000042-add/);
});

test('unconfigured project prompts to configure settings without input or editing', async () => {
    const h = harness({ values: { commentProjectName: '' } });
    await h.run();
    assert.equal(h.inputCalls(), 0);
    assert.equal(h.replacements.length, 0);
    assert.equal(h.updates.length, 0);
    assert.equal(h.notices[0].message, 'Please configure your name and counter in Settings first.');
});

test('settings button and command target exactly the five Comment Assistant settings', async () => {
    const h = harness({ values: { commentProjectName: '' }, openSettings: true });
    await h.run();
    const ids = ['commentProjectName', 'commentProjectCounter', 'commentLcfcAdd', 'commentLcfcModify', 'commentLcfcRemove'];
    const expected = ['workbench.action.openSettings', ids.map(id => `@id:biosBuddy.${id}`).join(' ')];
    assert.deepEqual(h.executed[0], expected);
    await h.configure();
    assert.deepEqual(h.executed[1], expected);
    const properties = require('../package.json').contributes.configuration.properties;
    for (const id of ids) assert.ok(properties[`biosBuddy.${id}`]);
});

test('Comment Assistant UI and manifest contain only English text', () => {
    const han = /\p{Script=Han}/u;
    assert.equal(han.test(fs.readFileSync(require.resolve('../src/commentAssistant.ts'), 'utf8')), false);
    assert.equal(han.test(JSON.stringify(require('../package.json'))), false);
});

test('LCFC uses editable content without consuming project counter', async () => {
    const h = harness({ style: 'lcfc', values: { commentLcfcAdd: 'ADD Custom' } });
    await h.run();
    assert.equal(h.replacements[0].text, '  //>> ADD Custom\r\n  first();\r\n  second();\r\n  //<< ADD Custom');
    assert.equal(h.updates.length, 0);
});

for (const options of [{ cancel: true }, { stale: true }, { editFails: true }]) {
    test(`cancelled, stale or rejected edits do not consume counters: ${JSON.stringify(options)}`, async () => {
        const h = harness(options);
        await h.run();
        assert.equal(h.replacements.length, 0);
        assert.equal(h.updates.length, 0);
    });
}
