'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { ProtectEngine, isWatched } = require('../.homeybuild/lib/protect/engine');

const START = 1_800_000_000_000;
const NOON = 12 * 60;

function house(overrides = {}) {
  const events = [];
  const log = [];
  const engine = new ProtectEngine({
    event: (event, cameras) => events.push({ ...event, cameras }),
    alarmStarted: (event) => log.push(`alarm:${event.type}:${event.name}`),
    alarmStopped: () => log.push('stopped'),
    modeChanged: (mode) => log.push(mode),
  });
  const device = (id, role, modes, more = {}) => ({
    id, name: id, role, modes, camera_ids: [], store_pictures: true, indoor: false, ...more,
  });
  const setup = {
    active: true,
    version: 1,
    mode: 'home',
    mode_since: START - 1000,
    arming_until: null,
    alarm: false,
    alarm_stopped_at: null,
    settings: {
      exit_delay: 45, entry_delay: 30, auto_away: true, auto_home: true, night_start: '23:00', night_end: '07:00', ...overrides,
    },
    devices: [
      device('door', 'door', ['night', 'away'], { camera_ids: ['porch'] }),
      device('window', 'window', ['night', 'away']),
      device('hall', 'motion', ['away'], { camera_ids: ['indoor'] }),
      device('porch', 'camera', []),
      device('indoor', 'camera', [], { indoor: true }),
      device('smoke', 'smoke', ['off', 'home', 'night', 'away']),
    ],
    excluded_people: ['guest'],
  };
  engine.apply(setup);
  log.length = 0;
  engine.setPeople([{ id: 'emma', name: 'Emma', home: true, asleep: false }, { id: 'guest', name: 'Guest', home: false, asleep: false }], START);
  return {
    engine, events, log, setup, types: () => events.map((event) => event.type),
  };
}

const people = (emma, guest = false) => [{ id: 'emma', name: 'Emma', home: emma, asleep: false }, { id: 'guest', name: 'Guest', home: guest, asleep: false }];

test('a door that opens while someone is home is an event, not an alarm', () => {
  const { engine, events, log } = house();
  engine.capability('door', 'alarm_contact', true, START);
  engine.capability('door', 'alarm_contact', true, START + 10);
  engine.capability('door', 'alarm_contact', false, START + 1000);
  assert.deepEqual(events.map((event) => [event.type, event.is_alarm, event.cameras]), [['opened', false, ['porch']], ['closed', false, []]]);
  assert.deepEqual(events[0].people_home, ['Emma']);
  assert.deepEqual(log, []);
});

test('whoever comes in has time to switch Protect off', () => {
  const { engine, log, types } = house();
  engine.setMode('away', null, START);
  engine.capability('door', 'alarm_contact', true, START + 1000);
  engine.capability('hall', 'alarm_motion', true, START + 5000);
  engine.setMode('off', 'Emma', START + 20000);
  engine.tick(START + 40000, NOON);
  assert.deepEqual(log, ['away', 'off']);
  assert.deepEqual(types(), ['mode', 'opened', 'motion', 'mode']);
});

test('without that the alarm goes off when the time is over, with a picture', () => {
  const { engine, events, log } = house();
  engine.setMode('away', null, START);
  engine.capability('door', 'alarm_contact', true, START + 1000);
  engine.tick(START + 30000, NOON);
  assert.deepEqual(log, ['away']);
  engine.tick(START + 31000, NOON);
  assert.deepEqual(log, ['away', 'alarm:alarm:door']);
  assert.deepEqual([events.at(-1).is_alarm, events.at(-1).cameras], [true, ['porch']]);
});

test('a door that is muted while someone comes in sounds no alarm', () => {
  const { engine, log, setup } = house();
  engine.setMode('away', null, START);
  engine.capability('door', 'alarm_contact', true, START + 1000);
  engine.apply({ ...setup, version: 2, devices: setup.devices.map((device) => (device.id === 'door' ? { ...device, modes: [] } : device)) });
  assert.equal(engine.entryUntil, null);
  engine.tick(START + 40000, NOON);
  assert.deepEqual(log, ['away']);
});

test('what else went off while someone comes in still sounds the alarm', () => {
  const { engine, log, setup } = house();
  engine.setMode('away', null, START);
  engine.capability('door', 'alarm_contact', true, START + 1000);
  engine.capability('hall', 'alarm_motion', true, START + 2000);
  engine.apply({ ...setup, version: 2, devices: setup.devices.map((device) => (device.id === 'door' ? { ...device, modes: [] } : device)) });
  engine.tick(START + 30000, NOON);
  assert.deepEqual(log, ['away']);
  engine.tick(START + 31000, NOON);
  assert.deepEqual(log, ['away', 'alarm:alarm:hall']);
});

test('a window or movement without a door sounds the alarm at once, and only once', () => {
  const { engine, log } = house();
  engine.setMode('away', null, START);
  engine.capability('window', 'alarm_contact', true, START + 1000);
  engine.capability('hall', 'alarm_motion', true, START + 2000);
  assert.deepEqual(log, ['away', 'alarm:opened:window']);
});

