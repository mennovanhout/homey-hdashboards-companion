import axios from 'axios';
import {
  isWatched, Mode, ProtectEngine, ProtectEvent, Setup,
} from './engine';

const SERVER = 'https://hdashboards.app/companion-api/protect';
const REPORT_EVERY_MS = 5 * 60 * 1000;
const RETRY_MS = 60 * 1000;
const MAX_EVENTS = 500;
const EVENTS_PER_REPORT = 100;
const MAX_PICTURES = 8;
const MAX_PICTURE_BYTES = 5 * 1024 * 1024;
const SIREN_MS = 3 * 60 * 1000;
const STORED = 'protect';

// These are worth telling right away; the rest waits a moment, so a busy house sends one report
const URGENT = ['alarm', 'smoke', 'water', 'co', 'tamper', 'doorbell', 'person', 'mode', 'arrived', 'left'];

const TEXTS: { [type: string]: { en: string; nl: string } } = {
  opened: { en: 'opened', nl: 'ging open' },
  unlocked: { en: 'was unlocked', nl: 'ging van het slot' },
  smoke: { en: 'detected smoke', nl: 'ziet rook' },
  water: { en: 'detected water', nl: 'ziet water' },
  co: { en: 'detected carbon monoxide', nl: 'ziet koolmonoxide' },
  tamper: { en: 'was tampered with', nl: 'wordt gesaboteerd' },
  alarm: { en: 'opened, and Protect was not switched off', nl: 'ging open, en Protect is niet uitgezet' },
  other: { en: 'saw movement', nl: 'zag beweging' },
};

interface Waiting {
  event: ProtectEvent;
  picture?: Promise<{ camera: string; data: Buffer } | null>;
}

// HDashboards Protect on the Homey: listens to the sensors, lets the engine decide, sounds the
// sirens and reports to hdashboards.app. Does nothing until Protect is switched on in the
// HDashboards app, and keeps watching when the internet is gone.
export class Protect {
  private readonly engine: ProtectEngine;
  private homeyApi: any;
  private homeyId = '';
  private version = 0;
  private reportSeconds = 20;
  private active = false;
  private watched = new Map<string, any[]>();
  private queue: Waiting[] = [];
  private devicesChanged = false;
  private reportTimer?: NodeJS.Timeout;
  private reportAt = 0;
  private reporting = false;
  private entryTimer?: NodeJS.Timeout;
  private sirenTimer?: NodeJS.Timeout;
  private tickTimer?: NodeJS.Timeout;
  private setupTimer?: NodeJS.Timeout;
  private loading: Promise<void> | null = null;
  private loadAgain = false;

  constructor(
    private readonly homey: any,
    private readonly log: (...args: any[]) => void,
    private readonly onAlarm: (name: string, type: string) => void,
    private readonly onMode: (mode: Mode) => void,
  ) {
    this.engine = new ProtectEngine({
      event: (event, cameras) => this.onEvent(event, cameras),
      alarmStarted: (event) => this.alarmStarted(event),
      alarmStopped: () => this.alarmStopped(),
      modeChanged: (mode) => {
        this.store();
        this.onMode(mode);
      },
    });
  }

  get mode(): Mode | null {
    return this.active ? this.engine.mode : null;
  }

  // Without a webhook nobody tells us about a change, so then we keep asking
  async start(keepAsking = false) {
    if (keepAsking) this.homey.setInterval(() => this.refresh(), 15 * 1000);
    this.homeyId = await this.homey.cloud.getHomeyId();
    this.homey.settings.on('set', (name: string) => {
      if (name === 'key') this.refresh();
    });

    // What we knew before a restart, so the house is watched before the server answers
    const stored = this.homey.settings.get(STORED);
    if (stored?.setup?.active) {
      try {
        await this.use(stored.setup, stored);
      } catch (error: any) {
        this.log('Protect could not start from what was stored:', error.message);
      }
    }
    await this.refresh();
  }

  // Asks the server for the setup. Called when it says that something changed.
  refresh(): Promise<void> {
    if (this.loading) {
      this.loadAgain = true;
      return this.loading;
    }
    this.loading = this.load().finally(() => {
      this.loading = null;
      if (this.loadAgain) {
        this.loadAgain = false;
        this.refresh();
      }
    });
    return this.loading;
  }

