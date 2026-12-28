import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

// Bundle the real settings tab with a tiny mocked Obsidian host. No vault,
// installed plugin, browser API or external service is used by this test.
const { outputFiles } = await build({
	entryPoints: ['src/settings.ts'],
	bundle: true,
	write: false,
	format: 'esm',
	platform: 'node',
	plugins: [{
		name: 'obsidian-settings-fixture',
		setup(builder) {
			builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'obsidian', namespace: 'fixture' }));
			builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
				contents: `
					class Element extends EventTarget {
						value = ''; attributes = new Map(); children = []; hidden = false; textContent = '';
						createDiv() { const child = new Element(); this.children.push(child); return child; }
						setAttribute(name, value) { this.attributes.set(name, value); }
						empty() { this.children = []; }
					}
					export class PluginSettingTab { constructor(app) { this.containerEl = app.containerEl; } }
					export class Notice { constructor(message) { globalThis.testNotices.push(message); } }
					export class Setting {
						constructor(container) { container.children.push(this); this.descEl = new Element(); }
						setName(name) { this.name = name; return this; }
						setDesc(desc) { this.desc = desc; return this; }
						addToggle(callback) {
							this.toggle = {
								setValue(value) { this.value = value; return this; },
								onChange(callback) { this.change = callback; return this; },
							};
							callback(this.toggle); return this;
						}
						addText(callback) {
							this.input = new Element();
							const text = {
								inputEl: this.input,
								setPlaceholder() { return this; },
								setValue(value) { this.inputEl.value = value; return this; },
							};
							callback(text); return this;
						}
					}
				`,
			}));
		},
	}],
});
const { DecorationSettingTab, normalizeSettings } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));

