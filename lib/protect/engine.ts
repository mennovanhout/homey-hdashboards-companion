import { randomUUID } from 'crypto';

// Decides what a change on a sensor means: something for the timeline, or an alarm. It knows
// nothing of Homey or the server and gets the time as an argument, so it can be tested as is.

export type Mode = 'off' | 'home' | 'night' | 'away';
export type Role = 'door' | 'window' | 'motion' | 'camera' | 'lock' | 'siren' | 'smoke' | 'water' | 'co';

export interface DeviceSetup {
  id: string;
  name: string;
  role: Role;
  modes: Mode[];
  camera_ids: string[];
  store_pictures: boolean;
  indoor: boolean;
}

export interface Setup {
  active: boolean;
  version: number;
  report_seconds?: number;
  mode: Mode;
  mode_since: number | null;
  arming_until: number | null;
  alarm: boolean;
  alarm_stopped_at: number | null;
  settings: {
    exit_delay: number;
    entry_delay: number;
    auto_away: boolean;
    auto_home: boolean;
    night_start: string | null;
    night_end: string | null;
  };
  devices: DeviceSetup[];
  excluded_people: string[];
}

export interface ProtectEvent {
  id: string;
  type: string;
  at: number;
  device_id?: string;
  name?: string;
  detail?: string;
  mode: Mode;
  is_alarm: boolean;
  people_home: string[];
  has_picture: boolean;
}

export interface Person {
  id: string;
  name: string;
  home: boolean;
  asleep: boolean;
}

export interface DeviceState {
  open?: boolean;
  open_since?: number | null;
  battery?: number | null;
  offline?: boolean;
}

export interface EngineOutput {
  // An event for the timeline. Cameras are the ones to take a picture with, best first
  event(event: ProtectEvent, cameras: string[]): void;
  alarmStarted(event: ProtectEvent): void;
  alarmStopped(): void;
  modeChanged(mode: Mode): void;
}

const SAFETY: { [capability: string]: string } = {
  alarm_smoke: 'smoke',
  alarm_water: 'water',
  alarm_co: 'co',
};

// Motion keeps going on and off while someone walks through a room
const REPEAT_MS = 60 * 1000;
const PICTURE_REPEAT_MS = 30 * 1000;
const BATTERY_LOW = 15;

// Cameras name what they saw in many ways: alarm_person, alarm_motion.person, alarm_people
function seenBy(capability: string): string | null {
  if (!capability.startsWith('alarm_')) return null;
  if (/person|people|human|face/.test(capability)) return 'person';
  if (/vehicle|car(?![a-z])/.test(capability)) return 'vehicle';
  if (/animal|pet(?![a-z])|dog|cat(?![a-z])/.test(capability)) return 'animal';
  if (/package|parcel/.test(capability)) return 'package';
  if (/doorbell|visitor/.test(capability)) return 'doorbell';
  if (/motion|line_crossing|linger/.test(capability)) return 'motion';
  return null;
}

// Whether Protect wants to hear about this capability of a device with this job
export function isWatched(role: Role, capability: string): boolean {
  if (capability === 'measure_battery' || capability === 'alarm_battery' || capability === 'alarm_tamper') return true;
  switch (role) {
    case 'door':
    case 'window':
      return capability === 'alarm_contact';
    case 'lock':
      return capability === 'locked';
    case 'motion':
      return ['alarm_motion', 'alarm_presence', 'alarm_occupancy'].includes(capability);
    case 'camera':
      return seenBy(capability) !== null;
    case 'smoke':
    case 'water':
    case 'co':
      return capability in SAFETY;
    default:
      return false;
  }
}

function minutesOf(time: string): number {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}

export class ProtectEngine {
  mode: Mode = 'off';
  modeSince = 0;
  armingUntil: number | null = null;
  alarmSince: number | null = null;
  states = new Map<string, DeviceState>();
  people = new Map<string, Person>();

