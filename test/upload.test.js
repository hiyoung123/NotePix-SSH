'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const Module = require('node:module');

const notices = [];
class TFile {
    constructor(name) {
        this.name = this.path = name;
        this.extension = name.split('.').pop();
    }
}
const obsidian = {
    Plugin: class {}, Modal: class {}, FuzzySuggestModal: class {}, PluginSettingTab: class {}, TFile,
    Notice: class { constructor(text) { notices.push(text); } setMessage() {} hide() {} },
    requestUrl() { throw new Error('Unexpected HTTP request'); }
};
const entry = require.resolve('../main');
const mod = new Module(entry);
mod.require = id => id === 'obsidian' ? obsidian : require(id);
mod._compile(fs.readFileSync(entry, 'utf8'), entry);
const Plugin = mod.exports;

async function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'NotePix test '));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const vault = path.join(dir, 'vault');
    fs.mkdirSync(vault);
    const plugin = new Plugin();
    plugin.loadData = async () => ({
        githubUser: 'test-user', repoName: 'pictures', branchName: 'master', repoVisibility: 'public',
        folderPath: 'img/文档 素材/', sshDirectory: path.join(dir, 'cache')
    });
    await plugin.loadSettings();
    const source = new TFile('note.md');
    const files = [new TFile('a.png'), new TFile('b.png')];
    let content = '![[a.png|120]]\n![[b.png]]';
    const deleted = [];
    const view = { file: source, editor: { getValue: () => content, setValue: text => { content = text; } } };
    plugin.app = {
        vault: {
            configDir: '.obsidian', adapter: { getBasePath: () => vault }, readBinary: async f => Buffer.from(f.name),
            delete: async file => deleted.push(file.name)
        },
        workspace: { getActiveViewOfType: () => view },
        metadataCache: { getFirstLinkpathDest: name => files.find(f => f.name === name) }
    };
    return { dir, plugin, view, source, files, deleted };
}

async function withGit(t) {
    const ctx = await fixture(t);
    const { plugin, dir } = ctx;
    plugin.settings.uploadMethod = 'ssh';
    const remote = path.join(dir, 'remote.git');
    const env = {
        GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
        GIT_ALLOW_PROTOCOL: 'file', GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1'
    };
    const previous = process.env;
    process.env = { ...previous, ...env };
    t.after(() => { process.env = previous; });
    const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'master', 'seed');
    fs.writeFileSync(path.join(dir, 'seed', 'README'), 'unrelated');
    git('-C', 'seed', 'add', 'README');
    git('-C', 'seed', 'commit', '-qm', 'initial');
    git('clone', '-q', '--bare', 'seed', remote);
    const auth = await plugin.getOperationAuth();
    assert.equal(auth.remote, 'git@github.com:test-user/pictures.git');
    auth.remote = remote;
    plugin.getOperationAuth = async () => auth;
    t.mock.method(global, 'fetch', async () => { throw new Error('Unexpected fetch'); });
    t.mock.method(obsidian, 'requestUrl');
    t.after(() => {
        assert.equal(global.fetch.mock.calls.length, 0);
        assert.equal(obsidian.requestUrl.mock.calls.length, 0);
    });
    return { ...ctx, remote, auth, inspect: (...args) => git('--git-dir', remote, ...args) };
}