  setMode(mode: Mode) {
    if (!this.active) throw new Error('Set up Protect in the HDashboards app first');
    this.engine.setMode(mode, null, Date.now(), true);
  }

  private async load() {
    this.homey.clearTimeout(this.setupTimer);
    if (!this.homey.settings.get('key')) return;

    try {
      const { data } = await axios.get(SERVER, { headers: this.headers(), timeout: 15000 });
      if (data?.active) await this.use(data);
      else this.stop();
    } catch (error: any) {
      const status = error.response?.status;
      // No Protect for this key. The server or the settings tell us when that changes
      if (status === 401 || status === 403 || status === 404) {
        this.stop();
        return;
      }
      this.log('Protect could not get its setup:', error.message);
      this.setupTimer = this.homey.setTimeout(() => this.refresh(), RETRY_MS);
    }
  }

  private async use(setup: Setup, stored?: any) {
    this.version = setup.version;
    this.reportSeconds = setup.report_seconds ?? 20;
    this.engine.apply(setup);
    if (stored?.mode && stored.modeSince >= this.engine.modeSince) {
      this.engine.mode = stored.mode;
      this.engine.modeSince = stored.modeSince;
      this.engine.unsentMode = stored.unsentMode ?? null;
      this.engine.alarmSince = stored.alarmSince ?? null;
    }
    this.store(setup);

    const wasActive = this.active;
    this.active = true;
    await this.connect();
    await this.watch();

    if (!wasActive) {
      this.log(`Protect watches ${setup.devices.length} devices`);
      this.tickTimer = this.homey.setInterval(() => this.tick(), 20 * 1000);
      this.report(0);
    }
  }

  private stop() {
    if (!this.active) {
      if (this.homey.settings.get(STORED)) this.homey.settings.unset(STORED);
      return;
    }
    this.active = false;
    this.engine.stopAlarm();
    this.homey.clearInterval(this.tickTimer);
    this.homey.clearTimeout(this.reportTimer);
    this.homey.clearTimeout(this.entryTimer);
    this.reportTimer = undefined;
    this.watched.forEach((instances) => instances.forEach((instance) => instance.destroy()));
    this.watched.clear();
    this.queue = [];
    this.homey.settings.unset(STORED);
    this.log('Protect is switched off');
  }

  private async connect() {
    if (this.homeyApi) return;
    // Loaded here, because it needs a newer Homey than the rest of this app does
    // eslint-disable-next-line global-require
    const { HomeyAPI } = require('homey-api');
    const api = await HomeyAPI.createAppAPI({ homey: this.homey });
    await api.devices.connect();
    api.devices.on('device.create', () => this.devicesDiffer());
    api.devices.on('device.delete', () => this.devicesDiffer());
    api.devices.on('device.update', (device: any) => {
      this.engine.offline(device.id, device.available === false, Date.now());
    });
    this.homeyApi = api;
  }

  private devicesDiffer() {
    if (!this.active) return;
    this.devicesChanged = true;
    // Pairing a device takes a moment, and people often add several
    this.report(30 * 1000);
  }

  // Listens to exactly the devices of the setup
  private async watch() {
    const devices = await this.homeyApi.devices.getDevices();
    const wanted = new Set(this.engine.deviceIds);

    this.watched.forEach((instances, key) => {
      const [id, role] = key.split('|');
      if (this.engine.device(id)?.role === role && devices[id]) return;
      instances.forEach((instance) => instance.destroy());
      this.watched.delete(key);
    });

    wanted.forEach((id) => {
      const device = devices[id];
      const setup = this.engine.device(id)!;
      const key = `${id}|${setup.role}`;
      if (!device) {
        this.engine.offline(id, true, Date.now());
        return;
      }
      if (this.watched.has(key)) return;

      const values = device.capabilitiesObj ?? {};
      const open = setup.role === 'lock' ? values.locked?.value === false : values.alarm_contact?.value === true;
      const since = setup.role === 'lock' ? values.locked?.lastUpdated : values.alarm_contact?.lastUpdated;
      const battery = values.measure_battery?.value;
      this.engine.setState(id, {
        offline: device.available === false,
        ...(['door', 'window', 'lock'].includes(setup.role) ? { open, open_since: open && since ? new Date(since).getTime() : null } : {}),
        ...(typeof battery === 'number' ? { battery: Math.max(0, Math.min(100, Math.round(battery))) } : {}),
      });

      this.watched.set(key, Object.keys(values)
        .filter((capability) => isWatched(setup.role, capability))
        .map((capability) => {
          let last = values[capability]?.value;
          return device.makeCapabilityInstance(capability, (value: unknown) => {
            // Some devices repeat a value every few minutes
            if (value === last) return;
            last = value;
            if (!this.active) return;
            this.engine.capability(id, capability, value, Date.now());
            this.waitForEntry();
          });
        }));
    });

    await this.readPeople();
  }

