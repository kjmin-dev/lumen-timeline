// Captures what one browser window puts on the display and what its page sends
// to an audio device, on the host clock, and prints the probe's flashes and
// pulses as JSON lines. Video comes from ScreenCaptureKit: each complete frame
// carries the host time the window server displayed it. Audio comes from an
// IOProc on a loopback device's input: each buffer carries the host time of
// its first sample on the device's clock. The page routes its output there, so
// nothing is audible. Raw pixels and samples stay in memory.
//
// Usage: av-capture --pid <browser pid> --title <window title token>
//                   --device <audio device UID>
// Stops when stdin closes. Exit codes: 2 setup failed, 3 another process
// started reading the capture device (so its recording would hear the test).
import AppKit
import CoreAudio
import CoreMedia
import Foundation
import ScreenCaptureKit

// A window-server connection without a Dock icon; this process never activates.
NSApplication.shared.setActivationPolicy(.prohibited)

var timebase = mach_timebase_info_data_t()
mach_timebase_info(&timebase)
func hostMs(_ ticks: UInt64) -> Double {
  Double(ticks) * Double(timebase.numer) / Double(timebase.denom) / 1e6
}

let output = FileHandle.standardOutput
let outputLock = NSLock()
func emit(_ object: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
  outputLock.lock()
  output.write(data)
  output.write(Data([10]))
  outputLock.unlock()
}
func fail(_ message: String, code: Int32 = 2) -> Never {
  emit(["type": "error", "message": message])
  exit(code)
}

var options: [String: String] = [:]
var argv = CommandLine.arguments.dropFirst().makeIterator()
while let key = argv.next() {
  guard key.hasPrefix("--"), let value = argv.next() else { fail("Bad argument " + key) }
  options[String(key.dropFirst(2))] = value
}
guard let pidText = options["pid"], let pid = Int32(pidText), let token = options["title"],
  let deviceUID = options["device"]
else { fail("Usage: av-capture --pid <pid> --title <token> --device <uid>") }

// MARK: Core Audio helpers

func address(
  _ selector: AudioObjectPropertySelector,
  _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal
) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(
    mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}
func objectList(
  _ object: AudioObjectID, _ selector: AudioObjectPropertySelector,
  _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal
) -> [AudioObjectID] {
  var a = address(selector, scope)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(object, &a, 0, nil, &size) == noErr, size > 0 else {
    return []
  }
  var list = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(object, &a, 0, nil, &size, &list) == noErr else { return [] }
  return list
}
func scalar<T>(
  _ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ initial: T,
  _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal
) -> T {
  var a = address(selector, scope)
  var value = initial
  var size = UInt32(MemoryLayout<T>.size)
  AudioObjectGetPropertyData(object, &a, 0, nil, &size, &value)
  return value
}
func text(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String {
  var a = address(selector)
  var value: Unmanaged<CFString>?
  var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  guard AudioObjectGetPropertyData(object, &a, 0, nil, &size, &value) == noErr else { return "" }
  return (value?.takeRetainedValue() as String?) ?? ""
}
func fourCC(_ value: UInt32) -> String {
  String(bytes: withUnsafeBytes(of: value.bigEndian, Array.init), encoding: .ascii) ?? "?"
}

let system = AudioObjectID(kAudioObjectSystemObject)
guard
  let device = objectList(system, kAudioHardwarePropertyDevices).first(where: {
    text($0, kAudioDevicePropertyDeviceUID) == deviceUID
  })
else { fail("No audio device " + deviceUID) }
let ownPid = getpid()

// Processes other than this one and the browser that read the device's input.
// The page's test signal would land in their recording.
func otherReaders() -> [Int32] {
  objectList(system, kAudioHardwarePropertyProcessObjectList).compactMap { process in
    let processPid: Int32 = scalar(process, kAudioProcessPropertyPID, 0)
    guard processPid != ownPid else { return nil }
    let running: UInt32 = scalar(process, kAudioProcessPropertyIsRunningInput, 0)
    guard running != 0 else { return nil }
    let devices = objectList(process, kAudioProcessPropertyDevices, kAudioObjectPropertyScopeInput)
    return devices.contains(device) ? processPid : nil
  }
}
func parent(of child: Int32) -> Int32 {
  var info = kinfo_proc()
  var size = MemoryLayout<kinfo_proc>.size
  var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, child]
  guard sysctl(&mib, 4, &info, &size, nil, 0) == 0 else { return 0 }
  return info.kp_eproc.e_ppid
}
// Processes producing output other than this one and the browser's own
// (its audio service is a child process); their sound may mix into a loopback
// device that is part of the default output.
func otherOutputs() -> Int {
  objectList(system, kAudioHardwarePropertyProcessObjectList).filter { process in
    let processPid: Int32 = scalar(process, kAudioProcessPropertyPID, 0)
    let running: UInt32 = scalar(process, kAudioProcessPropertyIsRunningOutput, 0)
    return running != 0 && processPid != ownPid && processPid != pid
      && parent(of: processPid) != pid
  }.count
}
if let reader = otherReaders().first {
  fail("Process \(reader) is reading \(deviceUID); not starting", code: 3)
}

