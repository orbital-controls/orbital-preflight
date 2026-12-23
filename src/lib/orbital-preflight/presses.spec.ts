import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrbitalPreflight } from './app.svelte.ts';
import { resolveConfig } from './config.ts';
import { DOUBLE_MS, LONG_MS, screenOf } from './presses.ts';
import type { InputId, Mode, SimId } from './types.ts';

const config = resolveConfig({ title: 't', description: 'd', siteName: 's', homeUrl: 'h' });
const hotas = readFileSync('tests/fixtures/hotas.binds', 'utf8');
const key = (code: string): InputId => ({ kind: 'key', code });
const LMB: InputId = { kind: 'mouse', button: 0 };
const RMB: InputId = { kind: 'mouse', button: 2 };

function open(sim: SimId, mode: Mode = 'ship') {
	const app = new OrbitalPreflight(config, {});
	if (sim === 'elite-dangerous') app.loadText(hotas, { kind: 'upload', fileName: 'hotas.binds' });
	else app.switchTo(sim);
	app.setMode(mode);
	app.hub.subscribe((event) => app.onInput(event));
	return app;
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('screens', () => {
	it('Star Citizen’s left mouse fires the guns in flight, the drive in quantum mode', () => {
		const app = open('star-citizen');
		app.flight = { ...app.flight, hp: true };
		app.hub.press(LMB);
		// The game files Request jump, a tap on the same button, under flight.
		expect(app.lastActs).toEqual([
			'spaceship_weapons.v_weapon_preset_attack',
			'spaceship_movement.v_toggle_jump_request'
		]);
		expect(app.flight.fireT).toBeGreaterThan(0);
		expect(app.flight.fire2T).toBe(0);
		app.hub.release(LMB);

		app.flight = { ...app.flight, sc: true, fireT: 0 };
		app.hub.press(LMB);
		vi.advanceTimersByTime(LONG_MS);
		expect(app.lastActs).toEqual(['spaceship_quantum.v_toggle_qdrive_engagement']);
		expect(app.flight.msg).toContain('FSD charging');
		expect(app.flight.fireT).toBe(0);
	});

	it.each(['elite-dangerous', 'star-citizen', 'x4'] as SimId[])(
		'%s never runs effects from two screens on one press',
		(sim) => {
			const app = open(sim);
			const mixed: string[] = [];
			for (const mode of app.modes) {
				app.setMode(mode);
				for (const action of app.liveActions) {
					for (const slot of app.store.bindings[action.id] ?? []) {
						if (!slot) continue;
						const hits = app.matching(slot.input).filter((h) => h.effect);
						// The guns fire along with plain flight.
						const screens = hits
							.map((h) => screenOf(h.action))
							.map((c) => (c === 'guns' ? undefined : c));
						if (new Set(screens).size > 1) mixed.push(action.id);
					}
				}
			}
			expect(mixed).toEqual([]);
		}
	);

	it('an input bound only on another screen still names its action', () => {
		const app = open('elite-dangerous');
		const menu = app.store.actionsIn('ship').find((a) => a.id === 'UI_Select')!;
		app.store.set(menu.id, [{ input: key('F9') }, null]);
		app.hub.press(key('F9'));
		expect(app.lastActs).toEqual([menu.id]);
	});
});

describe('tap, long press and double tap', () => {
	it('R reloads on a tap and holsters when held', () => {
		const app = open('star-citizen', 'foot');
		app.flight = { ...app.flight, ammo: 1 };
		app.hub.press(key('KeyR'));
		expect(app.flight.reloadT).toBe(0);
		app.hub.release(key('KeyR'));
		expect(app.flight.reloadT).toBeGreaterThan(0);
		vi.advanceTimersByTime(LONG_MS * 2);
		expect(app.flight.holster).toBe(false);

		app.flight = { ...app.flight, reloadT: 0 };
		app.hub.press(key('KeyR'));
		vi.advanceTimersByTime(LONG_MS);
		expect(app.flight.holster).toBe(true);
		app.hub.release(key('KeyR'));
		expect(app.flight.reloadT).toBe(0);
	});

	it('a long press alone on its key fires at once', () => {
		const app = open('star-citizen');
		app.hub.press(key('KeyB'));
		expect(app.flight.hp).toBe(true);
	});

	it('a double tap needs its second press in time', () => {
		const app = open('star-citizen', 'foot');
		const dodge = 'player.melee_dodgeLeft';
		const tap = () => {
			app.hub.press(key('KeyA'));
			app.hub.release(key('KeyA'));
			return app.lastActs;
		};
		expect(tap()).not.toContain(dodge);
		vi.advanceTimersByTime(DOUBLE_MS + 50);
		expect(tap()).not.toContain(dodge);
		vi.advanceTimersByTime(DOUBLE_MS - 50);
		expect(tap()).toContain(dodge);
	});

	it('a press waiting to be long is dropped when a rebind starts', () => {
		const app = open('star-citizen', 'foot');
		app.hub.press(key('KeyR'));
		app.startCapture({ actionId: 'player.jump', slot: 0 });
		vi.advanceTimersByTime(LONG_MS * 2);
		expect(app.flight.holster).toBe(false);
	});
});

describe('hold binds', () => {
	it('ToggleOn 0 aims only while held; ToggleOn 1 stays', () => {
		const app = open('elite-dangerous', 'foot');
		expect(app.actionById('HumanoidZoomButton')?.hold).toBe(true);
		app.hub.press(RMB);
		expect(app.flight.aim).toBe(true);
		app.hub.release(RMB);
		expect(app.flight.aim).toBe(false);

		const crouch = app.store.bindings.HumanoidCrouchButton[0]!.input;
		expect(app.actionById('HumanoidCrouchButton')?.hold).toBeUndefined();
		app.hub.press(crouch);
		app.hub.release(crouch);
		expect(app.flight.crouch).toBe(true);
	});

	it('lets go with a drawer open, and when a rebind starts', () => {
		const app = open('elite-dangerous', 'foot');
		app.hub.press(RMB);
		app.openDrawer('load');
		app.hub.release(RMB);
		expect(app.flight.aim).toBe(false);
		app.closeDrawer();
		app.hub.press(RMB);
		app.startCapture({ actionId: 'HumanoidJumpButton', slot: 0 });
		expect(app.flight.aim).toBe(false);
	});
});

describe('the throttle axis', () => {
	const LEVER = 'T16000MTHROTTLE:Z';
	function move(app: OrbitalPreflight, axis: string, value: number) {
		app.hub.axes.set(axis, value);
		app.followThrottle(axis);
	}

	it('follows its lever, and leaves the keys alone when another axis moves', () => {
		const app = open('elite-dangerous');
		move(app, LEVER, 1);
		expect(app.flight.thr).toBe(0);
		app.flight = { ...app.flight, thr: 0.6 };
		move(app, 'T16000M:X', 0.4);
		expect(app.flight.thr).toBe(0.6);
		move(app, LEVER, -1);
		expect(app.flight.thr).toBe(1);
	});

	it('is ignored while listening, with a drawer open and on a map', () => {
		const app = open('elite-dangerous');
		move(app, LEVER, 1);
		app.startCapture({ actionId: 'ThrottleAxis', slot: 0 });
		move(app, LEVER, -1);
		app.cancelCapture();
		app.openDrawer('devices');
		move(app, LEVER, -1);
		app.closeDrawer();
		app.galaxy = { ...app.galaxy, open: true };
		move(app, LEVER, -1);
		expect(app.flight.thr).toBe(0);
	});

	it('a gamepad stick is stopped at its middle and full ahead pushed forward', () => {
		const app = open('star-citizen');
		move(app, 'gp1:LStickY', 0);
		expect(app.flight.thr).toBe(0);
		move(app, 'gp1:LStickY', -1);
		expect(app.flight.thr).toBe(1);
		app.setMode('srv');
		app.store.set('vehicle_driver.v_move', [
			{ input: { kind: 'pad', deviceId: 'gp1', control: 'LStickY' } },
			null
		]);
		app.hub.axes.set('gp1:LStickY', 0);
		expect(app.analog.drive).toBe(0);
	});
});