  private async readPeople() {
    try {
      const users = await this.homeyApi.users.getUsers({ $cache: false });
      this.engine.setPeople(Object.values(users).filter((user: any) => user.name).map((user: any) => ({
        id: user.id, name: user.name, home: user.present === true, asleep: user.asleep === true,
      })), Date.now());
    } catch (error: any) {
      this.log('Protect could not see who is home:', error.message);
    }
  }

  private async tick() {
    await this.readPeople();
    this.engine.tick(Date.now(), this.minutes());
  }

  private minutes(): number {
    const [hours, minutes] = new Date().toLocaleTimeString('en-GB', {
      timeZone: this.homey.clock.getTimezone(), hour: '2-digit', minute: '2-digit',
    }).split(':').map(Number);
    return hours * 60 + minutes;
  }

  private waitForEntry() {
    this.homey.clearTimeout(this.entryTimer);
    const until = this.engine.entryUntil;
    if (until === null) return;
    this.entryTimer = this.homey.setTimeout(() => {
      this.engine.tick(Date.now(), this.minutes());
    }, Math.max(0, until - Date.now()) + 50);
  }

  private onEvent(event: ProtectEvent, cameras: string[]) {
    const waiting: Waiting = { event };
    const holding = this.queue.filter((item) => item.picture).length;
    // Taken now, because in a minute there is nothing to see anymore
    if (cameras.length > 0 && holding < (event.is_alarm ? 2 * MAX_PICTURES : MAX_PICTURES)) waiting.picture = this.takePicture(cameras);
    else event.has_picture = false;

    this.queue.push(waiting);
    if (this.queue.length > MAX_EVENTS) {
      const index = this.queue.findIndex((item) => !item.event.is_alarm);
      this.queue.splice(Math.max(0, index), 1);
    }
    this.report(event.is_alarm || URGENT.includes(event.type) ? 0 : this.reportSeconds * 1000);
  }