function fixture() {
	globalThis.testNotices = [];
	const containerEl = { children: [], empty() { this.children = []; } };
	const plugin = {
		settings: { displayTaskNumber: 3, enableTaskFade: true },
		saves: [],
		reloads: 0,
		async saveSettings(patch) {
			const next = { ...this.settings, ...patch };
			if (next.displayTaskNumber === this.settings.displayTaskNumber && next.enableTaskFade === this.settings.enableTaskFade) return;
			this.settings = next; this.saves.push({ ...this.settings }); this.reloads++;
			this.tab.refreshCommittedSettings();
		},
		reloadTaskMarkerExtension() { this.reloads++; },
	};
	const tab = new DecorationSettingTab({ containerEl }, plugin);
	plugin.tab = tab;
	tab.display();
	const [fade, count] = containerEl.children;
	return { plugin, tab, containerEl, fade, count, input: count.input, feedback: count.descEl.children[0] };
}
function type(input, value) {
	input.value = value;
	input.dispatchEvent(new Event('input'));
}
function enter(input, isComposing = false) {
	const event = new Event('keydown', { cancelable: true });
	Object.defineProperties(event, { key: { value: 'Enter' }, isComposing: { value: isComposing } });
	input.dispatchEvent(event);
	return event;
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('count draft stays unapplied while typing, Enter/blur commits once', async () => {
	const { plugin, input, feedback, count } = fixture();
	assert.equal(count.name, 'Tasks to emphasize per heading');
	assert.equal(input.inputMode, 'numeric');
	type(input, '1');
	type(input, '12');
	assert.equal(plugin.settings.displayTaskNumber, 3);
	assert.equal(plugin.saves.length, 0);
	assert.equal(feedback.hidden, true);
	assert.equal(enter(input).defaultPrevented, true);
	input.dispatchEvent(new Event('blur'));
	await settle();
	assert.equal(plugin.settings.displayTaskNumber, 12);
	assert.equal(plugin.saves.length, 1);
	assert.equal(plugin.reloads, 1);
	type(input, '00012');
	input.dispatchEvent(new Event('blur'));
	assert.equal(input.value, '12');
	assert.equal(plugin.saves.length, 1);
});

test('invalid or partial input never saves, reports actual previous value, valid blur recovers', async () => {
	const { plugin, input, feedback } = fixture();
	for (const invalid of ['', 'abc', '3abc', '2.7', '0', '-3', '1e2', '9007199254740992']) {
		type(input, invalid);
		enter(input);
		input.dispatchEvent(new Event('blur'));
		assert.equal(input.attributes.get('aria-invalid'), 'true');
		assert.match(feedback.textContent, /Still using 3/);
		assert.equal(feedback.hidden, false);
		assert.equal(plugin.settings.displayTaskNumber, 3);
		assert.equal(plugin.saves.length, 0);
	}
	type(input, ' 5 ');
	assert.equal(input.attributes.get('aria-invalid'), 'false');
	assert.equal(feedback.hidden, true);
	input.dispatchEvent(new Event('blur'));
	await settle();
	assert.equal(input.value, '5');
	assert.equal(plugin.settings.displayTaskNumber, 5);
	assert.equal(plugin.saves.length, 1);
});

test('IME Enter does not commit; mobile-friendly blur commits without keyboard', async () => {
	const { plugin, input } = fixture();
	type(input, '9');
	assert.equal(enter(input, true).defaultPrevented, false);
	assert.equal(plugin.saves.length, 0);
	input.dispatchEvent(new Event('blur'));
	await settle();
	assert.equal(plugin.saves.length, 1);
	assert.equal(plugin.settings.displayTaskNumber, 9);
});

test('toggle retains task count and triggers save/refresh', async () => {
	const { plugin, fade } = fixture();
	await fade.toggle.change(false);
	assert.deepEqual(plugin.settings, { displayTaskNumber: 3, enableTaskFade: false });
	assert.equal(plugin.saves.length, 1);
	assert.equal(plugin.reloads, 1);
});

test('safe persisted settings preserve legitimate values and repair malformed ones', () => {
	assert.deepEqual(normalizeSettings(null), { displayTaskNumber: 3, enableTaskFade: true });
	assert.deepEqual(normalizeSettings({ displayTaskNumber: Number.MAX_SAFE_INTEGER, enableTaskFade: false }),
		{ displayTaskNumber: Number.MAX_SAFE_INTEGER, enableTaskFade: false });
	for (const invalid of [undefined, null, '4', 0, -1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
		assert.deepEqual(normalizeSettings({ displayTaskNumber: invalid, enableTaskFade: 'false' }),
			{ displayTaskNumber: 3, enableTaskFade: true });
	}
});

test('save rejection surfaces feedback rather than rejecting from the UI', async () => {
	const { plugin, input, fade, feedback } = fixture();
	plugin.saveSettings = async () => { throw new Error('test disk unavailable'); };
	type(input, '10');
	input.dispatchEvent(new Event('blur'));
	await settle();
	await fade.toggle.change(false);
	assert.deepEqual(globalThis.testNotices, ['Could not save the task limit.', 'Could not save the task fade setting.']);
	assert.equal(plugin.reloads, 0);
	assert.equal(feedback.hidden, false);
	assert.match(feedback.textContent, /retry/);
	assert.equal(input.value, '10');
	assert.equal(plugin.settings.displayTaskNumber, 3);
	assert.equal(plugin.settings.enableTaskFade, true);
	assert.equal(fade.toggle.value, true);
	plugin.saveSettings = async patch => { plugin.settings = { ...plugin.settings, ...patch }; plugin.saves.push({ ...plugin.settings }); plugin.reloads++; };
	enter(input);
	input.dispatchEvent(new Event('blur'));
	await settle();
	assert.equal(plugin.saves.length, 1);
	assert.equal(plugin.reloads, 1);
	assert.equal(feedback.hidden, true);
});


test('reopened controls reflect late committed values but do not overwrite a new draft', async () => {
	const { plugin, tab, containerEl, input } = fixture();
	let complete;
	plugin.saveSettings = patch => new Promise(resolve => {
		complete = () => {
			plugin.settings = { ...plugin.settings, ...patch };
			tab.refreshCommittedSettings();
			resolve();
		};
	});
	type(input, '10');
	enter(input);
	tab.hide();
	tab.display();
	const reopened = containerEl.children[1].input;
	assert.equal(reopened.value, '3');
	complete();
	await settle();
	assert.equal(reopened.value, '10');
	type(reopened, '12');
	plugin.settings = { ...plugin.settings, displayTaskNumber: 11, enableTaskFade: false };
	tab.refreshCommittedSettings();
	assert.equal(reopened.value, '12');
	assert.equal(containerEl.children[0].toggle.value, false);
});