let deviceRate: Float64 = scalar(device, kAudioDevicePropertyNominalSampleRate, 0)
emit([
  "type": "audio-device",
  "name": text(device, kAudioObjectPropertyName),
  "uid": deviceUID,
  "transport": fourCC(scalar(device, kAudioDevicePropertyTransportType, UInt32(0))),
  "sampleRate": deviceRate,
  "bufferFrames": scalar(device, kAudioDevicePropertyBufferFrameSize, UInt32(0)),
  "inputLatencyFrames": scalar(
    device, kAudioDevicePropertyLatency, UInt32(0), kAudioObjectPropertyScopeInput),
  "inputSafetyFrames": scalar(
    device, kAudioDevicePropertySafetyOffset, UInt32(0), kAudioObjectPropertyScopeInput),
  "outputLatencyFrames": scalar(
    device, kAudioDevicePropertyLatency, UInt32(0), kAudioObjectPropertyScopeOutput),
  "outputSafetyFrames": scalar(
    device, kAudioDevicePropertySafetyOffset, UInt32(0), kAudioObjectPropertyScopeOutput),
])

// MARK: Audio pulses

// The probe's takes hold a level of code/256 for each source second, preceded
// by 8 ms at (code + 128)/256. A rising edge through the threshold marks an
// onset; the level 2–6 ms later names the take and second.
final class PulseDetector {
  let rate: Double
  var previous: Float = 0
  var onset: Double? = nil
  var levelSum: Double = 0
  var levelCount = 0
  var sampleIndex = 0
  var onsetIndex = 0
  var pulses = 0
  var rejected = 0
  var maxQuietDeviation: Float = 0
  init(rate: Double) { self.rate = rate }

  func feed(_ samples: UnsafeBufferPointer<Float>, stride: Int, firstSampleMs: Double, msPerSample: Double)
  {
    let count = samples.count / stride
    for i in 0..<count {
      let value = samples[i * stride]
      let time = firstSampleMs + Double(i) * msPerSample
      if let start = onset {
        let elapsed = Double(sampleIndex - onsetIndex) / rate * 1000
        if elapsed >= 2 && elapsed <= 6 {
          levelSum += Double(value)
          levelCount += 1
        } else if elapsed > 6 {
          let level = levelCount > 0 ? levelSum / Double(levelCount) * 256 : 0
          let code = Int(level.rounded())
          if levelCount > 0 && abs(level - Double(code)) < 0.3 && code >= 128 {
            pulses += 1
            emit(["type": "pulse", "t": start, "code": code])
          } else {
            rejected += 1
            emit(["type": "pulse-rejected", "t": start, "level": level])
          }
          onset = nil
        }
      } else if previous < 0.4 && value >= 0.4 && sampleIndex > 0 {
        // Interpolate the crossing between the two samples.
        let fraction = Double((0.4 - previous) / (value - previous))
        onset = time - (1 - fraction) * msPerSample
        onsetIndex = sampleIndex
        levelSum = 0
        levelCount = 0
      }
      previous = value
      sampleIndex += 1
    }
  }
}
let detector = PulseDetector(rate: deviceRate)
let audioQueue = DispatchQueue(label: "audio")
var audioBuffers = 0
var lastAudioHostMs = 0.0
var procID: AudioDeviceIOProcID?
let ioStatus = AudioDeviceCreateIOProcIDWithBlock(&procID, device, audioQueue) {
  _, inputData, inputTime, _, _ in
  let stamp = inputTime.pointee
  guard stamp.mFlags.contains(.hostTimeValid) else { return }
  let list = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inputData))
  guard let buffer = list.first, let data = buffer.mData else { return }
  let channels = Int(buffer.mNumberChannels)
  let frames = Int(buffer.mDataByteSize) / MemoryLayout<Float>.size / max(channels, 1)
  let pointer = UnsafeBufferPointer(
    start: data.assumingMemoryBound(to: Float.self), count: frames * channels)
  let scalarRate = stamp.mFlags.contains(.rateScalarValid) && stamp.mRateScalar > 0
    ? stamp.mRateScalar : 1
  let msPerSample = 1000 / deviceRate / scalarRate
  let first = hostMs(stamp.mHostTime)
  detector.feed(pointer, stride: max(channels, 1), firstSampleMs: first, msPerSample: msPerSample)
  audioBuffers += 1
  lastAudioHostMs = first
}
guard ioStatus == noErr, let procID else { fail("AudioDeviceCreateIOProcIDWithBlock \(ioStatus)") }

