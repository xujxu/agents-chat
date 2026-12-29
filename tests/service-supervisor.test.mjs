// scripts/service-supervisor.mjs (the Linux service for automatic failover), with fake app, agent, tunnel and
// snapshot processes. Linux only: the supervisor stops children by process group, as it does under systemd.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { supervise } from '../scripts/service-supervisor.mjs';

const skip = process.platform === 'win32' ? 'Linux only (process groups)' : false;

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function until(what, fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > end) throw new Error(`Timed out waiting: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const running = [];
afterEach(async () => {
  for (const s of running.splice(0)) await s.stop();
});

// envText null: no .env.local yet.
function setup(envText, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'supervisor-'));
  const envFile = path.join(dir, '.env.local');
  const stateFile = path.join(dir, 'agent-state.json');
  const decisionFile = path.join(dir, 'decision');
  const modeFile = path.join(dir, 'mode');
  if (envText !== null) fs.writeFileSync(envFile, envText);
  const pidsFile = (name) => path.join(dir, `${name}.pids`);
  const record = (name) => `fs.appendFileSync(${JSON.stringify(pidsFile(name))}, process.pid + '\\n');`;
  const script = (name, body) => {
    const file = path.join(dir, `${name}.mjs`);
    fs.writeFileSync(file, `import fs from 'node:fs';\nimport { spawn } from 'node:child_process';\n${record(name)}\n${body}\n`);
    return file;
  };
  // The app starts a process of its own (like the agents it runs); stopping the app must stop it too.
  const app = script('app', `const g = spawn(process.execPath, ['-e', ${JSON.stringify(`${record('grandchild')} setInterval(() => {}, 1000);`)}], { stdio: 'ignore' });
setInterval(() => {}, 1000);`);
  // Like cli.mjs agent: updatedAt when a tick finishes, aliveAt as a heartbeat. Mode 'hang': ticks stop finishing
  // (heartbeat only); 'freeze': the process stops writing anything.
  const agent = script('agent', `let d = 'unknown';
let updatedAt = new Date().toISOString();
setInterval(() => {
  let mode = '';
  try { mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim(); } catch {}
  if (mode === 'freeze') return;
  if (mode !== 'hang') {
    try { d = fs.readFileSync(${JSON.stringify(decisionFile)}, 'utf8').trim(); } catch { d = 'unknown'; }
    updatedAt = new Date().toISOString();
  }
  fs.writeFileSync(${JSON.stringify(stateFile + '.tmp')}, JSON.stringify({ pid: process.pid, decision: d, updatedAt, aliveAt: new Date().toISOString() }));
  fs.renameSync(${JSON.stringify(stateFile + '.tmp')}, ${JSON.stringify(stateFile)});
}, 20);`);
  const tunnel = script('tunnel', `fs.appendFileSync(${JSON.stringify(path.join(dir, 'tunnel.args'))}, process.argv.slice(2).join(' ') + '\\n');
setInterval(() => {}, 1000);`);
  const snapshot = script('snapshot', '');
  const logs = [];
  const s = supervise({
    envFile,
    stateFile,
    appCommand: () => [process.execPath, [app], { stdio: 'ignore' }],
    agentCommand: () => [process.execPath, [agent], { stdio: 'ignore' }],
    snapshotCommand: () => [process.execPath, [snapshot], { stdio: 'ignore' }],
    tunnelCommand: (name) => [process.execPath, [tunnel, 'host', name], { stdio: 'ignore' }],
    pollMs: 50,
    snapshotCheckMs: 100,
    restartDelayMs: 200,
    maxBackoffMs: 400,
    quickRestartMs: 100,
    ...options,
    log: (m) => logs.push(m),
  });
  running.push(s);
  const pids = (name) => {
    try {
      return fs.readFileSync(pidsFile(name), 'utf8').split('\n').filter(Boolean).map(Number);
    } catch {
      return [];
    }
  };
  return {
    s,
    logs,
    pids,
    live: (name) => pids(name).filter(alive),
    setRole: (text) => fs.writeFileSync(envFile, text),
    removeEnv: () => fs.rmSync(envFile),
    decide: (d) => fs.writeFileSync(decisionFile, d),
    agentMode: (m) => fs.writeFileSync(modeFile, m),
    readFile: (name) => fs.readFileSync(path.join(dir, name), 'utf8'),
    stateFile,
  };
}

describe('service supervisor', { skip }, () => {
  test('without automatic failover it runs only the app, and restarts it when it exits', async () => {
    const t = setup('FAILOVER_ROLE=off\n');
    await until('app started', () => t.live('app').length === 1);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(t.pids('agent').length, 0);
    assert.equal(t.pids('tunnel').length, 0);
    process.kill(t.live('app')[0], 'SIGKILL');
    await until('app restarted', () => t.live('app').length === 1 && t.pids('app').length === 2);
    assert.ok(t.logs.some((l) => /The app exited .*restarting it in/.test(l)), t.logs.join('\n'));
  });

  test('with auto, the app runs only while this server\'s agent says serve', async () => {
    const t = setup('FAILOVER_ROLE=auto\nDEV_TUNNEL_URL=https://x.example\n');
    await until('agent started', () => t.live('agent').length === 1);
    // No decision yet, and a state file from another process does not count.
    fs.writeFileSync(t.stateFile, JSON.stringify({ pid: process.pid, decision: 'serve' }));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(t.pids('app').length, 0, 'waits for its own agent');

    t.decide('serve');
    await until('app started on serve', () => t.live('app').length === 1);
    await until('grandchild started', () => t.live('grandchild').length === 1);

    t.decide('standby');
    await until('app and its children stopped on standby', () => t.live('app').length === 0 && t.live('grandchild').length === 0);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(t.pids('app').length, 1, 'stays stopped while standing by');

    t.decide('serve');
    await until('app started again', () => t.live('app').length === 1 && t.pids('app').length === 2);
  });

  test('an unknown decision keeps the app as it is', async () => {
    const t = setup('FAILOVER_ROLE=auto\nDEV_TUNNEL_URL=https://x.example\n');
    t.decide('serve');
    await until('app started', () => t.live('app').length === 1);
    t.decide('unknown');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(t.live('app').length, 1);
  });

  test('restarts the agent when it exits, and treats the old state file as no answer', async () => {
    const t = setup('FAILOVER_ROLE=auto\nDEV_TUNNEL_URL=https://x.example\n');
    t.decide('standby');
    await until('agent started', () => t.live('agent').length === 1);
    process.kill(t.live('agent')[0], 'SIGKILL');
    await until('agent restarted', () => t.live('agent').length === 1 && t.pids('agent').length === 2);
    assert.equal(t.pids('app').length, 0);
  });

  test('switching from auto to backup stops the agent and keeps (or starts) the app; back to auto stops it again on standby', async () => {
    const t = setup('FAILOVER_ROLE=auto\nDEV_TUNNEL_URL=https://x.example\n');
    t.decide('standby');
    await until('agent started', () => t.live('agent').length === 1);
    t.setRole('FAILOVER_ROLE=backup\n');
    await until('agent stopped, app started', () => t.live('agent').length === 0 && t.live('app').length === 1);
    t.setRole('FAILOVER_ROLE=auto\nDEV_TUNNEL_URL=https://x.example\n');
    await until('agent started again', () => t.live('agent').length === 1);
    await until('app stopped on standby', () => t.live('app').length === 0);
  });

  test('with auto and DEV_TUNNEL_NAME, hosts the tunnel only while serving', async () => {
    const t = setup('FAILOVER_ROLE=auto\nDEV_TUNNEL_URL=https://x.example\nDEV_TUNNEL_NAME=my-tunnel\n');
    t.decide('serve');
    await until('tunnel started', () => t.live('tunnel').length === 1);
    assert.equal(t.readFile('tunnel.args').trim(), 'host my-tunnel');
    t.decide('standby');
    await until('tunnel stopped', () => t.live('tunnel').length === 0 && t.live('app').length === 0);
  });

  test('keeps hosting the tunnel when disable-auto changes the role from auto to backup', async () => {
    const t = setup('FAILOVER_ROLE=auto\nDEV_TUNNEL_URL=https://x.example\nDEV_TUNNEL_NAME=my-tunnel\n');
    t.decide('serve');
    await until('tunnel started', () => t.live('tunnel').length === 1);
    const [tunnelPid] = t.live('tunnel');
    const [appPid] = t.live('app');
    t.setRole('FAILOVER_ROLE=backup\nDEV_TUNNEL_NAME=my-tunnel\n');
    await until('agent stopped', () => t.live('agent').length === 0);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(t.live('tunnel'), [tunnelPid]);
    assert.deepEqual(t.live('app'), [appPid]);
  });

  test('when the app exits by itself, the processes it started are stopped before it restarts', async () => {
    const t = setup('FAILOVER_ROLE=backup\n');
    await until('app and grandchild started', () => t.live('app').length === 1 && t.live('grandchild').length === 1);
    const [first] = t.live('grandchild');
    process.kill(t.live('app')[0], 'SIGKILL');
    await until('old grandchild stopped', () => !alive(first));
    await until('app restarted', () => t.live('app').length === 1 && t.live('grandchild').length === 1);
  });

  test('keeps the auto role while .env.local is missing, so a standby stays stopped and a holder keeps serving', async () => {
    const t = setup('FAILOVER_ROLE=auto\nDEV_TUNNEL_URL=https://x.example\n');
    t.decide('standby');
    await until('agent started', () => t.live('agent').length === 1);
    const [agentPid] = t.live('agent');
    t.removeEnv();
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(t.pids('app').length, 0, 'the standby does not start the app');
    assert.deepEqual(t.live('agent'), [agentPid]);
    assert.ok(t.logs.some((l) => /Could not read .*keeping the failover role auto/.test(l)), t.logs.join('\n'));

    t.setRole('FAILOVER_ROLE=auto\nDEV_TUNNEL_URL=https://x.example\n');
    t.decide('serve');
    await until('app started', () => t.live('app').length === 1);
    const [appPid] = t.live('app');
    t.removeEnv();
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(t.live('app'), [appPid]);
    assert.deepEqual(t.live('agent'), [agentPid]);
  });

  test('starts nothing until .env.local can be read', async () => {
    const t = setup(null, { startEnv: {} });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(t.pids('app').length + t.pids('agent').length, 0);
    assert.ok(t.logs.some((l) => /starting nothing until it can be read/.test(l)), t.logs.join('\n'));
    t.setRole('FAILOVER_ROLE=backup\n');
    await until('app started', () => t.live('app').length === 1);
  });

  test('uses the role systemd loaded while .env.local can\'t be read, so a root-only file still serves with backup', async () => {
    const t = setup(null, { startEnv: { FAILOVER_ROLE: 'backup' } });
    await until('app started', () => t.live('app').length === 1);
    assert.equal(t.pids('agent').length, 0);
  });

  test('restarts an agent that stopped writing its heartbeat', async () => {
    const t = setup('FAILOVER_ROLE=auto\nDEV_TUNNEL_URL=https://x.example\n', { staleMs: 300 });
    t.decide('standby');
    await until('agent started', () => t.live('agent').length === 1);
    t.agentMode('freeze');
    await until('agent restarted', () => t.pids('agent').length === 2, 4000);
    assert.ok(t.logs.some((l) => /has not written a heartbeat .*restarting it/.test(l)), t.logs.join('\n'));
    assert.equal(t.pids('app').length, 0);
  });

  test('stops the app when the agent gives no fresh serve decision for the hold period', async () => {
    const t = setup('FAILOVER_ROLE=auto\nDEV_TUNNEL_URL=https://x.example\nDEV_TUNNEL_NAME=my-tunnel\n', { staleMs: 1000, serveHoldMs: () => 1500 });
    t.decide('serve');
    await until('app and tunnel started', () => t.live('app').length === 1 && t.live('tunnel').length === 1);
    await new Promise((r) => setTimeout(r, 1800));
    assert.equal(t.pids('app').length, 1, 'fresh serve decisions keep the app running past the hold period');

    // The agent still runs (heartbeat) but its last decision gets old, as when storage requests hang.
    t.agentMode('hang');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(t.live('app').length, 1, 'an old decision keeps the app until the hold period ends');
    await until('app and tunnel stopped', () => t.live('app').length === 0 && t.live('tunnel').length === 0, 6000);
    assert.ok(t.logs.some((l) => /no fresh decision from the failover agent/.test(l)), t.logs.join('\n'));
    assert.equal(t.pids('agent').length, 1, 'the agent itself is alive, so it is not restarted');

    t.agentMode('');
    await until('app started again on a fresh serve', () => t.live('app').length === 1);
  });

  test('with backup, runs a scheduled snapshot, then waits FAILOVER_SNAPSHOT_MINUTES', async () => {
    const t = setup('FAILOVER_ROLE=backup\nFAILOVER_SNAPSHOT_MINUTES=5\n');
    await until('snapshot ran', () => t.pids('snapshot').length === 1);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(t.pids('snapshot').length, 1);
  });

  test('stop() stops every child, including the processes the app started', async () => {
    const t = setup('FAILOVER_ROLE=auto\nDEV_TUNNEL_URL=https://x.example\nDEV_TUNNEL_NAME=t\n');
    t.decide('serve');
    await until('all started', () => t.live('app').length && t.live('agent').length && t.live('tunnel').length && t.live('grandchild').length);
    await t.s.stop();
    for (const name of ['app', 'agent', 'tunnel', 'grandchild']) assert.deepEqual(t.live(name), [], name);
  });
});
