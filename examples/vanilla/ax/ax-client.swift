// Reads and drives a browser window through the macOS accessibility API, the
// interface VoiceOver uses, without activating either process. Commands arrive
// as JSON lines on stdin and results leave as JSON lines on stdout:
//
//   {"op":"tree"}                                   the web area's tree
//   {"op":"find","match":{...}}                     one element, or null
//   {"op":"act","match":{...},"action":"AXPress"}   perform an action
//   {"op":"set","match":{...},"attribute":"AXFocused","value":true}
//   {"op":"observe"}                                stream notifications
//
// A match names any of role, subrole, name (title or description), description,
// title, value, domClass, domId, and `within` (a match the element must lie
// under). Every reply
// carries the request's `id`.
//
// Usage: ax-client --pid <pid> --title <window title token>
import AppKit
import ApplicationServices
import Foundation

NSApplication.shared.setActivationPolicy(.prohibited)

let output = FileHandle.standardOutput
let lock = NSLock()
func emit(_ object: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
  lock.lock()
  output.write(data)
  output.write(Data([10]))
  lock.unlock()
}

var options: [String: String] = [:]
var argv = CommandLine.arguments.dropFirst().makeIterator()
while let key = argv.next() {
  if let value = argv.next() { options[String(key.dropFirst(2))] = value }
}
guard let pidText = options["pid"], let pid = pid_t(pidText), let token = options["title"] else {
  emit(["type": "error", "message": "Usage: ax-client --pid <pid> --title <token>"])
  exit(2)
}
guard AXIsProcessTrusted() else {
  emit(["type": "error", "message": "This process may not use the accessibility API"])
  exit(2)
}

let app = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(app, 5)
// Chrome builds its native tree when an assistive client asks for it.
AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)

