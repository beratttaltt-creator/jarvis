// JXA half of bridge/bin/ekran: mouse, keyboard and window queries through
// CoreGraphics events and System Events. Run with `osascript -l JavaScript`.
ObjC.import('CoreGraphics')
ObjC.import('AppKit')

const LEFT_DOWN = 1, LEFT_UP = 2, RIGHT_DOWN = 3, RIGHT_UP = 4, MOVED = 5, LEFT_DRAGGED = 6
const HID = 0
const CLICK_STATE = 1

function post(type, x, y, button, clicks) {
  const e = $.CGEventCreateMouseEvent($(), type, $.CGPointMake(x, y), button)
  if (clicks) $.CGEventSetIntegerValueField(e, CLICK_STATE, clicks)
  $.CGEventPost(HID, e)
}

const pause = (s) => delay(s)

function click(x, y, clicks, right) {
  post(MOVED, x, y, 0)
  pause(0.05)
  for (let n = 1; n <= clicks; n++) {
    post(right ? RIGHT_DOWN : LEFT_DOWN, x, y, right ? 1 : 0, n)
    post(right ? RIGHT_UP : LEFT_UP, x, y, right ? 1 : 0, n)
    if (n < clicks) pause(0.04)
  }
}

const KEYS = {
  return: 36, enter: 36, tab: 48, space: 49, delete: 51, backspace: 51, esc: 53, escape: 53,
  forwarddelete: 117, home: 115, end: 119, pageup: 116, pagedown: 121,
  left: 123, right: 124, down: 125, up: 126,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
}
const MODS = { cmd: 'command down', command: 'command down', shift: 'shift down', alt: 'option down', option: 'option down', opt: 'option down', ctrl: 'control down', control: 'control down' }

function key(combo) {
  const parts = combo.toLowerCase().split('+').map((p) => p.trim()).filter(Boolean)
  const main = parts.pop()
  const using = parts.map((p) => {
    if (!MODS[p]) throw new Error(`unknown modifier: ${p}`)
    return MODS[p]
  })
  const se = Application('System Events')
  if (KEYS[main] !== undefined) se.keyCode(KEYS[main], { using })
  else if (main.length === 1) se.keystroke(main, { using })
  else throw new Error(`unknown key: ${main}`)
}

function type(text) {
  // Through the clipboard: keystroke() garbles ç ğ ı ö ş ü on non-US layouts.
  const pb = $.NSPasteboard.generalPasteboard
  const old = pb.stringForType($.NSPasteboardTypeString)
  pb.clearContents
  pb.setStringForType($(text), $.NSPasteboardTypeString)
  Application('System Events').keystroke('v', { using: 'command down' })
  pause(0.15)
  if (!old.isNil()) {
    pb.clearContents
    pb.setStringForType(old, $.NSPasteboardTypeString)
  }
}

function run(argv) {
  const [cmd, ...a] = argv
  const n = a.map(Number)
  switch (cmd) {
    case 'size': {
      const f = $.NSScreen.mainScreen.frame
      return `${f.size.width} ${f.size.height}`
    }
    case 'click': click(n[0], n[1], 1, false); return 'ok'
    case 'dclick': click(n[0], n[1], 2, false); return 'ok'
    case 'rclick': click(n[0], n[1], 1, true); return 'ok'
    case 'move': post(MOVED, n[0], n[1], 0); return 'ok'
    case 'drag': {
      post(MOVED, n[0], n[1], 0)
      post(LEFT_DOWN, n[0], n[1], 0, 1)
      const steps = 12
      for (let i = 1; i <= steps; i++) {
        post(LEFT_DRAGGED, n[0] + ((n[2] - n[0]) * i) / steps, n[1] + ((n[3] - n[1]) * i) / steps, 0)
        pause(0.015)
      }
      post(LEFT_UP, n[2], n[3], 0, 1)
      return 'ok'
    }
    case 'scroll': {
      const e = $.CGEventCreateScrollWheelEvent($(), 0, 2, n[0] || 0, n[1] || 0)
      $.CGEventPost(HID, e)
      return 'ok'
    }
    case 'type': type(a.join(' ')); return 'ok'
    case 'key': key(a[0] || ''); return 'ok'
    case 'front': {
      const se = Application('System Events')
      const p = se.processes.whose({ frontmost: true })[0]
      let title = ''
      try { title = p.windows[0].name() } catch (e) { /* no window */ }
      return `${p.name()} | ${title}`
    }
    default:
      throw new Error(`unknown command: ${cmd} (see: ekran help)`)
  }
}