test('a window breaks through the time someone has to come in', () => {
  const { engine, log } = house();
  engine.setMode('away', null, START);
  engine.capability('door', 'alarm_contact', true, START + 1000);
  engine.capability('window', 'alarm_contact', true, START + 2000);
  assert.deepEqual(log.at(-1), 'alarm:opened:window');
});

test('there is time to leave', () => {
  const { engine, log } = house();
  engine.setMode('away', null, START, true);
  engine.capability('hall', 'alarm_motion', true, START + 10000);
  assert.deepEqual(log, ['away']);
  engine.capability('hall', 'alarm_motion', true, START + 100000);
  assert.deepEqual(log, ['away', 'alarm:motion:hall']);
});

test('smoke warns in every mode', () => {
  const { engine, log } = house();
  engine.setMode('off', null, START);
  engine.capability('smoke', 'alarm_smoke', true, START + 1000);
  assert.deepEqual(log, ['off', 'alarm:smoke:smoke']);
});

test('the house goes to away when the last one leaves and back when they return', () => {
  const { engine, log, types } = house();
  engine.setPeople(people(false), START + 1000);
  engine.setPeople(people(true), START + 2000);
  assert.deepEqual(log, ['away', 'home']);
  assert.deepEqual(types(), ['left', 'mode', 'arrived', 'mode']);
});

test('coming home does not silence an alarm', () => {
  const { engine, log } = house();
  engine.setPeople(people(false), START + 1000);
  engine.capability('window', 'alarm_contact', true, START + 2000);
  engine.setPeople(people(true), START + 3000);
  assert.deepEqual(log, ['away', 'alarm:opened:window', 'home']);
  engine.setMode('off', null, START + 4000);
  assert.equal(log.at(-1), 'stopped');
});

test('someone who is left out does not show, but the indoor camera respects them', () => {
  const { engine, events, log } = house();
  engine.setPeople(people(false, true), START + 1000);
  assert.deepEqual(log, ['away']);
  assert.ok(!JSON.stringify(events).includes('Guest'));
  engine.capability('indoor', 'alarm_motion', true, START + 2000);
  assert.deepEqual([events.at(-1).type, events.at(-1).has_picture], ['motion', false]);
  assert.equal(engine.peopleToReport()[1].home, false);

  engine.setPeople(people(false, false), START + 3000);
  engine.capability('indoor', 'alarm_motion', true, START + 100000);
  assert.deepEqual(events.at(-1).cameras, ['indoor']);
});

test('the night starts and ends by itself, and a choice in between stays', () => {
  const { engine, log } = house();
  engine.tick(START, 22 * 60 + 59);
  engine.tick(START + 60000, 23 * 60);
  assert.deepEqual(log, ['night']);
  engine.setMode('home', 'Emma', START + 70000);
  engine.tick(START + 80000, 30);
  assert.deepEqual(log, ['night', 'home']);
  engine.setMode('night', 'Emma', START + 90000);
  engine.tick(START + 100000, 7 * 60);
  assert.deepEqual(log.at(-1), 'home');
});

test('a mode from the app wins when it was chosen later, and stopping there stops the alarm', () => {
  const { engine, log, setup } = house();
  engine.setMode('away', null, START);
  engine.apply(setup);
  assert.equal(engine.mode, 'away');
  engine.capability('window', 'alarm_contact', true, START + 1000);
  engine.apply({ ...setup, alarm: false, alarm_stopped_at: START });
  assert.notEqual(engine.alarmSince, null);
  engine.apply({
    ...setup, mode: 'off', mode_since: START + 5000, alarm_stopped_at: START + 5000,
  });
  assert.deepEqual(log.slice(-2), ['off', 'stopped']);
  assert.equal(engine.unsentMode, null);
});

test('movement that goes on is one event, and an empty battery is told once', () => {
  const { engine, types } = house();
  engine.setMode('off', null, START);
  for (let i = 0; i < 10; i++) engine.capability('hall', 'alarm_motion', true, START + i * 5000);
  engine.capability('hall', 'measure_battery', 14, START);
  engine.capability('hall', 'measure_battery', 16, START + 1);
  engine.capability('hall', 'measure_battery', 13, START + 2);
  assert.deepEqual(types(), ['mode', 'motion', 'battery']);
});

test('cameras name what they see in many ways', () => {
  assert.ok(isWatched('camera', 'alarm_motion') && isWatched('camera', 'alarm_person') && isWatched('camera', 'alarm_motion.vehicle'));
  assert.ok(!isWatched('camera', 'alarm_recording') && !isWatched('camera', 'last_motion_at') && !isWatched('door', 'alarm_motion'));
});

test('a sensor gets its own picture right after its camera took one for itself', () => {
  const { engine, events } = house();
  engine.capability('porch', 'alarm_motion', true, START);
  engine.capability('door', 'alarm_contact', true, START + 5000);
  assert.deepEqual(events.map((event) => [event.device_id, event.cameras]), [['porch', ['porch']], ['door', ['porch']]]);

  // Opened again within half a minute: one picture is enough
  engine.capability('door', 'alarm_contact', false, START + 6000);
  engine.capability('door', 'alarm_contact', true, START + 8000);
  assert.deepEqual([events.at(-1).type, events.at(-1).has_picture], ['opened', false]);
});
