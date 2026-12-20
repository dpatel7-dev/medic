'use strict';
// Taking a Windows PC's vitals, with Windows' own tools: the same places Task
// Manager and Settings read from (CIM, the registry, powercfg, netsh, ping),
// run as you, with no administrator. One PowerShell call gathers it all as
// JSON; plain functions turn that into the same shapes the Mac readers give,
// so the doctor and the window work the same. (The tests feed them a saved
// sample from a real laptop.)

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const GATHER = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$deep = __DEEP__
$parts = '__PARTS__'
$o = [ordered]@{}
$os = Get-CimInstance Win32_OperatingSystem
$cs = Get-CimInstance Win32_ComputerSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$o.os = [ordered]@{ caption = [string]$os.Caption; version = [string]$os.Version; totalKB = [double]$os.TotalVisibleMemorySize; freeKB = [double]$os.FreePhysicalMemory;
  commitLimitKB = [double]$os.TotalVirtualMemorySize; commitFreeKB = [double]$os.FreeVirtualMemory; boot = $os.LastBootUpTime.ToUniversalTime().ToString('o') }
$o.pc = [ordered]@{ maker = [string]$cs.Manufacturer; model = [string]$cs.Model; cpu = ([string]$cpu.Name).Trim(); cores = [int]$cpu.NumberOfLogicalProcessors; name = [string]$env:COMPUTERNAME; type = [int]$cs.PCSystemType }

# the battery (laptops)
$b = $null
if ($parts -match 'all|battery') { $b = Get-CimInstance Win32_Battery | Select-Object -First 1 }
if ($b) {
  $o.battery = [ordered]@{ percent = [int]$b.EstimatedChargeRemaining; status = [int]$b.BatteryStatus; runtime = [int]$b.EstimatedRunTime }
  try { $s = Get-CimInstance -Namespace root\wmi -ClassName BatteryStatus | Select-Object -First 1; if ($s) { $o.battery.plugged = [bool]$s.PowerOnline; $o.battery.charging = [bool]$s.Charging } } catch {}
  try { $d = Get-CimInstance -Namespace root\wmi -ClassName BatteryStaticData | Select-Object -First 1; if ($d) { $o.battery.design = [double]$d.DesignedCapacity } } catch {}
  try { $f = Get-CimInstance -Namespace root\wmi -ClassName BatteryFullChargedCapacity | Select-Object -First 1; if ($f) { $o.battery.full = [double]$f.FullChargedCapacity } } catch {}
  try { $c = Get-CimInstance -Namespace root\wmi -ClassName BatteryCycleCount | Select-Object -First 1; if ($c) { $o.battery.cycles = [int]$c.CycleCount } } catch {}
  if ($deep) {
    # Windows' own battery report has the design and full-charge capacity even where the above is locked
    try {
      $x = Join-Path $env:TEMP ('medic-battery-' + [guid]::NewGuid().ToString('N') + '.xml')
      powercfg /batteryreport /xml /output $x | Out-Null
      [xml]$r = Get-Content -LiteralPath $x -Raw
      Remove-Item -LiteralPath $x -Force
      $bb = $r.BatteryReport.Batteries.Battery | Select-Object -First 1
      if ($bb) { $o.battery.reportDesign = [double]$bb.DesignCapacity; $o.battery.reportFull = [double]$bb.FullChargeCapacity; $o.battery.reportCycles = [int]$bb.CycleCount }
    } catch {}
  }
}

# the system drive
$dk = Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID='" + $env:SystemDrive + "'")
$o.disk = [ordered]@{ drive = [string]$env:SystemDrive; total = [double]$dk.Size; free = [double]$dk.FreeSpace }
try { $o.pagefileMB = [double]((Get-CimInstance Win32_PageFileUsage | Measure-Object CurrentUsage -Sum).Sum) } catch {}

# what's running: processor time over one second (% of one core, like a Mac), and memory
if ($parts -match 'all|procs') {
$t0 = @{}
foreach ($p in Get-Process) { try { $t0[$p.Id] = $p.TotalProcessorTime.TotalSeconds } catch {} }
$w = [Diagnostics.Stopwatch]::StartNew()
Start-Sleep -Milliseconds 1000
$secs = $w.Elapsed.TotalSeconds
$procs = New-Object System.Collections.Generic.List[object]
$descs = @{}
foreach ($p in Get-Process) {
  $c = 0
  try { if ($t0.ContainsKey($p.Id)) { $c = ($p.TotalProcessorTime.TotalSeconds - $t0[$p.Id]) / $secs * 100 } } catch {}
  $path = ''; $desc = ''
  try { $path = [string]$p.Path } catch {}
  if ($path) {
    if (-not $descs.ContainsKey($path)) { $descs[$path] = ''; try { $descs[$path] = [string][Diagnostics.FileVersionInfo]::GetVersionInfo($path).FileDescription } catch {} }
    $desc = $descs[$path]
  }
  $procs.Add([ordered]@{ pid = $p.Id; name = [string]$p.ProcessName; desc = $desc; path = $path; cpu = [math]::Round([double]$c, 1); mem = [double]$p.WorkingSet64; win = [bool]($p.MainWindowHandle -ne [IntPtr]::Zero) })
}
$o.procs = $procs
}

