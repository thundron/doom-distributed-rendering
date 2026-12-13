// Real HTTP and WebSocket traffic against the viewer, with a second native
// renderer as an idle reference. No browser binary or fake session required.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { within } from './native-harness.mjs';

const digest = indices => createHash('sha256').update(indices).digest('hex');

if (process.argv[2] === '--run-native-viewer') {
  const { createViewerServer } = await import('../app/server.mjs');
  const { decodeFrame, keyMask } = await import('../app/protocol.mjs');
  const { createEngine } = await import('../transport/engine.mjs');
  const { default: WebSocket } = await import('ws');
  const binary = process.env.DOOM_ENGINE;
  const wad = process.env.DOOM_WAD;

  const idle = new Map();
  const engine = await createEngine({ role: 'full', binary, wad });
  try {
    for (let seq = 1; seq <= 64; seq++) {
      const frame = await engine.step({ seq, forward: 0, side: 0, turn: 0, buttons: 0 });
      assert.equal(frame.seq, seq);
      idle.set(seq, digest(frame.indices));
    }
  } finally {
    await engine.close();
  }
  console.log('idle native reference ready');

  const { server, close } = createViewerServer({ mode: 'local', host: '127.0.0.1', binary, wad });
  let ws;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const authority = `127.0.0.1:${server.address().port}`;
    const response = await fetch(`http://${authority}/`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /<canvas\b/i);
    ws = new WebSocket(`ws://${authority}/play`, { origin: `http://${authority}` });

    await within(new Promise((resolve, reject) => {
      let ready = false;
      let previousSeq = 0;
      let pressedAt = 0;
      let releasedAt = 0;
      let different = 0;
      const send = msg => ws.send(JSON.stringify(msg));
      ws.on('error', reject);
      ws.once('close', (code, reason) => reject(new Error(`Viewer socket closed at tic ${previousSeq}: ${code} ${reason}`)));
      ws.on('message', (data, binary) => {
        try {
          if (!binary) {
            const status = JSON.parse(data.toString());
            if (status.type === 'ready') {
              assert.equal(status.mode, 'local');
              ready = true;
            }
            return;
          }
          assert.ok(ready, 'viewer should be ready before presenting a frame');
          const frame = decodeFrame(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength), previousSeq);
          assert.ok(frame && frame.seq > previousSeq, 'viewer frame IDs must increase');
          assert.equal(frame.source, 'local');
          assert.ok(Number.isFinite(frame.elapsedMs) && frame.elapsedMs >= 0, 'controller-to-frame latency');
          previousSeq = frame.seq;
          if (!pressedAt && frame.seq >= 4) {
            assert.equal(digest(frame.indices), idle.get(frame.seq), 'before keydown, match idle reference');
            pressedAt = frame.seq;
            send({ type: 'input', keys: keyMask(['KeyW', 'ArrowLeft', 'Space']) });
          } else if (pressedAt && !releasedAt) {
            assert.ok(idle.has(frame.seq), 'movement comparison must be at equal tics');
            if (digest(frame.indices) !== idle.get(frame.seq)) different++;
            if (frame.seq >= pressedAt + 18) {
              assert.ok(different >= 3, 'viewer keydown should affect native rendered output');
              releasedAt = frame.seq;
              send({ type: 'input', keys: 0 });
            }
          }
          // Play the browser's role in flow control: acknowledge each painted frame.
          send({ type: 'painted', seq: frame.seq });
          if (releasedAt && frame.seq >= releasedAt + 5) {
            console.log(`verified viewer keydown at ${pressedAt}, keyup at ${releasedAt}, and frames through ${frame.seq}`);
            resolve();
          }
        } catch (error) {
          reject(error);
        }
      });
    }), 10_000, 'viewer ready/input/painted frame flow');
  } finally {
    ws?.terminate();
    await close();
  }
}
