import { reportBindsExport, reportBindsLoad } from './analytics/events.ts';
import { getContext, setContext } from 'svelte';
import { BindStore, download, type FileOrigin } from './binds.svelte.ts';
import {
	axisValueKey,
	findHolders,
	inputKey,
	sameInput,
	wholeAxis,
	type Resolution,
	type ShowFilter,
	type SlotRef
} from './bindings.ts';
import { firstVisit, presetFor, type ResolvedConfig } from './config.ts';
import {
	act,
	enterMode,
	initialFlight,
	setThrottle,
	SWITCHES,
	tick,
	TICK_MS,
	type FlightState
} from './flight.ts';
import {
	clearRoute,
	engage,
	initialGalaxy,
	isMapCamera,
	mapDrive,
	mapHome,
	mapSelect,
	plot,
	select,
	steer,
	targetNext,
	tickGalaxy,
	toggleMap,
	type GalaxyState,
	type GalaxyStep,
	type MapCamera
} from './galaxy.ts';
import {
	arriveIn,
	clearTarget,
	dropAt,
	selectBody,
	setView,
	steerSystem,
	systemHome,
	systemSelect,
	targetBody,
	tickSystem,
	toggleSystemMap,
	type SystemMapState,
	type SystemStep,
	type SystemView
} from './system.ts';
import { InputHub, type BrowserPad, type InputEvent } from './inputs/hub.svelte.ts';
import { deviceRoles } from './labels.ts';
import { withLocalActions } from './local-actions.ts';
import { byPress, DOUBLE_MS, LONG_MS, onScreen, type Hit } from './presses.ts';
import { analogAxes, asLever, type Analog } from './scene/analog.ts';
import { heldEffects, NO_HELD } from './scene/held.ts';
import { Session, Sessions } from './sessions.svelte.ts';
import { BindsFormatError, SIMS, SIMS_WITH_DEFAULTS, simById } from './sims/index.ts';
import type { SimAdapter } from './sims/index.ts';
import {
	MODE_NAMES,
	MODES,
	type Action,
	type Bind,
	type InputId,
	type Mode,
	type ParsedBinds,
	type SimId
} from './types.ts';

/** One game as the bay and the manifest list it. */
export interface GameRow {
	sim: SimAdapter;
	/** Loaded this visit (it has a session). */
	loaded: boolean;
	/** The game being bound now, loaded or waiting for its file. */
	current: boolean;
	changes: number;
	/** Its file, what it needs, or the pilot's preset waiting for it. */
	file: string;
	/** "Ship · SRV · On foot": from the file once loaded, else what the parser reads. */
	modeList: string;
	/** "3 unsaved", "No changes", "Not loaded", "Waiting for file", "Coming later". */
	status: string;
}

/** What the fly page and the editor read before any game is loaded. */
const EMPTY = new BindStore();

export interface Capture {
	target: SlotRef;
	/** The input pressed since listening started; pressing again replaces it. */
	cand: Bind | null;
}

/** The editor's clash card: the input was pressed, but another action holds it. */
export interface Pending {
	target: SlotRef;
	cand: Bind;
	holder: SlotRef;
}

export interface EditorView {
	sel: string | null;
	cat: string;
	filter: ShowFilter;
	q: string;
	pend: Pending | null;
}

/**
 * Everything the page shows that isn't the binds themselves: the games loaded this visit
 * and which is current, filters, the rebind card, drawers, the game manifest, the full
 * editor, the mock flight and the last input. One instance per page, shared through
 * context. `store` and `mode` are the current game's.
 */
export class OrbitalPreflight {
	readonly games = new Sessions();
	readonly hub = new InputHub();

	/** The current game's binds: an empty store while no game is loaded. */
	get store(): BindStore {
		return this.games.current?.store ?? EMPTY;
	}

	/** The current game's mode. */
	get mode(): Mode {
		return this.games.current?.mode ?? 'ship';
	}
	set mode(mode: Mode) {
		if (this.games.current) this.games.current.mode = mode;
	}

	/** The current game's modes, from its file. */
	modes = $derived(this.games.current?.modes ?? []);

	/** The game picked in the bay or the manifest; the config's sim before one is. */
	get sim(): SimId {
		return this.games.currentSim ?? this.config.sim;
	}

	/** A game is picked (loaded or waiting for its file): no bay. */
	chosen = $derived(this.games.currentSim !== null);