# what starts by itself: the Run keys and the Startup folders, and which are switched off (Task Manager's switch)
if ($parts -match 'all|startup') {
$st = New-Object System.Collections.Generic.List[object]
foreach ($k in @(@('HKCU:\Software\Microsoft\Windows\CurrentVersion\Run', 'you', 'Run'), @('HKLM:\Software\Microsoft\Windows\CurrentVersion\Run', 'everyone', 'Run'), @('HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run', 'everyone', 'Run32'))) {
  $i = Get-Item -LiteralPath $k[0]
  if ($i) { foreach ($n in $i.GetValueNames()) { if ($n) { $st.Add([ordered]@{ name = $n; cmd = [string]$i.GetValue($n); who = $k[1]; kind = $k[2] }) } } }
}
foreach ($f in @(@([Environment]::GetFolderPath('Startup'), 'you'), @([Environment]::GetFolderPath('CommonStartup'), 'everyone'))) {
  if ($f[0] -and (Test-Path -LiteralPath $f[0])) {
    foreach ($e in Get-ChildItem -LiteralPath $f[0] -File) { if ($e.Name -ne 'desktop.ini') { $st.Add([ordered]@{ name = $e.Name; cmd = $e.FullName; who = $f[1]; kind = 'StartupFolder' }) } }
  }
}
$o.startup = $st
$ap = New-Object System.Collections.Generic.List[object]
foreach ($h in @('HKCU', 'HKLM')) {
  foreach ($kind in @('Run', 'Run32', 'StartupFolder')) {
    $i = Get-Item -LiteralPath ($h + ':\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\' + $kind)
    if ($i) { foreach ($n in $i.GetValueNames()) { $v = $i.GetValue($n); if ($v -is [byte[]] -and $v.Length) { $ap.Add([ordered]@{ hive = $h; kind = $kind; name = $n; flag = [int]$v[0] }) } } }
  }
}
$o.approved = $ap
}

if ($deep) {
  $o.ping = (ping -n 3 -w 3000 1.1.1.1 | Out-String)
  $o.wlan = (netsh wlan show interfaces | Out-String)
}
$o | ConvertTo-Json -Depth 5 -Compress
`;

function encoded(script) { return Buffer.from(script, 'utf16le').toString('base64'); }

/** Run the gathering script: the raw JSON object, or null. */
function gather({ deep = false, parts = 'all' } = {}) {
  if (process.env.MEDIC_WIN_SAMPLE) { // tests: a saved sample instead of this computer
    try { return JSON.parse(fs.readFileSync(process.env.MEDIC_WIN_SAMPLE, 'utf8')); } catch { return null; }
  }
  const script = GATHER.replace('__DEEP__', deep ? '$true' : '$false').replace('__PARTS__', String(parts).replace(/[^a-z,]/g, ''));
  try {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded(script)],
      { encoding: 'utf8', timeout: deep ? 60000 : 30000, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
    const text = String(r.stdout || '').trim();
    gather.problem = text ? '' : String(r.stderr || (r.error && r.error.message) || '').trim().slice(0, 800); // (for medic doctor and the tests)
    return text ? JSON.parse(text.slice(text.indexOf('{'))) : null;
  } catch { return null; }
}

const list = (x) => (Array.isArray(x) ? x : x == null ? [] : [x]); // (PowerShell sends one item as an object, not a list)

// ── the battery ──
// BatteryStatus: 1 discharging, 2 on the charger, 3-5 charged/low/critical, 6-9 charging, 11 partly charged
function battery(j) {
  const b = j && j.battery;
  if (!b) return { has: false, source: 'AC Power' };
  const plugged = b.plugged != null ? !!b.plugged : b.status !== 1 && b.status !== 4 && b.status !== 5;
  const charging = b.charging != null ? !!b.charging : b.status >= 6 && b.status <= 9;
  const design = b.reportDesign || b.design || null;
  const full = b.reportFull || b.full || null;
  const cycles = b.reportCycles || b.cycles || null;
  return {
    has: true, source: plugged ? 'AC Power' : 'Battery Power', percent: b.percent, plugged,
    state: charging ? 'charging' : plugged ? (b.percent >= 99 ? 'charged' : 'not charging') : 'discharging',
    // EstimatedRunTime is minutes; 71582788 means "on the charger, can't say"
    minutesLeft: !plugged && b.runtime > 0 && b.runtime < 71582788 ? b.runtime : null,
    health: design && full ? Math.min(100, Math.round((full / design) * 100)) : null,
    cycles: cycles || null, tempC: null, designMah: design, fullMah: full,
  };
}

// ── memory: "available" is what's free to use; the commit charge is what apps asked for ──
function memory(j) {
  const o = (j && j.os) || {};
  const total = o.totalKB ? o.totalKB * 1024 : os.totalmem();
  const avail = o.freeKB != null ? o.freeKB * 1024 : os.freemem();
  const limit = (o.commitLimitKB || 0) * 1024;
  const committed = limit ? limit - (o.commitFreeKB || 0) * 1024 : 0;
  const freePct = total ? avail / total : 1;
  const commitPct = limit ? committed / limit : 0;
  const pressure = freePct < 0.04 || commitPct > 0.97 ? 'critical' : freePct < 0.1 || commitPct > 0.9 ? 'warning' : 'normal';
  return { total, used: Math.max(0, total - avail), compressed: 0, swap: (j && j.pagefileMB ? j.pagefileMB : 0) * 1024 * 1024, pressure };
}

// ── apps: processes added up by program, like the Mac's "Google Chrome and its helpers" ──
const SYSTEM_NAMES = /^(System|Idle|Registry|smss|csrss|wininit|winlogon|services|lsass|lsaiso|svchost|fontdrvhost|dwm|Memory Compression|explorer|sihost|ctfmon|taskhostw|RuntimeBroker|SearchHost|SearchIndexer|SearchApp|StartMenuExperienceHost|ShellExperienceHost|TextInputHost|SecurityHealthService|SecurityHealthSystray|MsMpEng|NisSrv|spoolsv|audiodg|conhost|dllhost|WmiPrvSE|ApplicationFrameHost|SystemSettings|LockApp|smartscreen|backgroundTaskHost|CompPkgSrv|UserOOBEBroker|WUDFHost|Widgets|WidgetService|PhoneExperienceHost|CrossDeviceService|msedgewebview2|SgrmBroker|MpDefenderCoreService)$/i;
function isSystem(p) {
  const where = String(p.path || '').toLowerCase();
  return SYSTEM_NAMES.test(p.name) || (!where && /^(svchost|System|Registry)$/i.test(p.name)) || where.startsWith('c:\\windows\\');
}
/** "Google Chrome" (the program's own description), else the process name. */
function nameOf(p) {
  const d = String(p.desc || '').trim();
  if (d && d.length <= 40 && !/host process|helper|^windows /i.test(d)) return d;
  return p.name;
}
function apps(j) {
  const by = new Map();
  for (const p of list(j && j.procs)) {
    if (!p || p.pid === process.pid || p.pid === 0 || /^(medic|node)$/i.test(p.name) && /medic/i.test(p.path || '')) continue;
    const key = String(p.name).toLowerCase();
    const g = by.get(key) || { name: p.name, exe: p.name, app: p.path || null, system: isSystem(p), cpu: 0, mem: 0, procs: 0, pids: [], window: false };
    if (!g.named && p.desc) { g.name = nameOf(p); g.named = true; }
    g.cpu += Number(p.cpu) || 0; g.mem += Number(p.mem) || 0; g.procs++; g.pids.push(p.pid);
    if (p.win) g.window = true;
    if (!g.app && p.path) g.app = p.path;
    by.set(key, g);
  }
  return [...by.values()].map(({ named, ...g }) => ({ ...g, cpu: Math.round(g.cpu * 10) / 10 }));
}

function disk(j) {
  const d = j && j.disk;
  if (d && d.total) return { total: d.total, used: d.total - d.free, free: d.free };
  try { // Node can ask the drive itself too
    const f = fs.statfsSync((process.env.SystemDrive || 'C:') + '\\');
    const total = f.blocks * f.bsize, free = f.bavail * f.bsize;
    return total ? { total, used: total - free, free } : null;
  } catch { return null; }
}

function boot(j) {
  const t = j && j.os && Date.parse(j.os.boot);
  return Number.isFinite(t) ? t : Date.now() - os.uptime() * 1000;
}

// ── what starts by itself ──
function friendly(item) {
  const cmd = String(item.cmd || '');
  const exe = /"([^"]+\.exe)"/i.exec(cmd) || /([^\s"]+\.exe)/i.exec(cmd);
  const base = String(item.name || '').replace(/\.lnk$/i, '');
  if (base && !/^[{(]?[0-9a-f-]{20,}/i.test(base)) return base;
  return exe ? path.win32.basename(exe[1], '.exe') : base || cmd;
}
function startup(j) {
  const ap = new Map(list(j && j.approved).map((a) => [`${a.hive}|${a.kind}|${a.name}`, a.flag]));
  return list(j && j.startup).map((s) => {
    const hive = s.who === 'you' ? 'HKCU' : 'HKLM';
    const flag = ap.get(`${hive}|${s.kind}|${s.name}`);
    const on = flag == null || (flag & 1) === 0; // 02 on, 03 off (what Task Manager writes)
    return { label: `${s.kind}:${s.name}`, file: s.cmd, program: s.cmd, who: s.who, mine: s.who === 'you', running: null, on, kind: s.kind, key: s.name, name: friendly(s) };
  });
}

// ── the network ──
function parsePing(text) {
  const t = String(text || '');
  const loss = /\((\d+)%/.exec(t); // "(0% loss)" in every language Windows speaks
  const times = [...t.matchAll(/=\s*(\d+)\s*ms/gi)].map((m) => Number(m[1]));
  return { loss: loss ? Number(loss[1]) : 100, ms: times.length ? times[times.length - 1] : null };
}
function parseWlan(text) {
  const t = String(text || '');
  const sig = /:\s*(\d+)\s*%/.exec(t);
  const rate = /\(Mbps\)\s*:\s*([\d.]+)/i.exec(t);
  const ssid = /^\s*SSID\s*:\s*(.+)$/m.exec(t);
  // Windows gives the signal as a percentage; roughly dBm = percent / 2 - 100
  return { connected: !!sig, signal: sig ? Math.round(Number(sig[1]) / 2 - 100) : null, quality: sig ? Number(sig[1]) : null, rate: rate ? Math.round(Number(rate[1])) : null, ssid: ssid ? ssid[1].trim() : null, noise: null, channel: null, phy: null };
}

function system(j) {
  const o = (j && j.os) || {}, pc = (j && j.pc) || {};
  const model = [pc.maker, pc.model].filter((x) => x && !/to be filled|system product name|default string/i.test(x)).join(' ');
  return { macos: o.caption ? `${o.caption.replace(/^Microsoft /, '')} (${o.version})` : os.release(), os: 'windows', model, modelName: model || null, chip: pc.cpu || (os.cpus()[0] || {}).model || '', cores: pc.cores || os.cpus().length, name: pc.name || os.hostname(), laptop: pc.type === 2 };
}

/** Everything, in the shapes the doctor expects. */
function all({ deep = false } = {}) {
  const t0 = Date.now();
  const j = gather({ deep }) || {};
  const v = {
    at: Date.now(), mac: false, os: 'windows', system: system(j), battery: battery(j), awake: [], heat: { speedLimit: 100, warning: 0 },
    memory: memory(j), apps: apps(j), disk: disk(j), boot: boot(j), startup: startup(j),
  };
  if (deep) v.network = { ...parseWlan(j.wlan), ...(() => { const p = parsePing(j.ping); return { ping: p.ms, loss: p.loss }; })() };
  v.took = Date.now() - t0;
  return v;
}

/** For the battery diary: what's using the processor most right now (Windows has no per-app energy figure for us). */
function powerNow() {
  return apps(gather({ parts: 'procs' })).filter((a) => !a.system && a.cpu > 0).sort((a, b) => b.cpu - a.cpu).slice(0, 8).map((a) => ({ pid: a.pids[0], name: a.name, power: Math.round(a.cpu) / 10 }));
}

/** One part on its own (quicker than everything). */
const one = {
  battery: ({ deep = false } = {}) => battery(gather({ deep, parts: 'battery' })),
  apps: () => apps(gather({ parts: 'procs' })),
  startup: () => startup(gather({ parts: 'startup' })),
  memory: () => memory(gather({ parts: 'memory' })),
  disk: () => disk(gather({ parts: 'disk' })),
};

module.exports = { all, one, gather, battery, memory, apps, disk, boot, startup, system, parsePing, parseWlan, friendly, powerNow, isSystem, GATHER };
