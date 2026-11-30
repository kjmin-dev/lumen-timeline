// A window with a WKWebView (Safari's engine) that never activates: no Dock
// icon, never key, ordered behind other applications' windows. It loads one
// page and takes commands as JSON lines on stdin:
//
//   {"op":"eval","source":"async (arg) => ...","arg":...}   result as JSON
//   {"op":"key","key":"ArrowDown","alt":true}               a key press
//   {"op":"key","key":"ㄴ","keyCode":1}                      a key on another layout
//   {"op":"mark","text":"하"} / {"op":"commit","text":"한"}  input method text
//
// Key presses go to the web view as NSEvents, the path a keyboard takes.
// Usage: webkit-host --url <url> --title <window title> [--width 900 --height 640]
import AppKit
import WebKit

let output = FileHandle.standardOutput
func emit(_ object: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
  output.write(data)
  output.write(Data([10]))
}

var options: [String: String] = [:]
var argv = CommandLine.arguments.dropFirst().makeIterator()
while let key = argv.next() {
  if let value = argv.next() { options[String(key.dropFirst(2))] = value }
}
guard let urlText = options["url"], let url = URL(string: urlText), let title = options["title"]
else {
  emit(["type": "error", "message": "Usage: webkit-host --url <url> --title <title>"])
  exit(2)
}
let width = Double(options["width"] ?? "900") ?? 900
let height = Double(options["height"] ?? "640") ?? 640

let app = NSApplication.shared
app.setActivationPolicy(.accessory)

// Turns off a boolean WebKit setting that has no public API, if present.
func disable(_ object: NSObject, _ name: String) {
  let selector = Selector((name))
  guard object.responds(to: selector) else {
    emit(["type": "warning", "message": "No \(name)"])
    return
  }
  typealias Setter = @convention(c) (AnyObject, Selector, Bool) -> Void
  unsafeBitCast(object.method(for: selector), to: Setter.self)(object, selector, false)
}