test('SSH batch keeps captions, lists and deletes only managed images, without API calls', async t => {
    const { plugin, view, auth, inspect, source } = await withGit(t);
    await plugin.uploadAllLocalImagesInNote(source);
    const text = view.editor.getValue();
    assert.match(text, /^!\[\|120\]\(https:\/\/raw\.githubusercontent\.com\/test-user\/pictures\/master\/img\/%E6%96%87%E6%A1%A3%20%E7%B4%A0%E6%9D%90\//);
    assert.equal(text.match(/https:/g).length, 2);
    const result = await plugin.listRepoImagesUnderFolders(auth);
    assert.equal(result.images.length, 2);
    const [first] = result.images;
    assert.equal(inspect('show', 'master:' + first.path), 'a.png');
    assert.equal((await plugin.deleteFileFromGitHub('other',first.repo,first.branch,first.path,auth)).ok, false);
    assert.equal((await plugin.deleteFileFromGitHub(first.owner,first.repo,first.branch,first.path,auth)).ok, true);
    assert.equal((await auth.list()).length, 1);
    assert.equal(inspect('show', 'master:README'), 'unrelated');
    await plugin.postProcessImages({querySelectorAll: () => []});
    assert.equal(await plugin.getRepoPrivacy(), 'public');
});

test('SSH rejected push leaves local image and reference intact, next push is isolated', async t => {
    const { plugin, files, remote, view, inspect, deleted } = await withGit(t);
    plugin.settings.deleteLocal = true;
    const hook = path.join(remote, 'hooks', 'pre-receive');
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    await plugin.handleImageUpload(files[0]);
    assert.match(view.editor.getValue(), /!\[\[a.png/);
    assert.deepEqual(deleted, []);
    assert.ok(notices.some(n => n.includes('Git push failed')), notices.join('\n'));
    fs.unlinkSync(hook);
    await plugin.handleImageUpload(files[1]);
    assert.deepEqual(deleted, ['b.png']);
    assert.match(view.editor.getValue(), /!\[\[a.png\|120\]\]\n!\[\]\(https:/);
    assert.equal(inspect('rev-list', '--count', 'master'), '2');
    assert.equal(inspect('ls-tree', '-r', '--name-only', 'master').split('\n').length, 2);
});

test('SSH serializes simultaneous uploads, prevents path escape and collisions, and retries safely', async t => {
    const { plugin, auth, inspect } = await withGit(t);
    const prefix = plugin.settings.folderPath;
    const upload = (name, value) => plugin.uploadImageData(prefix + name, Buffer.from(value), auth);
    await Promise.all([upload('1.png', '1'), upload('2.png', '2')]);
    await assert.rejects(upload('../other.png', '3'), /outside/);
    await assert.rejects(upload('1.png', 'different'), /already/);
    await upload('1.png', '1');
    assert.equal(inspect('rev-list','--count','master'), '3');
    assert.equal(inspect('show', 'master:' + prefix + '1.png'), '1');
    assert.equal(inspect('show', 'master:' + prefix + '2.png'), '2');
});

test('API is default, uploads original bytes, keeps private links, rejects HTML success pages', async t => {
    const { plugin, files, view, deleted } = await fixture(t);
    assert.equal(plugin.settings.uploadMethod, 'api');
    plugin.settings.repoVisibility = 'private';
    plugin.settings.useEncryption = false;
    plugin.settings.plainToken = 'mock';
    const fetch = t.mock.method(global, 'fetch', async () => Response.json({ content: { sha: 'mock-sha' } }));
    await plugin.handleImageUpload(files[1]);
    assert.match(view.editor.getValue(), /obsidian:\/\/notepix\/v2\/test-user\/pictures\/master\//);
    const [url, options] = fetch.mock.calls[0].arguments;
    assert.match(url, /^https:\/\/api.github.com\/repos\/test-user\/pictures\/contents\//);
    assert.equal(options.method, 'PUT');
    assert.equal(Buffer.from(JSON.parse(options.body).content, 'base64').toString(), 'b.png');
    fetch.mock.mockImplementation(async () => new Response('<html>blocked</html>'));
    plugin.settings.deleteLocal = true;
    await plugin.handleImageUpload(files[0]);
    assert.match(view.editor.getValue(), /!\[\[a.png/);
    assert.deepEqual(deleted, []);
});

test('managed cache rebuilds inside a Git vault without modifying its repository', async t => {
    const { plugin, auth, dir } = await withGit(t);
    const vault = plugin.app.vault.adapter.getBasePath();
    const git = (...args) => execFileSync('git', ['-C', vault, ...args], { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'notes');
    fs.writeFileSync(path.join(vault, '.gitignore'), '/.obsidian/plugins/notepix-ssh/cache/\n');
    git('add', '.gitignore');
    git('commit', '-qm', 'notes');
    const head = git('rev-parse', 'HEAD');
    await auth.change(plugin.settings.folderPath + 'new.png', Buffer.from('test'));
    assert.equal(auth.directory, fs.realpathSync(path.join(vault, '.obsidian/plugins/notepix-ssh/cache/pictures.git')));
    assert.equal(fs.existsSync(path.join(dir, 'cache')), false);
    fs.rmSync(auth.directory, { recursive: true });
    assert.equal((await auth.list())[0].path, plugin.settings.folderPath + 'new.png');
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.equal(git('status', '--porcelain'), '');
});

test('rejects cache symlink before writing outside the plugin', async t => {
    const { plugin, auth, dir } = await withGit(t);
    const pluginRoot = path.join(plugin.app.vault.adapter.getBasePath(), '.obsidian/plugins/notepix-ssh');
    fs.mkdirSync(pluginRoot, { recursive: true });
    fs.symlinkSync(dir, path.join(pluginRoot, 'cache'), 'dir');
    await assert.rejects(auth.prepare(), /Unsafe SSH cache/);
    assert.equal(fs.existsSync(path.join(dir, 'pictures.git')), false);
});

test('bulk retry skips local-only images but uploads the pending one and replaces its link', async t => {
    const { plugin, source, files, view, deleted, auth } = await withGit(t);
    plugin.settings.deleteLocal = true;
    files[0].path = '笔记附件/本地图片/子目录/a.png';
    files[1].path = '笔记附件/待传图片/b.png';
    await plugin.uploadAllLocalImagesInNote(source);
    assert.match(view.editor.getValue(), /^!\[\[a.png\|120\]\]\n!\[\]\(https:/);
    assert.deepEqual(deleted, ['b.png']);
    assert.equal((await auth.list()).length, 1);
});

test('image drops go to the pending folder, non-images keep native behavior', async t => {
    const { plugin, view } = await fixture(t);
    const created = [];
    const vault = plugin.app.vault;
    vault.createFolder = async () => {};
    vault.adapter.exists = async () => false;
    vault.createBinary = async path => {
        created.push(path);
        return { path, name: path.split('/').pop() };
    };
    view.file.basename = '工作笔记';
    view.editor.replaceSelection = () => {};
    const event = name => ({
        dataTransfer: { files: [{ name, arrayBuffer: async () => new ArrayBuffer(1) }] },
        preventDefault() { this.defaultPrevented = true; }
    });
    const pdf = event('a.pdf'), img = event('a.png');
    t.after(() => plugin.onunload());
    await plugin.handleDrop(pdf, view.editor);
    await plugin.handleDrop(img, view.editor);
    assert.ok(!pdf.defaultPrevented && img.defaultPrevented);
    assert.deepEqual(created, ['笔记附件/待传图片/工作笔记-1.png']);
});