// MARK: Video frames

final class FrameReader: NSObject, SCStreamOutput, SCStreamDelegate {
  var region: (x: Int, y: Int, width: Int, height: Int)? = nil
  var frames = 0
  var incomplete = 0
  var lastId = -1
  var lastFlash = false

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    emit(["type": "error", "message": "Capture stopped: \(error.localizedDescription)"])
  }

  func stream(
    _ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType
  ) {
    guard type == .screen,
      let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
        as? [[SCStreamFrameInfo: Any]],
      let info = attachments.first,
      let rawStatus = info[.status] as? Int,
      let status = SCFrameStatus(rawValue: rawStatus)
    else { return }
    guard status == .complete, let display = info[.displayTime] as? UInt64,
      let pixels = CMSampleBufferGetImageBuffer(sample)
    else {
      if status != .idle { incomplete += 1 }
      return
    }
    CVPixelBufferLockBaseAddress(pixels, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(pixels, .readOnly) }
    guard let base = CVPixelBufferGetBaseAddress(pixels) else { return }
    let width = CVPixelBufferGetWidth(pixels)
    let height = CVPixelBufferGetHeight(pixels)
    let row = CVPixelBufferGetBytesPerRow(pixels)
    let bytes = base.assumingMemoryBound(to: UInt8.self)
    // BGRA.
    func pixel(_ x: Int, _ y: Int) -> (r: Int, g: Int, b: Int) {
      let p = bytes + y * row + x * 4
      return (Int(p[2]), Int(p[1]), Int(p[0]))
    }
    func magenta(_ x: Int, _ y: Int) -> Bool {
      let c = pixel(x, y)
      return c.r > 200 && c.b > 200 && c.g < 80
    }
    frames += 1
    if region == nil {
      // The page frames the video with a magenta border.
      var minX = width, minY = height, maxX = -1, maxY = -1
      for y in Swift.stride(from: 0, to: height, by: 1) {
        for x in Swift.stride(from: 0, to: width, by: 1) where magenta(x, y) {
          minX = min(minX, x)
          maxX = max(maxX, x)
          minY = min(minY, y)
          maxY = max(maxY, y)
        }
      }
      guard maxX > minX + 40, maxY > minY + 20 else { return }
      // Walk in from the outer edge past the border.
      var inset = 0
      while inset < 64 && magenta(minX + inset, (minY + maxY) / 2) { inset += 1 }
      region = (minX + inset, minY + inset, maxX - minX + 1 - 2 * inset, maxY - minY + 1 - 2 * inset)
      emit([
        "type": "video-region", "x": minX + inset, "y": minY + inset,
        "width": maxX - minX + 1 - 2 * inset, "height": maxY - minY + 1 - 2 * inset,
        "frameWidth": width, "frameHeight": height,
      ])
    }
    guard let r = region else { return }
    // Source pixels: 160 × 64. Top half flashes; ten lower cells encode the frame.
    func source(_ sx: Double, _ sy: Double) -> Int {
      let x = r.x + Int(sx / 160 * Double(r.width))
      let y = r.y + Int(sy / 64 * Double(r.height))
      return pixel(min(max(x, 0), width - 1), min(max(y, 0), height - 1)).g
    }
    let flash = source(8, 8) > 128
    var id = 0
    for bit in 0..<10 where source(Double(bit * 16 + 8), 48) > 128 { id += 1 << bit }
    if id != lastId || flash != lastFlash {
      emit(["type": "frame", "t": hostMs(display), "id": id, "flash": flash])
      lastId = id
      lastFlash = flash
    }
  }
}