final class Host: NSObject, WKNavigationDelegate {
  let window: NSWindow
  let view: WKWebView
  init(url: URL, title: String, width: Double, height: Double) {
    let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    window = NSWindow(
      contentRect: NSRect(x: screen.maxX - width - 40, y: screen.minY + 40, width: width, height: height),
      styleMask: [.titled, .resizable], backing: .buffered, defer: false)
    window.title = title
    window.isReleasedWhenClosed = false
    let config = WKWebViewConfiguration()
    config.mediaTypesRequiringUserActionForPlayback = []
    view = WKWebView(frame: window.contentLayoutRect, configuration: config)
    view.autoresizingMask = [.width, .height]
    super.init()
    view.navigationDelegate = self
    window.contentView = view
    window.makeFirstResponder(view)
    // A covered window keeps animation frames and timers at full rate, as
    // Chrome's --disable-backgrounding-occluded-windows does.
    disable(view, "_setWindowOcclusionDetectionEnabled:")
    disable(config.preferences, "_setHiddenPageDOMTimerThrottlingEnabled:")
    disable(config.preferences, "_setPageVisibilityBasedProcessSuppressionEnabled:")
    // Behind every other application's windows, and never key.
    window.orderBack(nil)
    view.load(URLRequest(url: url))
  }
  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    emit(["type": "ready", "pid": ProcessInfo.processInfo.processIdentifier])
  }
  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    emit(["type": "error", "message": error.localizedDescription])
  }

  func evaluate(_ request: [String: Any], reply: @escaping ([String: Any]) -> Void) {
    let source = request["source"] as? String ?? "() => null"
    let body = "return JSON.stringify(await (\(source))(arg) ?? null);"
    view.callAsyncJavaScript(
      body, arguments: ["arg": request["arg"] ?? NSNull()], in: nil, in: .page
    ) { result in
      switch result {
      case .success(let value):
        let text = value as? String ?? "null"
        let parsed = (try? JSONSerialization.jsonObject(
          with: Data(text.utf8), options: [.fragmentsAllowed])) ?? NSNull()
        reply(["result": parsed])
      case .failure(let error):
        reply(["error": "\((error as NSError).userInfo["WKJavaScriptExceptionMessage"] ?? error.localizedDescription)"])
      }
    }
  }

  // What an input method sends the text input client: marked text while it
  // composes, then the committed text, each replacing the marked range.
  func compose(_ request: [String: Any]) -> String? {
    let text = request["text"] as? String ?? ""
    let none = NSRange(location: NSNotFound, length: 0)
    if request["op"] as? String == "mark" {
      let selector = Selector(("setMarkedText:selectedRange:replacementRange:"))
      guard view.responds(to: selector) else { return "The web view does not take marked text" }
      typealias Mark = @convention(c) (AnyObject, Selector, AnyObject, NSRange, NSRange) -> Void
      unsafeBitCast(view.method(for: selector), to: Mark.self)(
        view, selector, text as NSString, NSRange(location: text.utf16.count, length: 0), none)
    } else {
      let selector = Selector(("insertText:replacementRange:"))
      guard view.responds(to: selector) else { return "The web view does not take text" }
      typealias Insert = @convention(c) (AnyObject, Selector, AnyObject, NSRange) -> Void
      unsafeBitCast(view.method(for: selector), to: Insert.self)(view, selector, text as NSString, none)
    }
    return nil
  }

  // Virtual key codes for the keys the checks press.
  let codes: [String: (UInt16, String)] = [
    "ArrowLeft": (123, "\u{F702}"), "ArrowRight": (124, "\u{F703}"),
    "ArrowDown": (125, "\u{F701}"), "ArrowUp": (126, "\u{F700}"),
    "Enter": (36, "\r"), "Escape": (53, "\u{1B}"), "Home": (115, "\u{F729}"),
    "End": (119, "\u{F72B}"),
  ]
  func key(_ request: [String: Any]) -> String? {
    let name = request["key"] as? String ?? ""
    var code: UInt16
    var characters: String
    if let known = codes[name] {
      (code, characters) = known
    } else if let given = request["keyCode"] as? Int {
      // A key on another layout: its physical key and the text it types.
      (code, characters) = (UInt16(given), name)
    } else if name.count == 1 {
      // Letters by their ANSI positions.
      let ansi: [Character: UInt16] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11,
        "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "o": 31, "u": 32, "i": 34,
        "p": 35, "l": 37, "j": 38, "k": 40, "n": 45, "m": 46, "[": 33, "]": 30,
      ]
      guard let c = ansi[Character(name.lowercased())] else { return "Unknown key " + name }
      (code, characters) = (c, name)
    } else {
      return "Unknown key " + name
    }
    var flags: NSEvent.ModifierFlags = []
    if request["alt"] as? Bool == true { flags.insert(.option) }
    if request["shift"] as? Bool == true { flags.insert(.shift) }
    if request["meta"] as? Bool == true { flags.insert(.command) }
    if request["ctrl"] as? Bool == true { flags.insert(.control) }
    if ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].contains(name) {
      flags.insert(.numericPad)
      flags.insert(.function)
    }
    for type in [NSEvent.EventType.keyDown, .keyUp] {
      guard
        let event = NSEvent.keyEvent(
          with: type, location: .zero, modifierFlags: flags,
          timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
          context: nil, characters: characters, charactersIgnoringModifiers: characters,
          isARepeat: false, keyCode: code)
      else { return "Could not make the event" }
      if type == .keyDown { view.keyDown(with: event) } else { view.keyUp(with: event) }
    }
    return nil
  }
}

let host = Host(url: url, title: title, width: width, height: height)
DispatchQueue.global().async {
  while let line = readLine() {
    guard let data = line.data(using: .utf8),
      let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { continue }
    DispatchQueue.main.async {
      var reply: [String: Any] = ["type": "reply"]
      if let id = request["id"] { reply["id"] = id }
      switch request["op"] as? String {
      case "eval":
        host.evaluate(request) { result in emit(reply.merging(result) { $1 }) }
        return
      case "key":
        if let error = host.key(request) { reply["error"] = error }
      case "mark", "commit":
        if let error = host.compose(request) { reply["error"] = error }
      default:
        reply["error"] = "Unknown op"
      }
      emit(reply)
    }
  }
  DispatchQueue.main.async { exit(0) }
}
app.run()