  // A change of mode made here that the server does not know yet
  unsentMode: { mode: Mode; at: number; by: string | null; arming_until: number | null } | null = null;

  private devices = new Map<string, DeviceSetup>();
  private settings: Setup['settings'] | null = null;
  private excluded = new Set<string>();
  // Someone is coming in. The devices are those that sound the alarm when the time is over, first one first
  private entry: { until: number; deviceIds: string[] } | null = null;
  private lastSeen = new Map<string, number>();
  // Per camera and the device it was for
  private lastPicture = new Map<string, number>();
  private wasNight: boolean | null = null;
  private knowsPeople = false;

  constructor(private readonly output: EngineOutput) {}

  // The setup from the server. Its mode counts when it was chosen after ours.
  apply(setup: Setup) {
    this.settings = setup.settings;
    this.devices = new Map(setup.devices.map((device) => [device.id, device]));
    this.excluded = new Set(setup.excluded_people);

    const since = setup.mode_since ?? 0;
    if (since > this.modeSince) {
      // The first setup after a restart is not a change
      const changed = this.modeSince > 0 && setup.mode !== this.mode;
      this.mode = setup.mode;
      this.modeSince = since;
      this.armingUntil = setup.arming_until;
      this.unsentMode = null;
      if (changed) {
        this.entry = null;
        this.output.modeChanged(this.mode);
      }
    }

    if (this.entry) {
      // Whoever muted the door that opened doesn't expect its alarm anymore. What else went off
      // in the meantime still counts.
      this.entry.deviceIds = this.entry.deviceIds.filter((id) => this.devices.get(id)?.modes.includes(this.mode));
      if (this.entry.deviceIds.length === 0) this.entry = null;
    }

    if (this.alarmSince !== null && !setup.alarm && (setup.alarm_stopped_at ?? 0) >= this.alarmSince) {
      this.stopAlarm();
    }
  }

  device(id: string): DeviceSetup | undefined {
    return this.devices.get(id);
  }

  get deviceIds(): string[] {
    return [...this.devices.keys()];
  }

  // How a device is when we start looking at it. Not an event: it may be like that for days.
  setState(id: string, state: DeviceState) {
    this.states.set(id, { ...this.states.get(id), ...state });
  }

  capability(id: string, capability: string, value: unknown, now: number) {
    const device = this.devices.get(id);
    if (!device) return;

    if (capability === 'measure_battery' || capability === 'alarm_battery') {
      this.battery(device, capability, value, now);
      return;
    }

    if (capability === 'alarm_tamper') {
      if (value === true) this.happened(device, 'tamper', now, device.modes.includes(this.mode));
      return;
    }

    switch (device.role) {
      case 'door':
      case 'window':
      case 'lock': {
        const open = device.role === 'lock' ? value === false : value === true;
        const state = this.states.get(id);
        if (typeof value !== 'boolean' || state?.open === open) return;
        this.setState(id, { open, open_since: open ? now : null });
        const types = device.role === 'lock' ? ['unlocked', 'locked'] : ['opened', 'closed'];
        if (open) this.sensor(device, types[0], now);
        else this.happened(device, types[1], now, false);
        break;
      }
      case 'motion':
        if (value === true) this.sensor(device, 'motion', now);
        break;
      case 'camera': {
        const seen = seenBy(capability);
        if (value === true && seen) this.sensor(device, seen, now);
        break;
      }
      case 'smoke':
      case 'water':
      case 'co':
        if (value === true && SAFETY[capability]) this.happened(device, SAFETY[capability], now, true);
        break;
      default:
    }
  }

  offline(id: string, offline: boolean, now: number) {
    const device = this.devices.get(id);
    if (!device || (this.states.get(id)?.offline ?? false) === offline) return;
    this.setState(id, { offline });
    this.happened(device, offline ? 'offline' : 'online', now, false);
  }

