import { App, Notice, PluginSettingTab, Setting } from 'obsidian';
import type DecoratorPlugin from './main';
import { parseDisplayTaskNumber } from './settings-values';

export { DEFAULT_SETTINGS, normalizeSettings } from './settings-values';
export type { DecoratorPluginSettings } from './settings-values';

export class DecorationSettingTab extends PluginSettingTab {
	plugin: DecoratorPlugin;
	private syncCommittedControls: (() => void)[] = [];

	constructor(app: App, plugin: DecoratorPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	refreshCommittedSettings(): void {
		this.syncCommittedControls.forEach(sync => sync());
	}

	hide(): void {
		this.syncCommittedControls = [];
	}

	display(): void {
		this.syncCommittedControls = [];
		const { containerEl } = this;
		containerEl.empty();

		new Setting(containerEl)
			.setName('Fade tasks beyond the limit')
			.setDesc('Dim tasks after the highlighted tasks. Faded tasks remain editable.')
			.addToggle(toggle => {
				let revision = 0;
				let pending = false;
				this.syncCommittedControls.push(() => {
					if (!pending) toggle.setValue(this.plugin.settings.enableTaskFade);
				});
				toggle.setValue(this.plugin.settings.enableTaskFade).onChange(async (value) => {
					const current = ++revision;
					pending = true;
					try {
						await this.plugin.saveSettings({ enableTaskFade: value });
					} catch {
						if (current !== revision) return;
						toggle.setValue(this.plugin.settings.enableTaskFade);
						new Notice('Could not save the task fade setting.');
					} finally {
						if (current === revision) {
							pending = false;
							toggle.setValue(this.plugin.settings.enableTaskFade);
						}
					}
				});
			});

		const countSetting = new Setting(containerEl)
			.setName('Tasks to emphasize per heading')
			.setDesc('Tasks beyond the limit are faded, not hidden. Press Enter or leave the field to apply.');

		countSetting.addText(text => {
			text.setPlaceholder('3').setValue(String(this.plugin.settings.displayTaskNumber));
			const input = text.inputEl;
			input.inputMode = 'numeric';
			input.setAttribute('aria-label', 'Tasks to emphasize per heading');
			const feedback = countSetting.descEl.createDiv();
			feedback.setAttribute('role', 'status');
			feedback.setAttribute('aria-live', 'polite');
			feedback.hidden = true;
			let failedCount: number | null = null;
			let pendingCount: number | null = null;
			let saveRevision = 0;
			let hasDraft = false;

			const validate = () => {
				const count = parseDisplayTaskNumber(input.value);
				input.setAttribute('aria-invalid', String(count === null));
				const message = count === null
					? `Enter a positive whole number. Still using ${this.plugin.settings.displayTaskNumber}.`
					: count === failedCount
						? 'The task limit could not be saved. Press Enter or leave the field to retry.'
						: count === pendingCount
							? 'Saving the task limit…'
							: '';
				feedback.hidden = message === '';
				feedback.textContent = message;
				return count;
			};

			this.syncCommittedControls.push(() => {
				if (!hasDraft && pendingCount === null) input.value = String(this.plugin.settings.displayTaskNumber);
				validate();
			});

			const commit = () => {
				const count = validate();
				if (count === null) return;
				input.value = String(count);
				// Pressing Enter and then leaving the field must not save twice.
				if (count === pendingCount) return;
				if (!hasDraft && pendingCount === null && count === this.plugin.settings.displayTaskNumber && count !== failedCount) {
					hasDraft = false;
					return;
				}
				hasDraft = true;
				failedCount = null;
				pendingCount = count;
				const revision = ++saveRevision;
				validate();
				void this.plugin.saveSettings({ displayTaskNumber: count }).then(() => {
					if (revision !== saveRevision) return;
					pendingCount = null;
					if (input.value === String(count)) hasDraft = false;
					validate();
				}).catch(() => {
					if (revision !== saveRevision) return;
					pendingCount = null;
					failedCount = count;
					validate();
					new Notice('Could not save the task limit.');
				});
			};

			input.addEventListener('input', () => { hasDraft = true; validate(); });
			input.addEventListener('blur', commit);
			input.addEventListener('keydown', (event) => {
				if (event.key === 'Enter' && !event.isComposing) {
					event.preventDefault();
					commit();
				}
			});
		});
	}
}
