// Tells when a game is running fullscreen, so the ticker can stop all its work and not cause
// hitches in it. "Fullscreen" is the window in front covering its whole monitor: borderless and
// exclusive games both do, a maximized window doesn't (it stops at the taskbar), and the desktop
// itself is left out. A fullscreen video in a browser counts too. Same file as Pinframe's.
const koffi = require('koffi');

const user32 = koffi.load('user32.dll');
const shell32 = koffi.load('shell32.dll');
const RECT = koffi.struct('RECT', { left: 'int32', top: 'int32', right: 'int32', bottom: 'int32' });
const MONITORINFO = koffi.struct('MONITORINFO', { cbSize: 'uint32', rcMonitor: RECT, rcWork: RECT, dwFlags: 'uint32' });
const GetForegroundWindow = user32.func('void *GetForegroundWindow()');
const GetWindowRect = user32.func('bool GetWindowRect(void *hwnd, _Out_ RECT *rect)');
const IsZoomed = user32.func('bool IsZoomed(void *hwnd)');
const GetClassNameW = user32.func('int GetClassNameW(void *hwnd, _Out_ uint16_t *name, int max)');
const GetWindowThreadProcessId = user32.func('uint32 GetWindowThreadProcessId(void *hwnd, _Out_ uint32 *pid)');
const MonitorFromWindow = user32.func('void *MonitorFromWindow(void *hwnd, uint32 flags)');
const GetMonitorInfoW = user32.func('bool GetMonitorInfoW(void *monitor, _Inout_ MONITORINFO *info)');
const SHQueryUserNotificationState = shell32.func('int32 SHQueryUserNotificationState(_Out_ int32 *state)');

const MONITOR_DEFAULTTONEAREST = 2;
const QUNS_RUNNING_D3D_FULL_SCREEN = 3;
// The desktop and taskbar cover a monitor too.
const SHELL_CLASSES = new Set(['Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd']);

function className(hwnd) {
  const buf = new Uint16Array(256);
  const n = GetClassNameW(hwnd, buf, buf.length);
  return String.fromCharCode(...buf.subarray(0, n));
}

// ownPids: this app's processes, whose windows never count.
function fullscreenInFront(ownPids) {
  const state = [0];
  if (SHQueryUserNotificationState(state) === 0 && state[0] === QUNS_RUNNING_D3D_FULL_SCREEN) return true;
  const hwnd = GetForegroundWindow();
  return hwnd ? coversMonitor(hwnd, ownPids) : false;
}

function coversMonitor(hwnd, ownPids) {
  const pid = [0];
  GetWindowThreadProcessId(hwnd, pid);
  if (ownPids.has(pid[0]) || IsZoomed(hwnd) || SHELL_CLASSES.has(className(hwnd))) return false;
  const win = {};
  if (!GetWindowRect(hwnd, win)) return false;
  const info = { cbSize: koffi.sizeof(MONITORINFO) };
  if (!GetMonitorInfoW(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), info)) return false;
  const m = info.rcMonitor;
  return win.left <= m.left && win.top <= m.top && win.right >= m.right && win.bottom >= m.bottom;
}

// Calls onChange(true) when a fullscreen window comes to the front and onChange(false) when it
// goes. Two seconds between looks: each look is a handful of Windows calls, about 0.1 ms, and a
// pause landing a second or two into a game costs nothing.
const CHECK_MS = 2000;
function watchGames(ownPids, onChange) {
  let gaming = false;
  const timer = setInterval(() => {
    const now = fullscreenInFront(ownPids());
    if (now === gaming) return;
    gaming = now;
    onChange(gaming);
  }, CHECK_MS);
  return () => clearInterval(timer);
}

module.exports = { watchGames, fullscreenInFront, coversMonitor };