func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
  var value: AnyObject?
  guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else {
    return nil
  }
  return value
}
func string(_ element: AXUIElement, _ name: String) -> String? {
  attribute(element, name) as? String
}
func children(_ element: AXUIElement) -> [AXUIElement] {
  (attribute(element, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}
// JSON for a value VoiceOver would read.
func plain(_ value: AnyObject?) -> Any? {
  switch value {
  case let s as String: return s
  case let n as NSNumber: return n
  case let a as NSAttributedString: return a.string
  default: return nil
  }
}
func actions(_ element: AXUIElement) -> [String] {
  var names: CFArray?
  guard AXUIElementCopyActionNames(element, &names) == .success else { return [] }
  return (names as? [String]) ?? []
}
func describe(_ element: AXUIElement, depth: Int = 0, limit: Int = 0) -> [String: Any] {
  var node: [String: Any] = [:]
  let keys = [
    "AXRole", "AXSubrole", "AXRoleDescription", "AXTitle", "AXDescription", "AXHelp",
    "AXValueDescription", "AXPlaceholderValue", "AXDOMIdentifier", "AXARIALive",
    "AXARIAAtomic", "AXARIARelevant",
  ]
  for key in keys { if let v = plain(attribute(element, key)) { node[key] = v } }
  for key in ["AXValue", "AXMinValue", "AXMaxValue", "AXFocused", "AXEnabled", "AXSelected"] {
    if let v = plain(attribute(element, key)) { node[key] = v }
  }
  if let classes = attribute(element, "AXDOMClassList") as? [String], !classes.isEmpty {
    node["AXDOMClassList"] = classes
  }
  let acts = actions(element).filter { $0 != "AXShowMenu" && $0 != "AXScrollToVisible" }
  if !acts.isEmpty { node["actions"] = acts }
  if depth < limit {
    let kids = children(element).map { describe($0, depth: depth + 1, limit: limit) }
    if !kids.isEmpty { node["children"] = kids }
  }
  return node
}

func window() -> AXUIElement? {
  let windows = (attribute(app, kAXWindowsAttribute) as? [AXUIElement]) ?? []
  return windows.first { (string($0, kAXTitleAttribute) ?? "").contains(token) }
}
func webArea() -> AXUIElement? {
  guard let root = window() else { return nil }
  var queue = [root]
  while !queue.isEmpty {
    let element = queue.removeFirst()
    if string(element, kAXRoleAttribute) == "AXWebArea" { return element }
    queue.append(contentsOf: children(element))
  }
  return nil
}

func matches(_ element: AXUIElement, _ match: [String: Any]) -> Bool {
  let fields: [(String, String)] = [
    ("role", "AXRole"), ("subrole", "AXSubrole"), ("description", "AXDescription"),
    ("title", "AXTitle"), ("domId", "AXDOMIdentifier"),
  ]
  for (key, name) in fields {
    if let want = match[key] as? String, string(element, name) != want { return false }
  }
  // A name is what VoiceOver reads first: the title, else the description.
  if let want = match["name"] as? String,
    string(element, kAXTitleAttribute) != want && string(element, kAXDescriptionAttribute) != want
  {
    return false
  }
  if let want = match["value"] as? String, (plain(attribute(element, "AXValue")) as? String) != want {
    return false
  }
  if let want = match["domClass"] as? String {
    let classes = (attribute(element, "AXDOMClassList") as? [String]) ?? []
    if !classes.contains(want) { return false }
  }
  return true
}
func find(_ match: [String: Any], in root: AXUIElement) -> AXUIElement? {
  var scope = root
  if let within = match["within"] as? [String: Any] {
    guard let found = find(within, in: root) else { return nil }
    scope = found
  }
  var stack = [scope]
  while let element = stack.popLast() {
    if element != scope || match["within"] == nil, matches(element, match) { return element }
    stack.append(contentsOf: children(element).reversed())
  }
  return nil
}

// Text a screen reader speaks for a live region: its static text, in order.
func spokenText(_ element: AXUIElement) -> String {
  var parts: [String] = []
  var stack = [element]
  while let e = stack.popLast() {
    if string(e, kAXRoleAttribute) == "AXStaticText", let v = plain(attribute(e, "AXValue")) as? String {
      parts.append(v)
    }
    stack.append(contentsOf: children(e).reversed())
  }
  return parts.joined(separator: " ").trimmingCharacters(in: .whitespaces)
}

var observer: AXObserver?
let callback: AXObserverCallbackWithInfo = { _, element, name, info, _ in
  var event: [String: Any] = [
    "type": "notification", "name": name as String,
    "t": ProcessInfo.processInfo.systemUptime * 1000,
  ]
  if let role = string(element, kAXRoleAttribute) { event["role"] = role }
  if let d = string(element, kAXDescriptionAttribute) { event["description"] = d }
  if let v = plain(attribute(element, "AXValue")) { event["value"] = v }
  if let classes = attribute(element, "AXDOMClassList") as? [String] { event["domClass"] = classes }
  if let live = string(element, "AXARIALive") {
    event["live"] = live
    event["text"] = spokenText(element)
  }
  if let dict = info as? [String: Any], let announcement = dict["AXAnnouncementKey"] as? String {
    event["announcement"] = announcement
  }
  emit(event)
}
func observe() -> String? {
  guard observer == nil else { return nil }
  var created: AXObserver?
  guard AXObserverCreateWithInfoCallback(pid, callback, &created) == .success, let created else {
    return "AXObserverCreate failed"
  }
  observer = created
  for name in [
    "AXLiveRegionChanged", "AXLiveRegionCreated", "AXAnnouncementRequested",
    kAXFocusedUIElementChangedNotification, kAXValueChangedNotification,
    kAXSelectedChildrenChangedNotification, kAXTitleChangedNotification,
    "AXExpandedChanged", "AXMenuItemSelected",
  ] {
    AXObserverAddNotification(created, app, name as CFString, nil)
  }
  CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(created), .defaultMode)
  return nil
}

func handle(_ request: [String: Any]) -> [String: Any] {
  let op = request["op"] as? String ?? ""
  var reply: [String: Any] = ["type": "reply", "op": op]
  if let id = request["id"] { reply["id"] = id }
  if op == "observe" {
    if let error = observe() { reply["error"] = error }
    return reply
  }
  if op == "windowTree" {
    if let root = window() { reply["tree"] = describe(root, limit: (request["depth"] as? Int) ?? 6) }
    return reply
  }
  if op == "windows" {
    let windows = (attribute(app, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    reply["titles"] = windows.map { string($0, kAXTitleAttribute) ?? "" }
    return reply
  }
  guard let area = webArea() else {
    reply["error"] = "No web area in a window titled with \(token)"
    return reply
  }
  switch op {
  case "tree":
    reply["tree"] = describe(area, limit: (request["depth"] as? Int) ?? 40)
  case "find", "act", "set":
    guard let match = request["match"] as? [String: Any], let element = find(match, in: area) else {
      reply["error"] = "No element matches"
      return reply
    }
    if op == "find" {
      reply["element"] = describe(element, limit: (request["depth"] as? Int) ?? 0)
    } else if op == "act" {
      let action = request["action"] as? String ?? "AXPress"
      let status = AXUIElementPerformAction(element, action as CFString)
      if status != .success { reply["error"] = "\(action) failed: \(status.rawValue)" }
    } else {
      let name = request["attribute"] as? String ?? "AXFocused"
      let value: CFTypeRef
      switch request["value"] {
      case let b as Bool: value = b ? kCFBooleanTrue : kCFBooleanFalse
      case let n as NSNumber: value = n
      case let s as String: value = s as CFString
      default: value = kCFBooleanTrue
      }
      let status = AXUIElementSetAttributeValue(element, name as CFString, value)
      if status != .success { reply["error"] = "Setting \(name) failed: \(status.rawValue)" }
    }
  default:
    reply["error"] = "Unknown op " + op
  }
  return reply
}

DispatchQueue.global().async {
  while let line = readLine() {
    guard let data = line.data(using: .utf8),
      let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { continue }
    DispatchQueue.main.async { emit(handle(request)) }
  }
  DispatchQueue.main.async { exit(0) }
}
emit(["type": "ready"])
CFRunLoopRun()
