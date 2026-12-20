'use strict';
// Safe fixes: nothing that needs an administrator, nothing that can't be undone.
//   quit an app (it asks you to save first, like quitting it yourself)
//   turn off something that starts by itself (yours only; it's put aside, and can come back)
//   open the right page of System Settings
//   open roomy, to find what's taking disk space

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Probe = require('./probe');

const MAC = process.platform === 'darwin';
const WIN = () => !process.env.MEDIC_FIXTURES && (process.platform === 'win32' || !!process.env.MEDIC_WIN_SAMPLE);
const home = () => process.env.MEDIC_HOME || path.join(os.homedir(), '.medic');
const DRY = () => !!process.env.MEDIC_FIXTURES; // tests: say what would happen, do nothing
const run = (cmd, args, timeout = 15000) => { const r = spawnSync(cmd, args, { encoding: 'utf8', timeout }); return { ok: r.status === 0, out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim() }; };

// the same pages in Windows' Settings
const WIN_SETTINGS = {
  battery: 'ms-settings:batterysaver',
  storage: 'ms-settings:storagesense',
  wifi: 'ms-settings:network-wifi',
  login: 'ms-settings:startupapps',
  update: 'ms-settings:windowsupdate',
  energy: 'ms-settings:powersleep',
};
const SETTINGS = {
  battery: 'x-apple.systempreferences:com.apple.Battery-Settings.extension',
  storage: 'x-apple.systempreferences:com.apple.settings.Storage',
  wifi: 'x-apple.systempreferences:com.apple.wifi-settings-extension',
  login: 'x-apple.systempreferences:com.apple.LoginItems-Settings.extension',
  update: 'x-apple.systempreferences:com.apple.Software-Update-Settings.extension',
  energy: 'x-apple.systempreferences:com.apple.Battery-Settings.extension',
};

