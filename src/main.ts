import { Notice, Plugin, setIcon } from 'obsidian';
import { normalizeSettings, DecoratorPluginSettings, DecorationSettingTab } from './settings';
import { createTaskMarkerPlugin } from './plugins/taskMarkerPlugin';

export default class DecoratorPlugin extends Plugin {
	settings: DecoratorPluginSettings;
	private readonly taskMarkerExtensions: ReturnType<typeof createTaskMarkerPlugin>[] = [];
	private refreshTimer: number | null = null;
	private disposed = false;
	private settingsTab: DecorationSettingTab | null = null;
	private saveQueue: Promise<void> = Promise.resolve();
	// 创建一个共享的设置对象，用于在扩展中引用
	public sharedSettings: { current: DecoratorPluginSettings } = { current: {} as DecoratorPluginSettings };
	// 状态栏项
	private statusBarItem: HTMLElement | null = null;

	async onload() {
		await this.loadSettings();

		// Register the line highlighter as a CodeMirror editor extension
		// this.registerEditorExtension([lineHighlighter]);
		// this.registerEditorExtension([emojiListPlugin]);
		this.loadTaskMarkerExtension();

		// This creates an icon in the left ribbon.
		// this.addRibbonIcon('dice', 'Sample', (evt: MouseEvent) => {
		// 	new Notice('This is a notice!');
		// });

		// 添加状态栏按钮来切换任务模糊效果
		this.statusBarItem = this.addStatusBarItem();
		this.updateStatusBarItem();

		// 添加点击事件
		this.statusBarItem.addEventListener('click', (evt: MouseEvent) => {
			evt.preventDefault();
			void this.toggleTaskFade();
		});

		// This adds a settings tab so the user can configure various aspects of the plugin
		this.settingsTab = new DecorationSettingTab(this.app, this);
		this.addSettingTab(this.settingsTab);

		// Add command to toggle task fade effect
		this.addCommand({
			id: 'toggle-task-fade',
			name: 'Toggle task fade effect',
			callback: () => this.toggleTaskFade(),
		});

		// 如果需要全局 DOM 事件监听，可以在这里添加
		// this.registerDomEvent(document, 'click', (evt: MouseEvent) => { ... });

		// When registering intervals, this function will automatically clear the interval when the plugin is disabled.
		// this.registerInterval(window.setInterval(() => console.log('setInterval'), 5 * 60 * 1000));

	}

	onunload() {
		this.disposed = true;
		this.settingsTab = null;
		if (this.refreshTimer !== null) {
			window.clearTimeout(this.refreshTimer);
			this.refreshTimer = null;
		}
	}

	async loadSettings() {
		this.settings = normalizeSettings(await this.loadData());
	}

	/** Merge one explicit update against the last successful save, in invocation order. */
	saveSettings(update: Partial<DecoratorPluginSettings> | ((previous: Readonly<DecoratorPluginSettings>) => Partial<DecoratorPluginSettings>)): Promise<void> {
		const change = typeof update === 'function' ? update : { ...update };
		const write = this.saveQueue.then(async () => {
			const next = normalizeSettings({ ...this.settings, ...(typeof change === 'function' ? change(this.settings) : change) });
			if (next.displayTaskNumber === this.settings.displayTaskNumber && next.enableTaskFade === this.settings.enableTaskFade) return;
			await this.saveData(next);
			this.settings = next;
			if (this.disposed) return;
			// Refresh errors are not disk-write failures: the settings are already saved.
			try {
				this.reloadTaskMarkerExtension();
				this.updateStatusBarItem();
				this.settingsTab?.refreshCommittedSettings();
			} catch (error) {
				console.error('Task Decorator settings saved, but refresh failed:', error);
			}
		});
		// A failed write must not block the next independent update or retry.
		this.saveQueue = write.catch(() => undefined);
		return write;
	}

	private async toggleTaskFade() {
		try {
			await this.saveSettings(previous => ({ enableTaskFade: !previous.enableTaskFade }));
		} catch {
			new Notice('Could not save the task fade setting.');
		}
	}

	loadTaskMarkerExtension() {
		this.disposed = false;
		this.sharedSettings.current = { ...this.settings };
		this.taskMarkerExtensions.splice(0, this.taskMarkerExtensions.length, createTaskMarkerPlugin(this.sharedSettings));
		// Obsidian retains the array so it can be reconfigured without touching note text.
		this.registerEditorExtension(this.taskMarkerExtensions);
	}

	reloadTaskMarkerExtension() {
		if (this.disposed) return;
		this.sharedSettings.current = { ...this.settings };
		if (this.refreshTimer !== null) window.clearTimeout(this.refreshTimer);
		// Coalesce rapid setting changes. updateOptions reconfigures all Markdown
		// editors, so do this once, without rewriting their documents or selections.
		this.refreshTimer = window.setTimeout(() => {
			this.refreshTimer = null;
			this.taskMarkerExtensions.splice(0, this.taskMarkerExtensions.length, createTaskMarkerPlugin(this.sharedSettings));
			this.app.workspace.updateOptions();
		}, 100);
	}

	updateStatusBarItem() {
		if (!this.statusBarItem) return;

		// 清空状态栏项
		this.statusBarItem.empty();

		// 添加 mod-clickable 类，使状态栏项可点击并正确显示 tooltip
		this.statusBarItem.addClass('mod-clickable');

		// 根据当前设置状态设置图标
		const iconEl = this.statusBarItem.createSpan();
		iconEl.addClass('status-bar-item-icon');

		// 设置 tooltip 显示在上方
		this.statusBarItem.setAttribute('data-tooltip-position', 'top');

		// 使用 Obsidian 内置的 Lucide 图标
		// eye 表示查看所有任务（禁用模糊），eye-off 表示启用模糊
		if (this.settings.enableTaskFade) {
			setIcon(iconEl, 'eye-off');
			this.statusBarItem.setAttribute('aria-label', 'Click to view all tasks');
		} else {
			setIcon(iconEl, 'eye');
			this.statusBarItem.setAttribute('aria-label', 'Click to fade tasks beyond limit');
		}
	}
}

// Modal 类可以在需要时添加