  // Everyone on the Homey. The first time tells who is home; later calls tell who came and went.
  setPeople(people: Person[], now: number) {
    const before = this.people;
    const first = !this.knowsPeople;
    const homeBefore = this.included().filter((person) => person.home).length;
    this.people = new Map(people.map((person) => [person.id, person]));
    this.knowsPeople = true;
    if (first) return;

    const included = this.included();
    const home = included.filter((person) => person.home);
    let returned: Person | null = null;

    for (const person of included) {
      const old = before.get(person.id);
      if (!old || old.home === person.home) continue;
      if (person.home) returned = person;
      this.emit({
        type: person.home ? 'arrived' : 'left', at: now, device_id: person.id, name: person.name,
      });
    }

    if (returned && this.mode === 'away' && this.settings?.auto_home) {
      this.setMode('home', returned.name, now);
    } else if (home.length === 0 && homeBefore > 0 && this.settings?.auto_away && (this.mode === 'home' || this.mode === 'night')) {
      this.setMode('away', null, now);
    }
  }

  // Chosen on the Homey: by itself, or by a flow
  setMode(mode: Mode, by: string | null, now: number, leaving = false) {
    if (mode === this.mode) return;
    const before = this.mode;
    // Later than what we had, even when the clock was set back
    const at = Math.max(now, this.modeSince + 1);
    const armingUntil = mode === 'away' && leaving && this.settings ? now + this.settings.exit_delay * 1000 : null;

    this.mode = mode;
    this.modeSince = at;
    this.armingUntil = armingUntil;
    this.entry = null;
    this.unsentMode = {
      mode, at, by, arming_until: armingUntil,
    };
    this.emit({
      type: 'mode', at: now, name: by ?? undefined, detail: mode,
    }, before);
    this.output.modeChanged(mode);

    // Coming home does not silence an alarm, switching Protect off does
    if (mode === 'off') this.stopAlarm();
  }

  stopAlarm() {
    this.entry = null;
    if (this.alarmSince === null) return;
    this.alarmSince = null;
    this.output.alarmStopped();
  }

  // Everything that happens because time passes. minutes is the time of day at the house.
  tick(now: number, minutes: number) {
    if (this.entry && now >= this.entry.until) {
      const device = this.devices.get(this.entry.deviceIds[0]);
      this.entry = null;
      if (device) this.happened(device, 'alarm', now, true);
    }

    const { night_start: start, night_end: end } = this.settings ?? {};
    if (!start || !end || start === end) {
      this.wasNight = null;
      return;
    }

    const from = minutesOf(start);
    const to = minutesOf(end);
    const isNight = from < to ? minutes >= from && minutes < to : minutes >= from || minutes < to;
    const before = this.wasNight;
    this.wasNight = isNight;
    // Only when the night begins or ends, so a mode chosen by hand in between stays
    if (before === null || before === isNight) return;
    if (isNight && this.mode === 'home') this.setMode('night', null, now);
    if (!isNight && this.mode === 'night') this.setMode('home', null, now);
  }

  // When the time to come in ends, or null when nobody is coming in
  get entryUntil(): number | null {
    return this.entry?.until ?? null;
  }

  // Whoever asked to be left out keeps only a name, so they can be put back
  peopleToReport(): Person[] {
    return [...this.people.values()].map((person) => (this.excluded.has(person.id) ? { ...person, home: false, asleep: false } : person));
  }

  private included(): Person[] {
    return [...this.people.values()].filter((person) => !this.excluded.has(person.id));
  }

  private battery(device: DeviceSetup, capability: string, value: unknown, now: number) {
    if (capability === 'alarm_battery') {
      if (value === true) this.lowBattery(device, undefined, now);
      return;
    }
    if (typeof value !== 'number') return;
    const level = Math.max(0, Math.min(100, Math.round(value)));
    const before = this.states.get(device.id)?.battery ?? 100;
    this.setState(device.id, { battery: level });
    if (level <= BATTERY_LOW && before > BATTERY_LOW) this.lowBattery(device, level, now);
  }

