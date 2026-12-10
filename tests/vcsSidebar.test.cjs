const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

test('sidebar renders while repository detection is pending and ignores outdated results', async () => {
    const probes = [];
    const vscode = {
        EventEmitter: class { fire() {} },
        commands: { executeCommand() {} },
    };
    const originalLoad = Module._load;
    Module._load = function (id, ...args) {
        if (id === 'vscode') return vscode;
        if (id === './vcsOps') return {
            vcsWorkingDirFor: tool => new Promise(resolve => probes.push({ tool, resolve })),
        };
        return originalLoad.call(this, id, ...args);
    };
    let BiosPanelProvider;
    try { ({ BiosPanelProvider } = require('../out/extension')); }
    finally { Module._load = originalLoad; }

    const sidebar = new BiosPanelProvider({});
    const visible = () => sidebar.getChildren().map(group => group.id);
    const baseGroups = ['version', 'actions', 'tools'];
    assert.deepEqual(visible(), baseGroups);
    assert.equal(probes.length, 0);

    const oldScan = sidebar.refreshVcsGroups();
    assert.deepEqual(visible(), baseGroups);
    const newScan = sidebar.refreshVcsGroups();
    assert.deepEqual(probes.map(({ tool }) => tool), ['git', 'svn', 'git', 'svn']);
    probes[2].resolve(null);
    probes[3].resolve(null);
    await newScan;
    probes[0].resolve('C:/OldGitWorkspace');
    probes[1].resolve(null);
    await oldScan;
    assert.deepEqual(visible(), baseGroups);

    const gitScan = sidebar.refreshVcsGroups();
    probes[4].resolve('C:/GitWorkspace');
    probes[5].resolve(null);
    await gitScan;
    assert.deepEqual(visible(), ['version', 'actions', 'gitops', 'tools']);
});