let reader = FrameReader()
var stream: SCStream?
let started = DispatchSemaphore(value: 0)
Task {
  do {
    let content = try await SCShareableContent.excludingDesktopWindows(
      false, onScreenWindowsOnly: false)
    guard
      let window = content.windows.first(where: {
        $0.owningApplication?.processID == pid && ($0.title ?? "").contains(token)
      })
    else { fail("No window of process \(pid) titled with \(token)") }
    let filter = SCContentFilter(desktopIndependentWindow: window)
    let config = SCStreamConfiguration()
    let scale = Double(filter.pointPixelScale)
    config.width = Int(window.frame.width * scale)
    config.height = Int(window.frame.height * scale)
    // Ask for more than the refresh rate so every displayed frame arrives.
    config.minimumFrameInterval = CMTime(value: 1, timescale: 240)
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.queueDepth = 8
    config.showsCursor = false
    config.capturesAudio = false
    let s = SCStream(filter: filter, configuration: config, delegate: reader)
    try s.addStreamOutput(
      reader, type: .screen, sampleHandlerQueue: DispatchQueue(label: "video"))
    try await s.startCapture()
    stream = s
    emit([
      "type": "window", "title": window.title ?? "", "width": window.frame.width,
      "height": window.frame.height, "scale": scale, "onScreen": window.isOnScreen,
    ])
    started.signal()
  } catch {
    fail("ScreenCaptureKit: \(error.localizedDescription)")
  }
}
started.wait()
guard AudioDeviceStart(device, procID) == noErr else { fail("AudioDeviceStart failed") }
emit(["type": "ready", "t": hostMs(mach_absolute_time())])

// Guard the device and report progress every two seconds.
var foreignOutputSeen = 0
let guardTimer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "guard"))
guardTimer.schedule(deadline: .now() + 2, repeating: 2)
guardTimer.setEventHandler {
  if let other = otherReaders().first(where: { $0 != pid }) {
    AudioDeviceStop(device, procID)
    fail("Process \(other) started reading \(deviceUID); stopped", code: 3)
  }
  let foreign = otherOutputs()
  if foreign > 0 { foreignOutputSeen += 1 }
  emit([
    "type": "status", "t": hostMs(mach_absolute_time()), "frames": reader.frames,
    "audioBuffers": audioBuffers, "pulses": detector.pulses, "rejected": detector.rejected,
    "foreignOutputs": foreign,
  ])
}
guardTimer.resume()

func finish() -> Never {
  guardTimer.cancel()
  AudioDeviceStop(device, procID)
  AudioDeviceDestroyIOProcID(device, procID)
  let done = DispatchSemaphore(value: 0)
  Task {
    try? await stream?.stopCapture()
    done.signal()
  }
  _ = done.wait(timeout: .now() + 2)
  emit([
    "type": "summary", "frames": reader.frames, "incompleteFrames": reader.incomplete,
    "audioBuffers": audioBuffers, "pulses": detector.pulses, "rejectedPulses": detector.rejected,
    "foreignOutputIntervals": foreignOutputSeen,
  ])
  exit(0)
}
signal(SIGTERM, SIG_IGN)
let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
term.setEventHandler { finish() }
term.resume()
DispatchQueue.global().async {
  while FileHandle.standardInput.availableData.count > 0 {}
  DispatchQueue.main.async { finish() }
}
dispatchMain()
