import type { Action } from './types.ts';

/**
 * Which of the actions bound to one input a press fires. Pure; the app keeps the timers.
 */

/** Held this long, a press is a long one. UNVERIFIED against Star Citizen's own timing. */
export const LONG_MS = 400;
/** A second press within this of the first is a double tap. UNVERIFIED, as above. */
export const DOUBLE_MS = 300;

export interface Hit {
	action: Action;
	effect: string | undefined;
}

/** An action's context without the press the Star Citizen adapter adds: `guns · tap` → `guns`. */
export function screenOf({ context, press }: Action): string | undefined {
	if (!context || !press) return context;
	return context === press ? undefined : context.replace(` · ${press}`, '');
}

/**
 * The hits the game would read in flight: plain flight and the `live` contexts. An input
 * bound only on other screens still names its actions, so it can be tested, but only the
 * first screen's have their effect: no game reads two of them at once.
 */
export function onScreen<T extends Hit>(hits: T[], live: readonly string[]): T[] {
	const here = hits.filter(({ action }) => {
		const screen = screenOf(action);
		return screen === undefined || live.includes(screen);
	});
	if (here.length || !hits.length) return here;
	const first = screenOf(hits[0].action);
	return hits.map((h) => (screenOf(h.action) === first ? h : { ...h, effect: undefined }));
}

/** An input's hits by the press that fires them; `any` fire on every press. */
export function byPress(hits: Hit[]): Record<'any' | 'tap' | 'long' | 'double', Hit[]> {
	const of = (press: Action['press']) => hits.filter((h) => h.action.press === press);
	return { any: of(undefined), tap: of('tap'), long: of('long'), double: of('double') };
}