	/** The game manifest under "Binding for" is open. Bind inputs don't fire meanwhile. */
	manifest = $state(false);
	cat = $state('All');
	filter = $state<ShowFilter>('all');
	q = $state('');
	cap = $state.raw<Capture | null>(null);
	drawer = $state<'load' | 'devices' | null>(null);
	leaving = $state(false);
	editor = $state(false);
	ed = $state<EditorView>({ sel: null, cat: 'All', filter: 'all', q: '', pend: null });
	flight = $state.raw<FlightState>(initialFlight());
	/**
	 * The galaxy map: open or not, its camera, where the ship is and the plotted route.
	 * Part of the mock flight: it starts over when the flight does.
	 */
	galaxy = $state.raw<GalaxyState>(initialGalaxy());
	/**
	 * The system map: open or not, its view, and the body the ship is heading for in the
	 * system the galaxy map says it's in. Part of the mock flight, as the galaxy map is.
	 */
	systemMap = $state.raw<SystemMapState>(arriveIn(initialGalaxy().location));
	last = $state.raw<InputId | null>(null);
	/** Modifier keys held with `last`, so the toast says Shift+M rather than M. */
	lastMods = $state.raw<InputId[]>([]);
	lastActs = $state.raw<string[]>([]);
	loadError = $state<string | null>(null);
	/**
	 * WebGL couldn't start, or the 3D scene failed mid-flight: the viewport keeps the 2D
	 * placeholder for the rest of the visit, even when it remounts.
	 */
	sceneFailed = $state(false);

	/**
	 * Every device binds can name: the file's, then controllers plugged in that the file
	 * doesn't have yet (they join the export once something is bound to them).
	 */
	roles = $derived(
		deviceRoles([
			...(this.store.file?.parsed.devices ?? []),
			...this.hub.pads
				.filter((p) => p.pairedBy === 'new' && p.deviceId)
				.filter((p) => !this.store.file?.parsed.devices.some((d) => d.id === p.deviceId))
				.map((p) => ({
					id: p.deviceId!,
					name: p.name,
					...(p.standard && { gamepad: true as const })
				}))
		])
	);
	/** Why the last input pressed while listening can't be used, if it can't. */
	capNotice = $state<string | null>(null);
	loaded = $derived(this.games.current !== null);

	/** Anything over the page that stops bind inputs: a drawer, Leave, the manifest. */
	get blocked(): boolean {
		return this.drawer !== null || this.leaving || this.manifest;
	}

	constructor(
		readonly config: ResolvedConfig,
		/** Shipped preset files by name, read at build time. */
		readonly presetSources: Record<string, string>
	) {
		this.hub.newDeviceId = simById(config.sim).newDeviceId ?? null;
	}

	openDrawer(kind: 'load' | 'devices') {
		this.cancelCapture();
		this.manifest = false;
		this.drawer = kind;
		if (kind === 'devices') this.armPairing();
	}

	closeDrawer() {
		this.drawer = null;
		this.hub.pairNext(null);
	}

	/**
	 * The first device in the file with no controller paired to it. For a controller,
	 * one of its own sort first: a gamepad pairs with the file's gamepad, a stick with a stick.
	 */
	unpairedDevice(pad?: BrowserPad): string | null {
		const devices = (this.store.file?.parsed.devices ?? []).filter(
			(d) => !this.hub.pads.some((p) => p.deviceId === d.id)
		);
		const sameSort = pad && devices.find((d) => Boolean(d.gamepad) === pad.standard);
		return (sameSort ?? devices[0])?.id ?? null;
	}

	/**
	 * While the Controllers drawer is open, the next button pressed on a controller that
	 * isn't paired yet pairs it with the first device in the file that has none.
	 */
	armPairing() {
		if (this.drawer !== 'devices' || !this.unpairedDevice()) {
			this.hub.pairNext(null);
			return;
		}
		this.hub.pairNext((pad) => {
			const target = this.unpairedDevice(pad);
			if (target) this.hub.pair(pad.index, target, 'press');
			this.armPairing();
		});
	}

	/** "Re-pair": let go of this controller and wait for a press. */
	unpair(index: number) {
		this.hub.pair(index, null);
		this.armPairing();
	}

	/** First visit: the one game with binds opens on its first preset; otherwise the bay. */
	init() {
		const route = firstVisit(this.config.presets, SIMS_WITH_DEFAULTS);
		if (route.kind === 'preset') this.loadPreset(route.index);
	}

	/** The pilot's presets for the current game, with their index in the config. */
	presets = $derived.by(() =>
		this.config.presets.map((p, index) => ({ ...p, index })).filter((p) => p.sim === this.sim)
	);

	loadPreset(index: number) {
		const preset = this.config.presets[index];
		const text = preset && this.presetSources[preset.file];
		if (!text) {
			this.loadError = `The preset file ${preset?.file ?? ''} is missing from static/binds/.`;
			return;
		}
		if (this.games.currentSim !== preset.sim) this.switchTo(preset.sim);
		this.loadText(text, { kind: 'preset', index, label: preset.label }, preset.sim);
	}

