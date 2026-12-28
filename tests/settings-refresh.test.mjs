import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

// Bundle the actual plugin and CM extensions with only Obsidian's unavailable
// runtime mocked. No note or plugin settings are read from a vault.
const result = await build({
  entryPoints: ['src/main.ts'], bundle: true, write: false, format: 'esm', platform: 'node',
  plugins: [{
    name: 'mock-obsidian',
    setup(builder) {
      builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'host', namespace: 'mock' }));
      builder.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
        contents: 'export class Plugin {} export class PluginSettingTab {} export class Setting {} export class MarkdownView {} export class Notice {} export function setIcon() {}',
      }));
    },
  }],
});
const { default: DecoratorPlugin } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));

test('refresh uses a single registered extension array and coalesces updates without changing note content', () => {
  const previousWindow = globalThis.window;
  const timers = new Map();
  let nextTimer = 0;
  globalThis.window = {
    setTimeout(callback) { const id = ++nextTimer; timers.set(id, callback); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  const plugin = new DecoratorPlugin();
  const registrations = [];
  let reconfigures = 0;
  try {
    plugin.settings = { displayTaskNumber: 3, enableTaskFade: true };
    plugin.registerEditorExtension = extension => registrations.push(extension);
    plugin.app = { workspace: {
      updateOptions() { reconfigures++; },
      iterateAllLeaves() { assert.fail('refresh must not obtain or rewrite editor content'); },
    } };
    plugin.loadTaskMarkerExtension();
    const array = registrations[0];
    const original = array[0];
    for (const displayTaskNumber of [4, 5, 6]) {
      plugin.settings = { displayTaskNumber, enableTaskFade: false };
      plugin.reloadTaskMarkerExtension();
    }
    assert.equal(timers.size, 1);
    assert.equal(reconfigures, 0);
    assert.equal(array[0], original);
    const [id, callback] = timers.entries().next().value;
    timers.delete(id);
    callback();
    assert.equal(registrations.length, 1);
    assert.equal(array.length, 1);
    assert.notEqual(array[0], original);
    assert.equal(reconfigures, 1);
    assert.deepEqual(plugin.sharedSettings.current, { displayTaskNumber: 6, enableTaskFade: false });

    plugin.reloadTaskMarkerExtension();
    assert.equal(timers.size, 1);
    plugin.onunload();
    assert.equal(timers.size, 0);
    // A save may complete after unload; do not schedule a refresh on a dead plugin.
    plugin.reloadTaskMarkerExtension();
    assert.equal(timers.size, 0);
    assert.equal(reconfigures, 1);
  } finally {
    plugin.onunload();
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test('serialized field saves commit only successful snapshots and never persist a failed draft indirectly', async () => {
  const previousWindow = globalThis.window;
  const timers = new Map();
  let nextTimer = 0;
  globalThis.window = {
    setTimeout(callback) { const id = ++nextTimer; timers.set(id, callback); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  const plugin = new DecoratorPlugin();
  let disk = { displayTaskNumber: 3, enableTaskFade: true };
  const writes = [];
  const settle = () => new Promise(resolve => setImmediate(resolve));
  plugin.loadData = async () => ({ ...disk });
  plugin.saveData = snapshot => new Promise((resolve, reject) => {
    writes.push({ snapshot, success() { disk = { ...snapshot }; resolve(); }, failure() { reject(new Error('disk full')); } });
  });
  plugin.registerEditorExtension = () => {};
  plugin.app = { workspace: { updateOptions() {} } };
  try {
    await plugin.loadSettings();
    plugin.loadTaskMarkerExtension();
    const failedCount = plugin.saveSettings({ displayTaskNumber: 10 });
    const rejected = assert.rejects(failedCount, /disk full/);
    const toggle = plugin.saveSettings({ enableTaskFade: false });
    await settle();
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].snapshot, { displayTaskNumber: 10, enableTaskFade: true });
    assert.deepEqual(plugin.settings, disk);
    assert.deepEqual(plugin.sharedSettings.current, disk);
    writes[0].failure();
    await rejected;
    await settle();
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[1].snapshot, { displayTaskNumber: 3, enableTaskFade: false });
    assert.equal(timers.size, 0);
    writes[1].success();
    await toggle;
    assert.deepEqual(plugin.sharedSettings.current, disk);
    assert.deepEqual(plugin.settings, { displayTaskNumber: 3, enableTaskFade: false });
    const retry = plugin.saveSettings({ displayTaskNumber: 10 });
    const firstCommand = plugin.toggleTaskFade();
    const secondCommand = plugin.toggleTaskFade();
    await settle();
    assert.equal(writes.length, 3);
    assert.deepEqual(writes[2].snapshot, { displayTaskNumber: 10, enableTaskFade: false });
    writes[2].success();
    await retry;
    await settle();
    assert.deepEqual(writes[3].snapshot, { displayTaskNumber: 10, enableTaskFade: true });
    writes[3].success();
    await firstCommand;
    await settle();
    assert.deepEqual(writes[4].snapshot, { displayTaskNumber: 10, enableTaskFade: false });
    writes[4].success();
    await secondCommand;
    assert.deepEqual(plugin.settings, disk);
    assert.deepEqual(plugin.sharedSettings.current, disk);
    assert.equal(timers.size, 1);
    const reopened = new DecoratorPlugin();
    reopened.loadData = plugin.loadData;
    await reopened.loadSettings();
    assert.deepEqual(reopened.settings, disk);
  } finally {
    plugin.onunload();
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});
