export interface DecoratorPluginSettings {
	displayTaskNumber: number;
	enableTaskFade: boolean;
}

export const DEFAULT_SETTINGS: DecoratorPluginSettings = {
	displayTaskNumber: 3,
	enableTaskFade: true,
};

/** A task count must be an exact, positive safe integer, not a parsed prefix. */
export function parseDisplayTaskNumber(input: string): number | null {
	const value = input.trim();
	if (!/^\d+$/.test(value)) return null;
	const number = Number(value);
	return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/** Old or malformed saved preferences must not disable the task counter accidentally. */
export function normalizeSettings(value: unknown): DecoratorPluginSettings {
	const stored = value && typeof value === 'object' ? value as Partial<DecoratorPluginSettings> : {};
	return {
		displayTaskNumber: typeof stored.displayTaskNumber === 'number'
			&& Number.isSafeInteger(stored.displayTaskNumber) && stored.displayTaskNumber > 0
			? stored.displayTaskNumber : DEFAULT_SETTINGS.displayTaskNumber,
		enableTaskFade: typeof stored.enableTaskFade === 'boolean'
			? stored.enableTaskFade : DEFAULT_SETTINGS.enableTaskFade,
	};
}