	/** Loads a file for one game (the current one by default). Other games are not touched. */
	loadText(text: string, origin: FileOrigin, simId: SimId = this.sim): boolean {
		const sim = simById(simId);
		if (!sim.parse || sim.status !== 'ready') {
			this.loadError = `${sim.name} files can't be read yet.`;
			return false;
		}
		try {
			this.#afterLoad(sim.parse(text), origin);
			reportBindsLoad(origin.kind, sim.id);
			return true;
		} catch (error) {
			this.loadError =
				error instanceof BindsFormatError ? error.message : "That file couldn't be read.";
			return false;
		}
	}

	/** Loads the current game's own default binds: what it opens on with no file or preset. */
	loadDefaults(): boolean {
		const sim = simById(this.sim);
		if (!sim.defaults) return false;
		return this.loadText(
			sim.defaults.source,
			{ kind: 'defaults', label: sim.defaults.label },
			sim.id
		);
	}

	/** Reads a dropped or chosen file in the tab. Nothing is uploaded. */
	loadFile(file: File): Promise<boolean> {
		const sim = this.sim;
		return new Promise((resolve) => {
			const reader = new FileReader();
			reader.onload = () =>
				resolve(
					this.loadText(String(reader.result ?? ''), { kind: 'upload', fileName: file.name }, sim)
				);
			reader.onerror = () => {
				this.loadError = "That file couldn't be read.";
				resolve(false);
			};
			reader.readAsText(file);
		});
	}