function quit(name) {
  if (!name || /["\\]/.test(name)) throw new Error("That isn't an app name medic can quit.");
  if (require('./doctor').KEEP.test(name)) throw new Error(`${name} is part of how your Mac works, so medic won't quit it.`);
  if (DRY()) return { ok: true, said: `would quit ${name}` };
  if (WIN()) return winQuit(name);
  if (!MAC) throw new Error('Quitting apps is for Macs.');
  const r = run('osascript', ['-e', `quit app "${name}"`], 60000);
  if (!r.ok) {
    if (/-128|cancel/i.test(r.err)) return { ok: false, said: `${name} asked about saving, and you chose Cancel, so it's still open.` };
    return { ok: false, said: `${name} didn't quit (${r.err.split('\n').pop() || 'it said no'}).` };
  }
  return { ok: true, said: `${name} quit.` };
}

/**
 * Windows: close the program the way its close button does (no /f), so it can
 * ask to save first. Programs with no window can only be ended by force, and
 * medic won't do that for you.
 */
function winQuit(name) {
  const group = Probe.apps().find((a) => (a.exe || a.name).toLowerCase() === String(name).toLowerCase());
  if (!group) return { ok: true, said: `${name} isn't running any more.` };
  const args = [];
  for (const pid of group.pids) args.push('/PID', String(pid));
  const r = run('taskkill.exe', [...args, '/T'], 30000);
  const still = Probe.apps().find((a) => (a.exe || a.name).toLowerCase() === String(name).toLowerCase());
  if (!still) return { ok: true, said: `${group.name} closed.` };
  if (!group.window) return { ok: false, said: `${group.name} has no window to close, so it can only be stopped by force. If you're sure, end it in Task Manager (Ctrl+Shift+Esc).` };
  return { ok: false, said: `${group.name} is still open${r.ok ? ': it may be asking whether to save. Have a look at its window.' : ` (${(r.err || r.out).split('\n').pop() || 'Windows said no'}).`}` };
}

/** Windows: Task Manager's on/off switch for things that start by themselves (just for you; no administrator). */
function winStartup(item, on) {
  if (!item.mine) throw new Error('That one is set up for everyone on this PC, so only an administrator can turn it off (Task Manager › Startup apps).');
  const key = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\${item.kind === 'StartupFolder' ? 'StartupFolder' : 'Run'}`;
  const data = (on ? '02' : '03') + '0'.repeat(22);
  const r = run('reg.exe', ['add', key, '/v', item.key, '/t', 'REG_BINARY', '/d', data, '/f']);
  if (!r.ok) return { ok: false, said: `Windows didn't let medic change that (${r.err.split('\n').pop() || 'it said no'}).` };
  return { ok: true, said: on ? `${item.name} starts by itself again.` : `${item.name} won't start by itself any more. (Turn it back on any time, here or in Task Manager.)` };
}

/** Turn something that starts by itself off (put aside) or back on. */
function startup(label, on) {
  const item = Probe.startup().find((s) => s.label === label);
  if (!item) throw new Error("That isn't in the startup list any more.");
  if (WIN()) return DRY() ? { ok: true, said: `would turn ${on ? 'on' : 'off'} ${item.name}` } : winStartup(item, on);
  if (!item.mine) throw new Error('That one is set up for everyone on this Mac, so only an administrator can turn it off. You can turn it off in System Settings › General › Login Items.');
  const uid = process.getuid ? process.getuid() : 0;
  const mineDir = path.join(os.homedir(), 'Library', 'LaunchAgents');
  if (DRY()) return { ok: true, said: `would turn ${on ? 'on' : 'off'} ${item.name}` };
  if (!on) {
    if (MAC) run('launchctl', ['bootout', `gui/${uid}/${label}`]);
    fs.mkdirSync(Probe.OFF_DIR(), { recursive: true });
    fs.renameSync(item.file, path.join(Probe.OFF_DIR(), path.basename(item.file)));
    return { ok: true, said: `${item.name} won't start by itself any more. (Turn it back on any time.)` };
  }
  const dest = path.join(mineDir, path.basename(item.file));
  fs.mkdirSync(mineDir, { recursive: true });
  fs.renameSync(item.file, dest);
  if (MAC) run('launchctl', ['bootstrap', `gui/${uid}`, dest]);
  return { ok: true, said: `${item.name} starts by itself again.` };
}

function settings(which) {
  const url = SETTINGS[which];
  if (!url) throw new Error('medic doesn\'t know that page of System Settings.');
  if (DRY()) return { ok: true, said: `would open ${which} settings` };
  if (WIN()) { run('explorer.exe', [WIN_SETTINGS[which]]); return { ok: true, said: 'Settings is open.' }; }
  if (!MAC) throw new Error('System Settings is on Macs.');
  run('open', [url]);
  return { ok: true, said: 'System Settings is open.' };
}

/** roomy, in a Terminal window (a .command file opens in Terminal without any permission prompt). */
function roomy() {
  const js = path.join(process.env.ROOMY_HOME || path.join(os.homedir(), '.roomy'), 'app', 'bin', 'roomy.js');
  if (WIN()) {
    const cmd = path.join(os.homedir(), '.roomy', 'bin', 'roomy.cmd');
    if (!fs.existsSync(cmd) && !fs.existsSync(js)) {
      if (!DRY()) run('explorer.exe', [WIN_SETTINGS.storage]);
      return { ok: false, said: "roomy isn't installed, so medic opened Windows' Storage settings instead. Get roomy with pca for a closer look." };
    }
    if (DRY()) return { ok: true, said: 'would open roomy' };
    // a new terminal window running roomy
    const target = fs.existsSync(cmd) ? `"${cmd}"` : `"${process.execPath}" "${js}"`;
    require('child_process').spawn('cmd.exe', ['/c', 'start', '"roomy"', 'cmd.exe', '/k', target], { detached: true, stdio: 'ignore', windowsHide: false, windowsVerbatimArguments: true }).unref();
    return { ok: true, said: 'roomy is open in a new window.' };
  }
  const inPath = run('sh', ['-c', 'command -v roomy']).out;
  if (!fs.existsSync(js) && !inPath) {
    if (MAC && !DRY()) run('open', [SETTINGS.storage]);
    return { ok: false, said: "roomy isn't installed, so medic opened macOS's Storage settings instead. Get roomy with pca for a closer look." };
  }
  if (DRY()) return { ok: true, said: 'would open roomy' };
  const cmd = path.join(os.tmpdir(), 'medic-roomy.command');
  fs.writeFileSync(cmd, `#!/bin/sh\nclear\n${fs.existsSync(js) ? `'${process.execPath}' '${js}'` : 'roomy'}\n`, { mode: 0o755 });
  run('open', ['-a', 'Terminal', cmd]);
  return { ok: true, said: 'roomy is open in Terminal.' };
}

function act(action, arg) {
  switch (action) {
    case 'quit': return quit(arg);
    case 'settings': return settings(arg);
    case 'roomy': return roomy();
    default: throw new Error('medic doesn\'t know that fix.');
  }
}

module.exports = { quit, startup, settings, roomy, act, SETTINGS, WIN_SETTINGS, home };
