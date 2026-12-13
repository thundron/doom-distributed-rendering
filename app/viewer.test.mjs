import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodeFrame, KEY, PIXELS } from './protocol.mjs';

function frame(seq, source = 'split') {
  const palette = Buffer.alloc(768);
  palette.set([25, 30, 200], 3 * 255);
  return encodeFrame({ seq, indices: Buffer.alloc(PIXELS, 255), palette,
    timing: { source, leftMs: 2, rightMs: 6 } }, seq, 7.5).buffer;
}

class Element extends EventTarget {
  focus() {}
}

function emit(target, type, fields = {}) {
  const event = Object.assign(new Event(type, { cancelable: true }), fields);
  target.dispatchEvent(event);
  return event;
}

test('viewer paints indexed pixels before credit, holds last good image and sends keyboard state/spare requests', async () => {
  // Minimal DOM/RAF harness: it executes the production browser module, not a
  // second implementation. The WS integration tests exercise the real server.
  const elements = new Map();
  const document = new EventTarget();
  const get = document.getElementById = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const painted = [];
  get('game').getContext = () => ({
    createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: ({ data }) => painted.push(data.slice()),
  });
  const sockets = [];
  class WebSocket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor(url) { super(); this.url = url; sockets.push(this); }
    send(data) { this.sent.push(JSON.parse(data)); }
    close(code = 1000, reason = '') {
      this.readyState = 3;
      emit(this, 'close', { code, reason });
    }
  }
  let raf;
  const window = new EventTarget();
  Object.assign(globalThis, { document, window, WebSocket, location: { host: 'localhost:8080' },
    HTMLButtonElement: Element, requestAnimationFrame: (fn) => { raf = fn; } });
  await import('./viewer.mjs');
  const [ws] = sockets;
  assert.equal(ws.url, 'ws://localhost:8080/play');
  emit(ws, 'message', { data: JSON.stringify({ type: 'ready', mode: 'recovery', text: 'Playing' }) });
  assert.equal(get('spare').hidden, false);
  assert.equal(emit(window, 'keydown', { code: 'KeyW' }).defaultPrevented, true);
  emit(window, 'keydown', { code: 'ArrowUp' });
  emit(window, 'keyup', { code: 'KeyW' });
  assert.deepEqual(ws.sent, [{ type: 'input', keys: KEY.forward }]);
  emit(window, 'blur');
  emit(get('spare'), 'click');
  assert.deepEqual(ws.sent.slice(1), [{ type: 'input', keys: 0 }, { type: 'spare' }]);

  raf(0);
  emit(ws, 'message', { data: frame(2, 'spare') });
  assert.equal(painted.length, 0);
  raf(1000);
  assert.deepEqual(ws.sent.at(-1), { type: 'painted', seq: 2 });
  assert.equal(painted[0].length, PIXELS * 4);
  assert.deepEqual([...painted[0].slice(0, 4)], [25, 30, 200, 255]);
  assert.deepEqual([...painted[0].slice(-4)], [25, 30, 200, 255]);
  assert.equal(get('source').textContent, 'spare / 2');
  assert.equal(get('elapsed').textContent, '7.5 ms');
  assert.equal(get('tiles').textContent, '2.0 ms / 6.0 ms');
  assert.equal(get('skew').textContent, '4.0 ms');
  assert.equal(get('fps').textContent, '1.0 fps');

  emit(ws, 'message', { data: frame(1) });
  raf(2000);
  assert.equal(get('fps').textContent, '0.0 fps');
  assert.equal(painted.length, 1);
  emit(ws, 'message', { data: new ArrayBuffer(99) });
  raf(3000);
  assert.match(get('status').textContent, /Disconnected: Invalid frame size/);
  assert.equal(painted.length, 1);
  assert.equal(get('source').textContent, 'spare / 2');

  emit(get('connect'), 'click');
  const replacement = sockets[1];
  emit(replacement, 'message', { data: JSON.stringify({ type: 'ready', mode: 'split', text: 'Playing' }) });
  assert.equal(get('spare').hidden, true);
  emit(replacement, 'message', { data: frame(1) });
  raf(4000);
  assert.equal(painted.length, 2);
  assert.equal(get('source').textContent, 'split / 1');
});