	#afterLoad(parsed: ParsedBinds, origin: FileOrigin) {
		this.cancelCapture();
		const session = this.games.open(parsed.sim);
		session.store.load(withLocalActions(parsed), origin);
		if (!session.modes.includes(session.mode)) session.mode = session.modes[0] ?? 'ship';
		if (this.games.currentSim !== parsed.sim) this.games.currentSim = parsed.sim;
		this.hub.devices = parsed.devices;
		this.hub.newDeviceId = simById(parsed.sim).newDeviceId ?? null;
		this.hub.repair();
		this.loadError = null;
		this.closeDrawer();
		this.manifest = false;
		this.cat = 'All';
		this.filter = 'all';
		this.q = '';
		this.#freshFlight();
		this.ed = { sel: null, cat: 'All', filter: 'all', q: '', pend: null };
	}

	/**
	 * The mock flight starts over (throttle, gear and the rest); the camera is the pilot's
	 * choice, not the file's or the game's, so it stays.
	 */
	#freshFlight() {
		this.#dropPending();
		this.#holds = [];
		this.last = null;
		this.lastMods = [];
		this.lastActs = [];
		this.flight = { ...initialFlight(), cam: this.flight.cam };
		this.galaxy = initialGalaxy();
		this.systemMap = arriveIn(this.galaxy.location);
		this.footStop = null;
		this.footDone = [];
	}

	// Switching games.

	/**
	 * Makes `sim` the current game. A loaded game comes back exactly as it was left: file,
	 * edits, mode and controller pairing. One with no file yet waits for one (the file
	 * drop). Only the mock flight starts over. On the fly page the filters reset, as on
	 * the board; in the editor, category, filter and search stay and the selection clears.
	 */
	switchTo(sim: SimId) {
		this.manifest = false;
		if (simById(sim).status !== 'ready') return;
		if (sim === this.games.currentSim) return;
		this.cancelCapture();
		this.closeDrawer();
		const leaving = this.games.current;
		if (leaving) leaving.pairing = this.hub.pairing();
		this.games.currentSim = sim;
		const session = this.games.current;
		const adapter = simById(sim);
		this.hub.restore(
			session?.store.file?.parsed.devices ?? [],
			adapter.newDeviceId ?? null,
			session?.pairing ?? []
		);
		this.loadError = null;
		this.cat = 'All';
		this.filter = 'all';
		this.q = '';
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- a local lookup, not state
		const cats = new Set(this.store.actionsIn(this.mode).map((a) => a.category));
		this.ed = {
			...this.ed,
			cat: this.ed.cat === 'All' || cats.has(this.ed.cat) ? this.ed.cat : 'All',
			sel: null,
			pend: null
		};
		this.#freshFlight();
		// A game with its own defaults and no pilot's preset opens on those defaults rather
		// than asking for a file (Star Citizen). A preset, where there is one, wins.
		if (!session && adapter.defaults && presetFor(this.config.presets, sim) < 0)
			this.loadDefaults();
	}

	/** "Pick another game": back to the bay. Loaded games stay loaded. */
	openBay() {
		this.cancelCapture();
		this.closeDrawer();
		this.manifest = false;
		const leaving = this.games.current;
		if (leaving) leaving.pairing = this.hub.pairing();
		this.games.currentSim = null;
		this.hub.restore([], simById(this.config.sim).newDeviceId ?? null, []);
		this.loadError = null;
		this.#freshFlight();
	}

	/** A tile in the bay: a loaded game comes back; otherwise its pilot's preset or the file drop. */
	pickInBay(sim: SimId) {
		if (simById(sim).status !== 'ready') return;
		const preset = presetFor(this.config.presets, sim);
		this.switchTo(sim);
		if (!this.games.get(sim) && preset >= 0) this.loadPreset(preset);
	}

	/** Every sim in registry order, for the bay and the manifest. */
	gameRows = $derived.by((): GameRow[] =>
		SIMS.map((sim) => {
			const session = this.games.get(sim.id);
			const current = this.games.currentSim === sim.id;
			const changes = this.games.changesBySim.get(sim.id) ?? 0;
			const preset = this.config.presets[presetFor(this.config.presets, sim.id)];
			const modes = session ? session.modes : sim.modes;
			const ready = sim.status === 'ready';
			return {
				sim,
				loaded: Boolean(session),
				current,
				changes,
				file: session
					? fileLine(session)
					: !ready
						? sim.fileLabel
						: preset
							? `Pilot's binds · ${preset.label}`
							: sim.defaults
								? sim.defaults.label
								: `Needs your ${sim.fileLabel}`,
				modeList: modes.map((m) => this.modeName(m, sim.id)).join(' · '),
				status: !ready
					? 'Coming later'
					: !session
						? current
							? 'Waiting for file'
							: 'Not loaded'
						: changes
							? `${changes} unsaved`
							: 'No changes'
			};
		})
	);

	toggleManifest(open = !this.manifest) {
		if (open) {
			this.cancelCapture();
			this.closeDrawer();
		}
		this.manifest = open;
	}

	/** What the "Binding for" block's file line says. */
	fileLine = $derived(fileLine(this.games.current));

	setMode(mode: Mode) {
		this.cancelCapture();
		this.mode = mode;
		this.cat = 'All';
		this.q = '';
		this.last = null;
		this.lastMods = [];
		this.lastActs = [];
		this.flight = enterMode(this.flight);
		this.galaxy = toggleMap(this.galaxy, false);
		this.systemMap = toggleSystemMap(this.systemMap, false);
		this.footStop = null;
		this.ed = { ...this.ed, sel: null, cat: 'All', pend: null };
	}

	/**
	 * What to call a device from the file: the name of the controller paired with it, or
	 * the file's own name for it until one is.
	 */
	deviceName(fileDeviceId: string): string {
		const pad = this.hub.pads.find((p) => p.deviceId === fileDeviceId);
		if (pad) return pad.name;
		return this.store.file?.parsed.devices.find((d) => d.id === fileDeviceId)?.name ?? fileDeviceId;
	}

	actionById(id: string): Action | undefined {
		return this.store.actions.find((a) => a.id === id);
	}

	// Rebinding on the fly page.

	startCapture(target: SlotRef) {
		// Listening swallows the releases, so let go of what's held now.
		this.#dropPending();
		for (const { key } of this.#holds) this.#letGo(key);
		this.cap = { target, cand: null };
		this.capNotice = null;
		this.ed = { ...this.ed, pend: null };
		this.hub.capture(
			(bind) => this.#onCandidate(bind),
			() => this.cancelCapture()
		);
	}

	/** Why a pressed input can't be bound, or null. */
	#cannotBind(bind: Bind, target: SlotRef): string | null {
		const sim = simById(this.sim);
		for (const input of [bind.input, ...(bind.modifiers ?? [])]) {
			if ('deviceId' in input && input.deviceId.startsWith('browser-')) {
				return "Your browser doesn't report this controller's USB id, so a bind on it couldn't be saved.";
			}
			const reason = sim.cannotBind?.(input);
			if (reason) return reason;
		}
		const other = this.store.bindings[target.actionId]?.[target.slot === 0 ? 1 : 0] ?? null;
		return sim.refuse?.(bind, other) ?? null;
	}

	/** The current game's word for `text`, where it has its own (Decoupled for FA off). */
	say(text: string): string {
		return simById(this.sim).words?.text?.[text] ?? text;
	}

	/** The current game's name for a mode tab: Vehicle in Star Citizen, SRV in Elite. */
	modeName(mode: Mode, sim: SimId = this.sim): string {
		return simById(sim).words?.modes?.[mode] ?? MODE_NAMES[mode];
	}

	/**
	 * Effects some action in the current file has, by mode: a status chip or HUD readout
	 * nothing can drive never shows.
	 */
	effectsIn = $derived(
		Object.fromEntries(
			MODES.map((m) => [
				m,
				this.store.actionsIn(m).flatMap((a) => (a.effect ? a.effect.split('|') : []))
			])
		) as Record<Mode, string[]>
	);

	/** Some action in `mode` (the current one by default) has `effect`. */
	has(effect: string, mode: Mode = this.mode): boolean {
		return this.effectsIn[mode].includes(effect);
	}

	#onCandidate(bind: Bind) {
		const cap = this.cap;
		if (!cap) return;
		const reason = this.#cannotBind(bind, cap.target);
		if (reason) {
			this.capNotice = `${reason} Try another.`;
			return;
		}
		this.capNotice = null;
		const action = this.actionById(cap.target.actionId);
		// An axis action takes the whole axis; a button action keeps the half it was pushed to.
		const cand = action?.axis ? { input: wholeAxis(bind.input) } : bind;
		if (this.editor) {
			const holder = this.holderOf(cap.target, cand);
			this.cap = null;
			this.hub.stopCapture();
			if (holder) this.ed = { ...this.ed, pend: { target: cap.target, cand, holder } };
			else this.store.settle(cap.target, { kind: 'apply' }, cand);
			return;
		}
		this.cap = { ...cap, cand };
	}

	retryCapture() {
		if (this.cap) this.cap = { ...this.cap, cand: null };
		this.capNotice = null;
	}

	cancelCapture() {
		this.cap = null;
		this.capNotice = null;
		this.hub.stopCapture();
	}

	/** Another slot in this mode that already holds `cand`. */
	holderOf(target: SlotRef, cand: Bind | null): SlotRef | null {
		if (!cand) return null;
		const action = this.actionById(target.actionId);
		if (!action) return null;
		return (
			findHolders(this.store.actions, this.store.bindings, action.mode, cand, target)[0] ?? null
		);
	}

	/** Apply, Move it here, Swap, Keep both, Clear this slot, Back to file. */
	settle(kind: Resolution['kind']) {
		const cap = this.cap;
		if (!cap) return;
		this.store.settle(cap.target, { kind } as Resolution, cap.cand);
		this.cancelCapture();
		this.last = null;
		this.lastMods = [];
		this.lastActs = [];
	}

	settlePending(kind: 'move' | 'swap' | 'keep-both') {
		const pend = this.ed.pend;
		if (!pend) return;
		this.store.settle(pend.target, { kind }, pend.cand);
		this.ed = { ...this.ed, pend: null };
	}

	// Input dispatch.

	/**
	 * Actions that `input` fires, with the effect each one runs: by default the current
	 * mode's, as the game reads them now (`liveActions`), on the screens in `live` (null: all).
	 */
	matching(
		input: InputId,
		actions: readonly Action[] = this.liveActions,
		live: readonly string[] | null = this.mapOpen
			? null
			: (simById(this.sim).liveContexts?.(this.flight.sc) ?? [])
	): Hit[] {
		const held: { action: Action; effect: string | undefined; modifier: boolean }[] = [];
		for (const action of actions) {
			const binding = this.store.bindings[action.id];
			if (!binding) continue;
			for (const slot of binding) {
				if (!slot) continue;
				let effect: string | undefined;
				if (sameInput(slot.input, input)) {
					effect =
						action.effect?.includes('|') || action.effect === 'throttle'
							? undefined
							: action.effect;
				} else if (
					(input.kind === 'axis' || input.kind === 'pad') &&
					input.half &&
					axisValueKey(slot.input) !== null &&
					sameInput(slot.input, wholeAxis(input))
				) {
					const [neg, pos] = (action.effect ?? '').split('|');
					effect = input.half === 'neg' ? neg : pos;
				} else continue;
				if (!this.hub.modifiersHeld(slot.modifiers)) continue;
				held.push({
					action,
					effect: effect || undefined,
					modifier: Boolean(slot.modifiers?.length)
				});
				break;
			}
		}
		// Shift+W and W: with Shift held, only the modified bind fires.
		const here = live ? onScreen(held, live) : held;
		const modified = here.filter((h) => h.modifier);
		return (modified.length ? modified : here).map(({ action, effect }) => ({ action, effect }));
	}

	/**
	 * The galaxy map's own binds: its camera, Map home, and menu select and back. They
	 * sit in the ship's set, and the game reads them on the map from any mode. The system
	 * map reads the same ones: the game has none of its own.
	 */
	mapActions = $derived(
		this.store
			.actionsIn('ship')
			.filter((a) => a.context === 'galaxy map' || a.id === 'UI_Select' || a.id === 'UI_Back')
	);

	/** The galaxy map or the system map is up, over the viewport. */
	get mapOpen(): boolean {
		return this.galaxy.open || this.systemMap.open;
	}

	/**
	 * What the game reads now: on a map, the map's binds and the ways out (to the cockpit
	 * or the other map); otherwise the current mode's binds, less the map's, which do
	 * nothing off the map.
	 */
	liveActions = $derived.by(() => {
		const inMode = this.store.actionsIn(this.mode);
		if (!this.galaxy.open && !this.systemMap.open)
			return inMode.filter((a) => a.context !== 'galaxy map');
		return [
			...this.mapActions,
			...inMode.filter((a) => a.effect === 'galmap' || a.effect === 'sysmap')
		];
	});

	/** The galaxy map can open: some action in the current mode opens it. */
	get hasMap(): boolean {
		return this.has('galmap');
	}

	#galaxyStep({ g, msg }: GalaxyStep, flight: FlightState): FlightState {
		this.galaxy = g;
		return msg ? { ...flight, msg, msgT: 40 } : flight;
	}

	#systemStep({ s, msg }: SystemStep, flight: FlightState): FlightState {
		this.systemMap = s;
		return msg ? { ...flight, msg, msgT: 40 } : flight;
	}

	/** On the system map, a bound action does the map's job. */
	#onSystemMap(action: Action, effect: string | undefined, flight: FlightState): FlightState {
		if (effect === 'sysmap' || action.id === 'UI_Back') {
			this.systemMap = toggleSystemMap(this.systemMap, false);
			return flight;
		}
		// Galaxy map from the system map goes straight there. UNVERIFIED.
		if (effect === 'galmap') {
			this.systemMap = toggleSystemMap(this.systemMap, false);
			this.galaxy = toggleMap(this.galaxy, true);
			return flight;
		}
		if (action.id === 'UI_Select') return this.#systemStep(systemSelect(this.systemMap), flight);
		if (action.id === 'GalaxyMapHome') this.systemMap = systemHome(this.systemMap);
		return flight;
	}

	/** On the map, a bound action does the map's job. */
	#onMap(action: Action, effect: string | undefined, flight: FlightState): FlightState {
		if (this.systemMap.open) return this.#onSystemMap(action, effect, flight);
		if (effect === 'galmap' || action.id === 'UI_Back') {
			this.galaxy = toggleMap(this.galaxy, false);
			return flight;
		}
		// And the system map from the galaxy map. UNVERIFIED.
		if (effect === 'sysmap') {
			this.galaxy = toggleMap(this.galaxy, false);
			this.systemMap = toggleSystemMap(this.systemMap, true);
			return flight;
		}
		if (action.id === 'UI_Select') return this.#galaxyStep(mapSelect(this.galaxy), flight);
		if (action.id === 'GalaxyMapHome') this.galaxy = mapHome(this.galaxy);
		return flight;
	}

	/** In the cockpit, the effects that read the maps' route and target. */
	#withRoute(effect: string, flight: FlightState): FlightState | null {
		if (effect === 'galmap') {
			this.galaxy = toggleMap(this.galaxy, true);
			return flight;
		}
		if (effect === 'sysmap') {
			this.systemMap = toggleSystemMap(this.systemMap, true);
			return flight;
		}
		// Dropping out of supercruise near the system map's target puts the ship there.
		if (effect === 'sc' && flight.sc) {
			const drop = dropAt(this.systemMap);
			if (drop) return this.#systemStep(drop, { ...flight, sc: false });
		}
		if (effect === 'route') return this.#galaxyStep(targetNext(this.galaxy), flight);
		// With a system targeted the drive jumps to it; otherwise the board's message.
		if (effect === 'fsd' && this.galaxy.target)
			return this.#galaxyStep(engage(this.galaxy), flight);
		return null;
	}

	// The galaxy map's panel and mouse: the same steps its binds take.

	closeMap() {
		this.galaxy = toggleMap(this.galaxy, false);
	}

	selectSystem(id: string) {
		this.galaxy = select(this.galaxy, id);
	}

	plotRoute() {
		this.flight = this.#galaxyStep(plot(this.galaxy), this.flight);
	}

	clearRoute() {
		this.galaxy = clearRoute(this.galaxy);
	}

	moveMap(cam: MapCamera) {
		this.galaxy = { ...this.galaxy, cam };
	}

	// The system map's panel and mouse.

	closeSystemMap() {
		this.systemMap = toggleSystemMap(this.systemMap, false);
	}

	selectBody(id: string) {
		this.systemMap = selectBody(this.systemMap, id);
	}

	targetBody() {
		this.flight = this.#systemStep(targetBody(this.systemMap), this.flight);
	}

	clearTarget() {
		this.systemMap = clearTarget(this.systemMap);
	}

	setSystemView(view: SystemView) {
		this.systemMap = setView(this.systemMap, view);
	}

	moveSystemMap(s: SystemMapState) {
		this.systemMap = s;
	}

	/** A press that could still turn out short or long: its tap actions, and the long one's timer. */
	#pending: { key: string; tap: () => void; timer: ReturnType<typeof setTimeout> } | null = null;
	/** The last press of an input with a double tap on it. */
	#lastPress: { key: string; at: number } | null = null;
	/** Switches on only while an input is down, with how they were before it. */
	#holds: { key: string; action: Action; effect: string; before: unknown }[] = [];

	#dropPending() {
		if (this.#pending) clearTimeout(this.#pending.timer);
		this.#pending = null;
		this.#lastPress = null;
	}

	/** An input came up: a waiting press was a tap, and what it held on goes back. */
	#released(key: string) {
		if (this.#pending?.key === key) {
			const { tap, timer } = this.#pending;
			clearTimeout(timer);
			this.#pending = null;
			if (!this.blocked && !this.editor) tap();
		}
		this.#letGo(key);
	}

	#letGo(key: string) {
		for (const h of this.#holds.filter((h) => h.key === key)) {
			if (this.flight[SWITCHES[h.effect]!] !== h.before)
				this.flight = act(this.flight, h.effect, h.action.name);
		}
		this.#holds = this.#holds.filter((h) => h.key !== key);
	}

	onInput({ input, pressed }: InputEvent) {
		const key = inputKey(input);
		if (!pressed) {
			this.#released(key);
			return;
		}
		if (!this.loaded || this.blocked) return;
		if (this.editor) {
			// Not listening: a press jumps to the action it fires.
			const owner = this.matching(input, this.store.actionsIn(this.mode), null)[0]?.action;
			if (owner) this.ed = { ...this.ed, sel: owner.id, cat: 'All', filter: 'all', q: '' };
			return;
		}
		const hits = this.matching(input);
		const mods = this.hub.heldModifiers(input);
		const { any, tap, long, double } = byPress(hits);
		// Only an input with more than one kind of press on it needs telling apart; a long
		// press or double tap alone on its input fires at once, so a quick press tests it.
		if ([any, tap, long, double].filter((h) => h.length).length < 2 || this.mapOpen) {
			this.#fire(input, mods, hits);
			return;
		}
		const now = Date.now();
		const twice = this.#lastPress?.key === key && now - this.#lastPress.at <= DOUBLE_MS;
		this.#dropPending();
		if (double.length && !twice) this.#lastPress = { key, at: now };
		const first = [...any, ...(twice ? double : []), ...(long.length ? [] : tap)];
		if (first.length) this.#fire(input, mods, first);
		if (!long.length) return;
		this.#pending = {
			key,
			tap: () => tap.length && this.#fire(input, mods, tap),
			timer: setTimeout(() => {
				this.#pending = null;
				if (!this.blocked && !this.editor && !this.cap) this.#fire(input, mods, long);
			}, LONG_MS)
		};
	}

	/** Runs what a press fires, and shows it in the last-input toast. */
	#fire(input: InputId, mods: InputId[], hits: Hit[]) {
		let flight = this.flight;
		// Panels say they "would open" (their effect is `panel`). An action with no effect
		// of its own only shows in the last-input toast: nothing would open for Thrust left.
		// A game with no hardpoints to deploy (X4) fires whenever its guns are bound.
		const stowable = this.has('hp');
		const onMap = this.mapOpen;
		for (const { action, effect } of hits) {
			if (onMap) flight = this.#onMap(action, effect, flight);
			else if (effect) {
				const flag = action.hold && SWITCHES[effect];
				if (flag) {
					// Already held on by its other input.
					if (this.#holds.some((h) => h.action.id === action.id)) continue;
					this.#holds.push({ key: inputKey(input), action, effect, before: flight[flag] });
				}
				flight = this.#withRoute(effect, flight) ?? act(flight, effect, action.name, stowable);
			}
		}
		this.flight = flight;
		this.last = input;
		this.lastMods = mods;
		this.lastActs = hits.map((h) => h.action.id);
	}

	/**
	 * Follows a bound throttle axis. Called by the hub with the axis that moved: any other
	 * axis leaves the throttle where the keys put it. Nothing while listening for a rebind,
	 * with a drawer open or on a map, as for the other axes.
	 */
	followThrottle(moved: string) {
		if (this.mode !== 'ship' || this.cap || this.blocked || this.mapOpen) return;
		const action = this.store.actionsIn('ship').find((a) => a.effect === 'throttle');
		const input = action && this.store.bindings[action.id]?.[0]?.input;
		if (!input || axisValueKey(wholeAxis(input)) !== moved) return;
		// The hub names a paired controller's axes by the file device it stands for.
		const value = this.hub.axes.get(moved);
		if (value !== undefined) this.flight = setThrottle(this.flight, asLever(input, value));
	}

	/**
	 * Bound axes in this mode as they are now, for the 3D scene to fly or drive by: pitch,
	 * roll and yaw for the ship, steering and drive speed for the SRV, move and look on
	 * foot. Nothing while listening for a rebind or with a drawer open: the vehicle (or
	 * the pilot) freezes, as the mock flight does.
	 */
	analog = $derived.by((): Analog => {
		const idle = this.cap !== null || this.blocked || this.mapOpen;
		return analogAxes(
			this.store.actionsIn(this.mode),
			this.store.bindings,
			idle ? null : this.hub.axes
		);
	});

	/**
	 * Effects whose binds are held down right now in this mode (walk directions, sprint),
	 * for the on-foot walker: presses still fire through `onInput` as before; this only
	 * says what is still down. Empty while listening for a rebind or with a drawer open.
	 */
	held = $derived.by((): ReadonlySet<string> => {
		if (this.cap !== null || this.blocked || this.mapOpen || this.mode !== 'foot') return NO_HELD;
		return heldEffects(this.store.actionsIn(this.mode), this.store.bindings, (input) =>
			this.hub.held.has(inputKey(input))
		);
	});

	/**
	 * On foot, the 3D scene's stop zone the pilot stands in (1–7), and the stops visited
	 * this visit. The scene reports them; the HUD shows the stop's prompts.
	 */
	footStop = $state<number | null>(null);
	footDone = $state.raw<readonly number[]>([]);

	/** The 3D on-foot scene says the pilot entered (or left) a stop zone. */
	enterStop(n: number | null) {
		this.footStop = n;
		if (n !== null && !this.footDone.includes(n)) this.footDone = [...this.footDone, n];
	}

	/**
	 * The viewport's camera button: the same as pressing a bound Toggle camera, so it's
	 * ignored at the same times (listening for a rebind, a drawer or dialog open).
	 */
	toggleCamera() {
		if (this.cap || this.blocked || !this.loaded) return;
		this.flight = act(this.flight, 'camera', 'Toggle camera');
	}

	step() {
		if (!this.loaded || this.editor) return;
		let flight = tick(this.flight, this.mode);
		const was = this.galaxy.location;
		flight = this.#galaxyStep(tickGalaxy(this.galaxy), flight);
		// A jump lands in another system: the system map shows it, from its star.
		if (this.galaxy.location !== was)
			this.systemMap = arriveIn(this.galaxy.location, this.systemMap);
		else if (this.mode === 'ship')
			flight = this.#systemStep(
				tickSystem(this.systemMap, flight.sc, flight.thr, TICK_MS / 1000),
				flight
			);
		if (this.mapOpen && this.cap === null && !this.blocked) {
			const drive = mapDrive(
				this.mapActions.filter((a) => isMapCamera(a.id)),
				this.store.bindings,
				(input) => this.hub.held.has(inputKey(input)),
				this.hub.axes
			);
			if (this.galaxy.open) {
				const cam = steer(this.galaxy.cam, drive, TICK_MS / 1000);
				if (cam !== this.galaxy.cam) this.moveMap(cam);
			} else {
				const s = steerSystem(this.systemMap, drive, TICK_MS / 1000);
				if (s !== this.systemMap) this.systemMap = s;
			}
		}
		this.flight = flight;
	}

	// Files out.

	/** "Export <ABBR> preset": the current game, every mode. The original is never edited. */
	exportPreset(): boolean {
		const session = this.games.current;
		return session ? exportSession(session) : false;
	}

	/**
	 * Leave's "Export all N games": one new preset file per game with changes, a moment
	 * apart, as browsers are warier of several downloads fired at once. Resolves with how
	 * many were handed to the browser.
	 */
	async exportAll(gap = 400): Promise<number> {
		const changed = [...this.games.sessions.values()].filter((s) => s.store.changes > 0);
		let n = 0;
		for (const [i, session] of changed.entries()) {
			if (i) await new Promise((r) => setTimeout(r, gap));
			if (exportSession(session)) n++;
		}
		return n;
	}

	leaveNow() {
		window.location.href = this.config.homeUrl;
	}
}

/** What the "Binding for" block's file line says for a game. */
export function fileLine(session: Session | null | undefined): string {
	const origin = session?.store.file?.origin;
	if (!origin) return '';
	if (origin.kind === 'preset') return `Pilot's binds · ${origin.label}`;
	if (origin.kind === 'upload') return origin.fileName;
	return origin.label;
}

function exportSession(session: Session): boolean {
	const name = session.store.file?.parsed.presetName || 'Custom';
	const out = session.store.exportFile(`${name} rebound`);
	if (!out) return false;
	download(out.fileName, out.text);
	reportBindsExport(session.sim, session.store.changes);
	return true;
}

const KEY = Symbol('orbital-preflight');

export function setOrbitalPreflight(app: OrbitalPreflight) {
	setContext(KEY, app);
}

export function useOrbitalPreflight(): OrbitalPreflight {
	return getContext<OrbitalPreflight>(KEY);
}