  private lowBattery(device: DeviceSetup, level: number | undefined, now: number) {
    // A level around the limit goes up and down; once a day is enough
    const key = `${device.id}:battery`;
    if (now - (this.lastSeen.get(key) ?? 0) < 24 * 60 * 60 * 1000) return;
    this.lastSeen.set(key, now);
    this.emit({
      type: 'battery', at: now, device_id: device.id, name: device.name, detail: level?.toString(),
    });
  }

  // A sensor that can sound the alarm, depending on the mode
  private sensor(device: DeviceSetup, type: string, now: number) {
    const arming = this.armingUntil !== null && now < this.armingUntil;
    const alarms = this.mode !== 'off' && device.modes.includes(this.mode) && !arming;
    const delay = (this.settings?.entry_delay ?? 0) * 1000;

    if (alarms && this.alarmSince === null && this.entry === null && delay > 0 && (device.role === 'door' || device.role === 'lock')) {
      // Whoever comes in through a door gets time to switch Protect off
      this.entry = { until: now + delay, deviceIds: [device.id] };
      this.happened(device, type, now, false);
      return;
    }

    // On the way to do so they also pass the motion sensors, but a window is no way in
    const waiting = this.entry !== null && device.role !== 'window';
    if (this.entry && waiting && alarms && !this.entry.deviceIds.includes(device.id)) this.entry.deviceIds.push(device.id);
    this.happened(device, type, now, alarms && !waiting);
  }

  private happened(device: DeviceSetup, type: string, now: number, isAlarm: boolean) {
    const key = `${device.id}:${type}`;
    const repeats = now - (this.lastSeen.get(key) ?? -REPEAT_MS) < REPEAT_MS;
    const startsAlarm = isAlarm && this.alarmSince === null;
    const isOnOff = ['opened', 'closed', 'locked', 'unlocked', 'offline', 'online'].includes(type);
    if (repeats && !startsAlarm && !isOnOff) return;
    this.lastSeen.set(key, now);

    if (startsAlarm) this.alarmSince = now;

    const quiet = ['closed', 'locked', 'offline', 'online'].includes(type);
    const cameras = quiet ? [] : this.cameras(device, now, isAlarm);
    const event = this.emit({
      type, at: now, device_id: device.id, name: device.name, is_alarm: isAlarm, has_picture: cameras.length > 0,
    }, this.mode, cameras);
    if (startsAlarm) this.output.alarmStarted(event);
  }

  // The cameras that may keep a picture now. Indoors only when nobody at all is home, also
  // nobody who asked to be left out, or during an alarm.
  private cameras(device: DeviceSetup, now: number, isAlarm: boolean): string[] {
    const ids = device.role === 'camera' ? [device.id] : device.camera_ids;
    const someoneHome = [...this.people.values()].some((person) => person.home);
    // A sensor doesn't wait for a picture that the camera took for itself: the server drops that one
    // when nobody wants to keep what the camera sees
    const slot = (id: string) => `${id}:${device.id}`;
    const allowed = ids.filter((id) => {
      const camera = this.devices.get(id);
      if (!camera || camera.role !== 'camera' || !camera.store_pictures) return false;
      if (camera.indoor && !isAlarm && (someoneHome || !this.knowsPeople)) return false;
      return isAlarm || now - (this.lastPicture.get(slot(id)) ?? -PICTURE_REPEAT_MS) >= PICTURE_REPEAT_MS;
    });
    if (allowed.length > 0) this.lastPicture.set(slot(allowed[0]), now);
    return allowed;
  }

  private emit(event: Partial<ProtectEvent> & { type: string; at: number }, mode: Mode = this.mode, cameras: string[] = []): ProtectEvent {
    const full: ProtectEvent = {
      id: randomUUID(),
      mode,
      is_alarm: false,
      has_picture: false,
      people_home: this.included().filter((person) => person.home).map((person) => person.name),
      ...event,
    };
    this.output.event(full, cameras);
    return full;
  }
}
