import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OrbitalPreflight } from './app.svelte.ts';
import { resolveConfig } from './config.ts';
import { simById } from './sims/index.ts';
import type { InputId, SimId } from './types.ts';

const config = resolveConfig({ title: 't', description: 'd', siteName: 's', homeUrl: 'h' });
const hotas = readFileSync('tests/fixtures/hotas.binds', 'utf8');
const key = (code: string): InputId => ({ kind: 'key', code });
const button: InputId = { kind: 'button', deviceId: 'js1', button: 9 };

function open(sim: SimId) {
	const app = new OrbitalPreflight(config, {});
	if (sim === 'elite-dangerous') app.loadText(hotas, { kind: 'upload', fileName: 'hotas.binds' });
	else app.switchTo(sim);
	return app;
}

const PITCH: [SimId, string][] = [
	['elite-dangerous', 'PitchAxisRaw'],
	['star-citizen', 'spaceship_movement.v_pitch'],
	['x4', 'INPUT_RANGE_STEERING_PITCH']
];

describe('rebinding an axis action', () => {
	it.each(PITCH)('%s refuses keys, buttons and hats', (sim, actionId) => {
		const app = open(sim);
		const deviceId = 'js1';
		for (const input of [
			key('KeyP'),
			{ kind: 'button', deviceId, button: 3 },
			{ kind: 'hat', deviceId, hat: 1, dir: 'up' },
			{ kind: 'pad', deviceId: 'gp1', control: 'FaceDown' }
		] as InputId[]) {
			app.startCapture({ actionId, slot: 0 });
			app.hub.press(input);
			expect(app.cap?.cand).toBeNull();
			expect(app.capNotice).toContain('is an axis');
			app.hub.release(input);
		}
		expect(app.store.changes).toBe(0);
	});

	it.each(PITCH)('%s takes the whole of an axis pushed past halfway', (sim, actionId) => {
		const app = open(sim);
		const deviceId = sim === 'x4' ? 'joy2' : 'js1';
		app.startCapture({ actionId, slot: 0 });
		app.hub.press({ kind: 'axis', deviceId, axis: 'RZ', half: 'pos' });
		expect(app.capNotice).toBeNull();
		expect(app.cap?.cand).toEqual({ input: { kind: 'axis', deviceId, axis: 'RZ' } });
	});

	it('Star Citizen refuses a trigger, which it only names as a button', () => {
		const app = open('star-citizen');
		app.startCapture({ actionId: 'spaceship_movement.v_pitch', slot: 0 });
		app.hub.press({ kind: 'pad', deviceId: 'gp1', control: 'RTrigger', half: 'pos' });
		expect(app.cap?.cand).toBeNull();
		expect(app.capNotice).toContain('trigger');
	});
});

describe('Star Citizen actions with an axis curve that are pressed', () => {
	it.each(['spaceship_movement.v_space_brake', 'spaceship_view.v_view_yaw_left'])(
		'%s takes a key',
		(actionId) => {
			const app = open('star-citizen');
			app.startCapture({ actionId, slot: 0 });
			app.hub.press(key('KeyP'));
			app.settle('keep-both');
			const again = simById('star-citizen').parse!(app.store.exportFile('x')!.text);
			expect(again.bindings[actionId][0]).toEqual({ input: key('KeyP') });
		}
	);
});

describe('swapping in Star Citizen', () => {
	const EJECT = 'seat_general.v_eject';
	const MINING = 'seat_general.v_toggle_mining_mode';

	function clash() {
		const app = open('star-citizen');
		app.store.settle({ actionId: MINING, slot: 1 }, { kind: 'apply' }, { input: button });
		return app;
	}

	it('is refused when the other action would get two binds on one device', () => {
		const app = clash();
		const before = app.store.bindings;
		app.startCapture({ actionId: EJECT, slot: 0 });
		app.hub.press(button);
		expect(app.swapRefusal(app.cap!.target, app.cap!.cand)).toContain('one bind per device');
		app.settle('swap');
		expect(app.store.bindings).toBe(before);
		// The card stays up, so the pilot can still move it or keep both.
		expect(app.cap?.cand).toEqual({ input: button });
		app.settle('move');
		const text = app.store.exportFile('x')!.text;
		const again = simById('star-citizen').parse!(text);
		expect(again.bindings[MINING]).toEqual([{ input: key('KeyM') }, null]);
	});

	it('is refused from the full editor too', () => {
		const app = clash();
		const before = app.store.bindings;
		app.editor = true;
		app.startCapture({ actionId: EJECT, slot: 0 });
		app.hub.press(button);
		app.settlePending('swap');
		expect(app.store.bindings).toBe(before);
		expect(app.ed.pend).not.toBeNull();
	});

	it('goes through, and survives an export, when the device is free', () => {
		const app = clash();
		app.startCapture({ actionId: EJECT, slot: 0 });
		app.hub.press(key('KeyM'));
		expect(app.swapRefusal(app.cap!.target, app.cap!.cand)).toBeNull();
		const holder = app.holderOf(app.cap!.target, app.cap!.cand)!.actionId;
		app.settle('swap');
		const again = simById('star-citizen').parse!(app.store.exportFile('x')!.text);
		expect(again.bindings[EJECT]).toEqual(app.store.bindings[EJECT]);
		expect(again.bindings[holder]).toEqual(app.store.bindings[holder]);
	});
});

describe('a gamepad the Star Citizen layout does not name', () => {
	it('binds as the gamepad, never as a joystick', () => {
		const app = open('star-citizen');
		const deviceId = app.hub.newDeviceId!('045e', '028e', true)!;
		app.startCapture({ actionId: 'seat_general.v_eject', slot: 1 });
		app.hub.press({ kind: 'pad', deviceId, control: 'FaceDown' });
		app.settle('apply');
		const text = app.store.exportFile('x')!.text;
		expect(text).toContain('<rebind input="gp1_a"/>');
		expect(text).not.toMatch(/js\d+_a"|<options/);
	});

	it('leaves sticks as new joysticks', () => {
		const app = open('star-citizen');
		expect(app.hub.newDeviceId!('231d', '0200', false)).toBe('js:231d0200');
	});
});