  private async takePicture(cameras: string[]): Promise<{ camera: string; data: Buffer } | null> {
    for (const camera of cameras) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const devices = await this.homeyApi.devices.getDevices();
        const images: any[] = devices[camera]?.images ?? [];
        const image = images.find((item) => /snapshot|still|live|current/i.test(`${item.id} ${item.title ?? ''}`)) ?? images[0];
        const url = image?.imageObj?.url;
        if (url) {
          // eslint-disable-next-line no-await-in-loop
          const base = await this.homeyApi.baseUrl;
          // eslint-disable-next-line no-await-in-loop
          const { data } = await axios.get(new URL(url, base).toString(), {
            responseType: 'arraybuffer', timeout: 15000, maxContentLength: MAX_PICTURE_BYTES,
          });
          return { camera, data: Buffer.from(data) };
        }
      } catch (error: any) {
        this.log('Protect could not take a picture:', error.message);
      }
    }
    return null;
  }

  private alarmStarted(event: ProtectEvent) {
    this.store();
    this.sirens(true, event).catch((error) => this.log('Protect could not sound a siren:', error.message));
    const name = event.name ?? 'Homey';
    this.onAlarm(name, event.type);

    const text = TEXTS[event.type] ?? TEXTS.other;
    const isDutch = this.homey.i18n.getLanguage() === 'nl';
    const message = `${name} ${isDutch ? text.nl : text.en}.`;
    // Until there are push notifications: Homey's own timeline, and every screen that is on
    this.homey.notifications.createNotification({ excerpt: `**Protect:** ${message}` }).catch(() => {});
    this.homey.api.realtime('hdashboards:persistent-notification', { message: `Alarm: ${message}` });
  }

  private alarmStopped() {
    this.store();
    this.homey.clearTimeout(this.sirenTimer);
    this.sirens(false).catch((error) => this.log('Protect could not stop a siren:', error.message));
  }

  private async sirens(on: boolean, event?: ProtectEvent) {
    const safety = event !== undefined && ['smoke', 'water', 'co'].includes(event.type);
    const ids = this.engine.deviceIds.filter((id) => {
      const device = this.engine.device(id)!;
      return device.role === 'siren' && (!on || safety || device.modes.includes(this.engine.mode));
    });
    if (ids.length === 0) return;

    if (on) {
      this.homey.clearTimeout(this.sirenTimer);
      // Long enough to scare someone off, and to be allowed almost anywhere
      this.sirenTimer = this.homey.setTimeout(() => this.sirens(false).catch(() => {}), SIREN_MS);
    }

    const devices = await this.homeyApi.devices.getDevices();
    await Promise.all(ids.map(async (id) => {
      const device = devices[id];
      const capability = ['onoff', 'alarm_generic'].find((name) => device?.capabilitiesObj?.[name]?.setable);
      if (capability) await device.setCapabilityValue({ capabilityId: capability, value: on });
    }));
  }

  // Reports after at most this long; an earlier appointment stays
  private report(delay: number) {
    if (!this.active) return;
    const at = Date.now() + delay;
    if (this.reportTimer && this.reportAt <= at) return;
    this.homey.clearTimeout(this.reportTimer);
    this.reportAt = at;
    this.reportTimer = this.homey.setTimeout(() => {
      this.reportTimer = undefined;
      this.send();
    }, delay);
  }

  private async send() {
    if (this.reporting) {
      this.report(1000);
      return;
    }
    this.reporting = true;
    const sent = this.queue.slice(0, EVENTS_PER_REPORT);
    const mode = this.engine.unsentMode;
    const { devicesChanged } = this;
    this.devicesChanged = false;
    let next = REPORT_EVERY_MS;

    try {
      const { data } = await axios.post(`${SERVER}/sync`, {
        timezone: this.homey.clock.getTimezone(),
        companion_version: this.homey.app.manifest.version,
        devices_changed: devicesChanged,
        devices: this.engine.deviceIds.map((id) => ({ id, ...this.engine.states.get(id) })),
        people: this.engine.peopleToReport(),
        mode,
        events: sent.map((item) => item.event),
      }, { headers: this.headers(), timeout: 30000 });

      this.queue = this.queue.filter((item) => !sent.includes(item));
      if (this.engine.unsentMode === mode) this.engine.unsentMode = null;
      this.store();

      if (!data?.active) {
        this.stop();
        return;
      }
      if (data.version !== this.version || devicesChanged) this.refresh();
      this.upload(sent.filter((item) => data.pictures?.includes(item.event.id)));
      if (this.queue.length > 0) next = 1000;
    } catch (error: any) {
      this.devicesChanged = this.devicesChanged || devicesChanged;
      next = RETRY_MS;
      this.log('Protect could not report:', error.message);
      // The server does not take these, so sending them again does not help
      if (error.response?.status === 422) {
        this.log('Refused:', JSON.stringify(error.response.data).slice(0, 500));
        this.queue = this.queue.filter((item) => !sent.includes(item));
      }
    } finally {
      this.reporting = false;
      this.report(next);
    }
  }

  private async upload(items: Waiting[]) {
    for (const { event, picture } of items) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const taken = await picture;
        if (taken) {
          // eslint-disable-next-line no-await-in-loop
          await axios.post(`${SERVER}/events/${event.id}/picture`, taken.data, {
            headers: { ...this.headers(), 'x-camera-id': taken.camera, 'Content-Type': 'image/jpeg' },
            timeout: 30000,
            maxBodyLength: MAX_PICTURE_BYTES,
          });
        }
      } catch (error: any) {
        this.log('Protect could not send a picture:', error.message);
      }
    }
  }

  private headers() {
    return { 'x-api-key': this.homey.settings.get('key'), 'x-homey-id': this.homeyId };
  }

  private store(setup?: Setup) {
    const before = this.homey.settings.get(STORED);
    if (!setup && !before) return;
    const {
      mode, modeSince, alarmSince, unsentMode,
    } = this.engine;
    this.homey.settings.set(STORED, {
      setup: setup ?? before.setup, mode, modeSince, alarmSince, unsentMode,
    });
  }
}
