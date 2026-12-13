// Executed in its own process group by integration.test.mjs so even a hung
// session or local renderer can be killed by the supervisor.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const commands = Array.from({ length: 64 }, (_, tic) => Object.freeze({
  seq: tic + 1,
  forward: tic < 45 ? 35 : -20,
  side: tic % 24 < 12 ? 15 : -15,
  turn: tic % 32 < 16 ? 448 : -320,
  buttons: tic % 7 === 0 ? 1 : tic === 44 ? 2 : 0,
}));
const { DHT_BOOTSTRAP: bootstrap, STATE_DIR: stateDir, DOOM_ENGINE: binary, DOOM_WAD: wad } = process.env;
const rightPid = Number(process.env.INTEGRATION_RIGHT_PID);
const sparePid = Number(process.env.INTEGRATION_SPARE_PID);

async function run(mode, execute) {
  const { openSession } = await import('../session/index.mjs');
  console.log(`opening ${mode} session`);
  const session = await openSession({ mode, bootstrap, stateDir, binary, wad });
  try {
    await execute(session);
  } finally {
    await session.close();
  }
  console.log(`verified ${mode} session`);
}

function checkFrame(frame, command, source, reference) {
  const where = `${source} tic ${command.seq}`;
  assert.equal(frame.seq, command.seq, `${where}: frame ID`);
  assert.ok(Buffer.isBuffer(frame.indices), `${where}: expected indexed Buffer`);
  assert.equal(frame.indices.length, 320 * 200, `${where}: indexed length`);
  assert.ok(Buffer.isBuffer(frame.palette), `${where}: expected palette Buffer`);
  assert.equal(frame.palette.length, 256 * 3, `${where}: palette length`);
  assert.equal(frame.timing.source, source, `${where}: source assignment`);
  assert.ok(Number.isFinite(frame.timing.elapsedMs) && frame.timing.elapsedMs >= 0, `${where}: elapsedMs`);
  if (source === 'split' || source === 'spare') {
    for (const tile of ['leftMs', 'rightMs']) {
      assert.ok(Number.isFinite(frame.timing[tile]) && frame.timing[tile] >= 0, `${where}: ${tile}`);
    }
  }
  if (reference) {
    assert.ok(frame.indices.equals(reference.indices), `${where}: indexed pixels differ from local full`);
    assert.ok(frame.palette.equals(reference.palette), `${where}: palette differs from local full`);
  }
}

async function whileSuspended(pid, execute) {
  process.kill(pid, 'SIGSTOP');
  try {
    await execute();
  } finally {
    process.kill(pid, 'SIGCONT');
  }
}

if (process.argv[2] === '--run-native-session') {
  for (const pid of [rightPid, sparePid]) assert.ok(Number.isSafeInteger(pid) && pid > 1, 'invalid worker PID');

  const references = [];
  await run('local', async session => {
    for (const command of commands) {
      const frame = await session.step(command);
      checkFrame(frame, command, 'local');
      references.push({ indices: Buffer.from(frame.indices), palette: Buffer.from(frame.palette) });
    }
    const hashes = new Set(references.map(frame => createHash('sha256').update(frame.indices).digest('hex')));
    assert.ok(hashes.size > 4, 'moving sequence should not yield static renderer output');
  });

  for (const mode of ['full', 'split']) {
    await run(mode, async session => {
      for (const command of commands) {
        checkFrame(await session.step(command), command, mode, references[command.seq - 1]);
      }
    });
  }

  await run('recovery', async session => {
    const compare = (frame, command, source) => checkFrame(frame, command, source, references[command.seq - 1]);
    async function stepRange(start, end, source) {
      for (const command of commands.slice(start, end)) compare(await session.step(command), command, source);
    }

    await stepRange(0, 4, 'split'); // both right peers connected and warmed
    // Before the switch, the primary must make progress without spare responses.
    await whileSuspended(sparePid, () => stepRange(4, 8, 'split'));
    await stepRange(8, 31, 'split');

    const before = commands[31];
    const after = commands[32];
    const pending = session.step(before);
    // Attach a handler immediately, even if useSpare unexpectedly throws.
    pending.catch(() => {});
    session.useSpare();
    const [lastPrimary, firstSpare] = await Promise.all([pending, session.step(after)]);
    compare(lastPrimary, before, 'split'); // assignment captured at submit, not completion
    compare(firstSpare, after, 'spare');

    // A changed source label alone cannot pass: no new primary responses are
    // possible while its worker CLI is stopped, yet the same session must step.
    await whileSuspended(rightPid, () => stepRange(33, 37, 'spare'));
    await stepRange(37, commands.length, 'spare');
  });
}
