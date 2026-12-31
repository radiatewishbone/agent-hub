import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createBrowserLive } from '../src/browser-live.mjs';

function panel(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const pictures = [];
  let event;
  const browser = {
    status: () => ({ running: true, viewport: { width: 800, height: 600 } }),
    setLive(live) { event = live.event; },
    send(method, params) { calls.push([method, params]); },
    passDialog() {},
  };
  const live = createBrowserLive({ browser, isOwnerPage: () => true, isLocal: () => true, upgradable: true });
  t.after(() => live.shutdown());
  const socket = Object.assign(new EventEmitter(), {
    setTimeout() {}, setNoDelay() {}, end() {}, destroy() {},
    write(frame) { if (frame[0] === 0x82) pictures.push(frame.subarray(2)); },
  });
  const headers = { host: 'localhost', origin: 'http://localhost', upgrade: 'websocket',
    'sec-websocket-version': '13', 'sec-websocket-key': Buffer.alloc(16).toString('base64') };
  live.handleUpgrade({ method: 'GET', headers }, socket, Buffer.alloc(0));
  const say = (message) => {
    const body = Buffer.from(JSON.stringify(message));
    socket.emit('data', Buffer.concat([Buffer.from([0x81, 0x80 | body.length, 0, 0, 0, 0]), body]));
  };
  const watch = (on) => say({ type: 'watch', on, width: 800 });
  watch(true);
  return { calls, pictures, event, watch, say, socket };
}

const jpeg = Buffer.from('ffd8ffc00011080258032003', 'hex');
const frame = { data: jpeg.toString('base64'), sessionId: 1 };

test('a silent screencast gets one fresh start at the same size and can still deliver a picture', (t) => {
  const { calls, pictures, event } = panel(t);
  assert.equal(calls[0][0], 'Page.startScreencast');
  t.mock.timers.tick(2_000);
  assert.deepEqual(calls, [calls[0], ['Page.stopScreencast', undefined], calls[0]]);
  t.mock.timers.tick(60_000);
  assert.equal(calls.length, 3);
  event('Page.screencastFrame', frame);
  assert.deepEqual(pictures, [jpeg]);
});

test('a page that has come to rest is looked at once more, for a change Chromium left out without a word, and then left alone', (t) => {
  const { calls, pictures, event, say } = panel(t);
  const starts = () => calls.filter(([method]) => method === 'Page.startScreencast').length;
  const picture = (n, width = 800) => {
    const data = Buffer.concat([jpeg, Buffer.from([n])]);
    data.writeUInt16BE(width, 9);
    event('Page.screencastFrame', { data: data.toString('base64'), sessionId: n });
    say({ type: 'drawn' });
  };
  // One after the other, so there is never more than one open here.
  picture(1);
  t.mock.timers.tick(999);
  picture(2);
  t.mock.timers.tick(999);
  assert.equal(starts(), 1, 'a page that moves is left alone');
  t.mock.timers.tick(1);
  assert.equal(starts(), 2);
  picture(3); // Here it is, the change that was left out.
  assert.equal(pictures.length, 3);
  t.mock.timers.tick(1_000);
  assert.equal(starts(), 3);
  picture(4, 400); // A fresh start can begin with a smaller one.
  t.mock.timers.tick(150);
  assert.equal(starts(), 4);
  picture(3);
  t.mock.timers.tick(60_000);
  assert.equal(starts(), 4, 'nothing new, so nothing more to look for');
});

for (const action of ['unwatch', 'disconnect', 'room.closed', 'room.connected', 'room.resized']) {
  test(`the first picture deadline is cancelled on ${action}`, (t) => {
    const { calls, event, watch, socket } = panel(t);
    t.mock.timers.tick(1_000);
    if (action === 'unwatch') watch(false);
    else if (action === 'disconnect') socket.emit('close');
    else event(action, {});
    const before = calls.length;
    t.mock.timers.tick(1_000);
    assert.equal(calls.length, before);
    t.mock.timers.tick(1_000);
    const replaced = action === 'room.connected' || action === 'room.resized';
    assert.equal(calls.length, before + (replaced ? 2 : 0));
  });
}

test('a screenshot suspends recovery and its pictures stay out of the viewer', (t) => {
  const { calls, event, pictures } = panel(t);
  event('room.posing', { on: true });
  t.mock.timers.tick(2_000);
  assert.equal(calls.length, 1);
  event('Page.screencastFrame', frame);
  assert.deepEqual(pictures, []);
  assert.equal(calls.at(-1)[0], 'Page.screencastFrameAck');
  event('room.posing', { on: false });
  t.mock.timers.tick(150);
  assert.equal(calls.length, 4);
  t.mock.timers.tick(2_000);
  assert.equal(calls.length, 6);
});

test('the second look for a change Chromium left out also comes when an older picture still arrives', (t) => {
  const { calls, event, say } = panel(t);
  const starts = () => calls.filter(([method]) => method === 'Page.startScreencast').length;
  const picture = (sessionId) => event('Page.screencastFrame', { data: Buffer.concat([jpeg, Buffer.from([sessionId])]).toString('base64'), sessionId });
  picture(1);
  picture(2);
  say({ type: 'drawn' });
  say({ type: 'drawn' });
  t.mock.timers.tick(100);
  picture(3);
  say({ type: 'drawn' });
  t.mock.timers.tick(149);
  assert.equal(starts(), 1);
  t.mock.timers.tick(1);
  assert.equal(starts(), 2);
  event('Page.screencastFrame', { data: Buffer.concat([jpeg, Buffer.from([3])]).toString('base64'), sessionId: 1 });
  t.mock.timers.tick(60_000);
  assert.equal(starts(), 2, 'once is enough for a page that stands still');
});
