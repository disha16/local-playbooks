// Local Playbooks screenshot recorder (macOS).
//
// Takes a picture of the window in front about once a second, plus one at every click,
// skips pictures that have not changed, and reads the text on each with Apple Vision.
// Everything is written to one folder on this Mac. Nothing is sent anywhere.
//
// Window capture and text reading are adapted from Muesli's ScreenContextCapture.swift and
// VisualMemoryEncoding.swift (https://github.com/Muesli-HQ/muesli, commit 4c7607b),
// Copyright (c) 2026 Pranav Hari, MIT License. See THIRD_PARTY_NOTICES.md.

import AppKit
import Carbon.HIToolbox
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision

func say(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return }
    FileHandle.standardOutput.write(data + Data([10]))
}

// MARK: - Windows

struct WindowCandidate {
    let id: CGWindowID, pid: pid_t, layer: Int, frame: CGRect, title: String, owner: String
}

func number(_ value: Any?) -> CGFloat? { (value as? NSNumber).map { CGFloat(truncating: $0) } }

/// On-screen windows, front to back.
func windowsOnScreen() -> [WindowCandidate] {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[CFString: Any]] ?? []
    return list.compactMap { info in
        guard let pid = number(info[kCGWindowOwnerPID]), let layer = number(info[kCGWindowLayer]),
              let id = number(info[kCGWindowNumber]), let bounds = info[kCGWindowBounds] as? [String: Any],
              let x = number(bounds["X"]), let y = number(bounds["Y"]),
              let width = number(bounds["Width"]), let height = number(bounds["Height"]),
              width > 0, height > 0, (number(info[kCGWindowAlpha]) ?? 1) > 0 else { return nil }
        return WindowCandidate(id: CGWindowID(id), pid: pid_t(pid), layer: Int(layer),
                               frame: CGRect(x: x, y: y, width: width, height: height),
                               title: info[kCGWindowName] as? String ?? "", owner: info[kCGWindowOwnerName] as? String ?? "")
    }
}

struct Target { let window: WindowCandidate, app: String, bundle: String, ids: [CGWindowID], frame: CGRect }

/// The window in front, together with its open menus and the window a small dialog sits on.
/// Window order comes fresh from the window server, so it cannot go stale.
func frontTarget() -> Target? {
    let all = windowsOnScreen()
    guard let front = all.first(where: { $0.layer == 0 && $0.frame.width >= 160 && $0.frame.height >= 120 }) else { return nil }
    let running = NSRunningApplication(processIdentifier: front.pid)
    var group = all.filter { $0.pid == front.pid && ($0.id == front.id || ($0.layer > 0 && $0.layer <= 101 && $0.layer != 24 && $0.layer != 25)) }
    let center = CGPoint(x: front.frame.midX, y: front.frame.midY)
    if let parent = all.first(where: { $0.pid == front.pid && $0.layer == 0 && $0.id != front.id && $0.frame.contains(center)
        && $0.frame.width * $0.frame.height > 2 * front.frame.width * front.frame.height }) { group.append(parent) }
    let frame = group.map(\.frame).reduce(front.frame) { $0.union($1) }
    return Target(window: front, app: running?.localizedName ?? front.owner, bundle: running?.bundleIdentifier ?? "",
                  ids: group.map(\.id), frame: frame)
}

func picture(of target: Target) -> CGImage? {
    var pointers = target.ids.map { UnsafeRawPointer(bitPattern: UInt($0)) }
    guard let array = CFArrayCreate(nil, &pointers, pointers.count, nil) else { return nil }
    return CGImage(windowListFromArrayScreenBounds: target.frame, windowArray: array, imageOption: [.bestResolution, .boundsIgnoreFraming])
}

// MARK: - Text and change detection

/// Lines of text with top-left boxes in 0–1 image coordinates, each split into words so a
/// single name inside a line can be covered.
func readText(_ image: CGImage) throws -> [[String: Any]] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
    let box = { (b: CGRect) -> [Double] in
        [b.minX, 1 - b.maxY, b.width, b.height].map { (Double($0) * 10000).rounded() / 10000 }
    }
    return (request.results ?? []).compactMap { observation in
        guard let candidate = observation.topCandidates(1).first else { return nil }
        let text = candidate.string
        var words: [[String: Any]] = []
        var index = text.startIndex
        while index < text.endIndex {
            while index < text.endIndex, text[index].isWhitespace { index = text.index(after: index) }
            guard index < text.endIndex else { break }
            var end = index
            while end < text.endIndex, !text[end].isWhitespace { end = text.index(after: end) }
            let found = (try? candidate.boundingBox(for: index..<end))??.boundingBox ?? observation.boundingBox
            // UTF-16 offsets match JavaScript string positions.
            words.append(["s": index.utf16Offset(in: text), "e": end.utf16Offset(in: text), "b": box(found)])
            index = end
        }
        return ["t": text, "b": box(observation.boundingBox), "w": words]
    }
}

let printWidth = 128, printHeight = 80
func fingerprint(_ image: CGImage) -> [UInt8] {
    var pixels = [UInt8](repeating: 0, count: printWidth * printHeight)
    let context = CGContext(data: &pixels, width: printWidth, height: printHeight, bitsPerComponent: 8, bytesPerRow: printWidth,
                            space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
    context?.interpolationQuality = .medium
    context?.draw(image, in: CGRect(x: 0, y: 0, width: printWidth, height: printHeight))
    return pixels
}
func changed(_ a: [UInt8], _ b: [UInt8]) -> Bool {
    guard a.count == b.count else { return true }
    var cells = 0
    for i in 0..<a.count where abs(Int(a[i]) - Int(b[i])) > 8 { cells += 1; if cells >= 2 { return true } }
    return false
}

func writeJPEG(_ image: CGImage, to url: URL, maxWidth: Int = 1600) -> (Int, Int)? {
    var output = image
    if image.width > maxWidth {
        let height = Int((Double(image.height) * Double(maxWidth) / Double(image.width)).rounded())
        guard let context = CGContext(data: nil, width: maxWidth, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { return nil }
        context.interpolationQuality = .high
        context.draw(image, in: CGRect(x: 0, y: 0, width: maxWidth, height: height))
        guard let scaled = context.makeImage() else { return nil }
        output = scaled
    }
    guard let destination = CGImageDestinationCreateWithURL(url as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
    CGImageDestinationAddImage(destination, output, [kCGImageDestinationLossyCompressionQuality: 0.72] as CFDictionary)
    guard CGImageDestinationFinalize(destination) else { return nil }
    try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    return (output.width, output.height)
}

// MARK: - What the app itself says (optional)
//
// Only used when Accessibility is allowed. Everything works without it; every call has a short
// limit, and an unfinished answer is thrown away so the picture is used instead.

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}
func string(_ element: AXUIElement, _ name: String) -> String {
    let value = attribute(element, name)
    return ((value as? String) ?? (value as? NSNumber)?.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
}
func children(_ element: AXUIElement, _ name: String = kAXChildrenAttribute) -> [AXUIElement] {
    (attribute(element, name) as? [AnyObject] ?? []).filter { CFGetTypeID($0) == AXUIElementGetTypeID() }.map { $0 as! AXUIElement }
}
func frame(_ element: AXUIElement) -> CGRect? {
    guard let position = attribute(element, kAXPositionAttribute), let size = attribute(element, kAXSizeAttribute),
          CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero, extent = CGSize.zero
    guard AXValueGetValue(position as! AXValue, .cgPoint, &point), AXValueGetValue(size as! AXValue, .cgSize, &extent) else { return nil }
    return CGRect(origin: point, size: extent)
}
func cellText(_ cell: AXUIElement, depth: Int = 0) -> String {
    if string(cell, kAXSubroleAttribute) == kAXSecureTextFieldSubrole { return "" }
    let value = string(cell, kAXValueAttribute)
    if !value.isEmpty { return String(value.prefix(200)) }
    if depth < 4 {
        let inner = children(cell).prefix(6).map { cellText($0, depth: depth + 1) }.filter { !$0.isEmpty }
        if !inner.isEmpty { return String(inner.joined(separator: " ").prefix(200)) }
    }
    return depth == 0 ? "" : String(string(cell, kAXTitleAttribute).prefix(200))
}

/// The visible tables in the window in front, as rows of cells laid out by where each cell is.
func readTables(of target: Target, limit: Double = 0.35) -> [[String: Any]] {
    guard AXIsProcessTrusted() else { return [] }
    let stop = Date().addingTimeInterval(limit), app = AXUIElementCreateApplication(target.window.pid)
    AXUIElementSetMessagingTimeout(app, 0.15)
    guard let focused = attribute(app, kAXFocusedWindowAttribute), CFGetTypeID(focused) == AXUIElementGetTypeID() else { return [] }
    var queue = [focused as! AXUIElement], at = 0, found: [[String: Any]] = []
    while at < queue.count && at < 1500 {
        if Date() > stop { return [] }
        let element = queue[at]; at += 1
        guard string(element, kAXRoleAttribute) == kAXTableRole else { queue.append(contentsOf: children(element)); continue }
        guard let area = frame(element)?.intersection(target.window.frame), area.width > 40, area.height > 20 else { continue }
        var cells = children(element, "AXVisibleCells")
        if cells.isEmpty {
            var rows = children(element, kAXVisibleRowsAttribute)
            if rows.isEmpty { rows = children(element, kAXRowsAttribute) }
            if rows.isEmpty { rows = children(element).filter { string($0, kAXRoleAttribute) == kAXRowRole } }
            cells = rows.prefix(80).flatMap { children($0) }
        }
        if cells.isEmpty { cells = children(element).filter { string($0, kAXRoleAttribute) == kAXCellRole } }
        var placed: [(CGRect, String)] = []
        for cell in cells.prefix(1200) {
            if Date() > stop { return [] }
            guard let box = frame(cell), box.width > 1, box.height > 1, area.contains(CGPoint(x: box.midX, y: box.midY)) else { continue }
            let text = cellText(cell)
            if !text.isEmpty { placed.append((box, text)) }
        }
        var titles: [(CGRect, String)] = []
        if let header = attribute(element, kAXHeaderAttribute), CFGetTypeID(header) == AXUIElementGetTypeID() {
            for item in children(header as! AXUIElement) { if let box = frame(item) { titles.append((box, string(item, kAXTitleAttribute))) } }
        }
        if placed.count < 2 { continue }
        var tops: [CGFloat] = [], lefts: [CGFloat] = []
        for (box, _) in placed {
            if !tops.contains(where: { abs($0 - box.minY) < 4 }) { tops.append(box.minY) }
            if !lefts.contains(where: { abs($0 - box.minX) < 4 }) { lefts.append(box.minX) }
        }
        tops.sort(); lefts.sort()
        if lefts.count > 40 || tops.count > 200 { continue }
        var rows = tops.map { _ in lefts.map { _ in "" } }
        for (box, text) in placed {
            if let r = tops.firstIndex(where: { abs($0 - box.minY) < 4 }), let c = lefts.firstIndex(where: { abs($0 - box.minX) < 4 }) { rows[r][c] = text }
        }
        let whole = target.frame
        var table: [String: Any] = ["rows": rows, "b": [(area.minX - whole.minX) / whole.width, (area.minY - whole.minY) / whole.height, area.width / whole.width, area.height / whole.height].map(Double.init)]
        if titles.contains(where: { !$0.1.isEmpty }) {
            table["header"] = lefts.map { left in titles.first(where: { abs($0.0.minX - left) < 12 })?.1 ?? "" }
        }
        found.append(table)
        if found.count >= 3 { break }
    }
    return found
}

/// The name of the button, link or field under a click. A field's contents are never read here.
func clickedElement(at point: CGPoint) -> [String: String]? {
    guard AXIsProcessTrusted() else { return nil }
    let system = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(system, 0.1)
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &hit) == .success, var element = hit else { return nil }
    let named: Set<String> = ["AXButton", "AXLink", "AXMenuItem", "AXMenuBarItem", "AXMenuButton", "AXPopUpButton", "AXCheckBox", "AXRadioButton", "AXTextField", "AXTextArea", "AXComboBox", "AXDisclosureTriangle"]
    for _ in 0..<4 {
        let role = string(element, kAXRoleAttribute)
        if named.contains(role) {
            for key in [kAXTitleAttribute, kAXDescriptionAttribute, "AXPlaceholderValue"] {
                let name = string(element, key)
                if !name.isEmpty { return ["role": role, "name": String(name.prefix(120))] }
            }
            return nil
        }
        guard let parent = attribute(element, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { return nil }
        element = parent as! AXUIElement
    }
    return nil
}

// MARK: - Recording

final class Recorder {
    let folder: URL, interval: Double, excluded: Set<String>, log: FileHandle
    let work = DispatchQueue(label: "read-text", qos: .userInitiated)
    let lock = NSLock()
    var waiting = 0, count = 0
    var lastPrint: [UInt8] = [], lastKey = "", lastText = "", lastStatus = ""
    var lastShot = Date.distantPast
    var clicks = CGEventSource.counterForEventType(.combinedSessionState, eventType: .leftMouseDown)
    var keys = CGEventSource.counterForEventType(.combinedSessionState, eventType: .keyDown)

    init(folder: URL, interval: Double, excluded: Set<String>) throws {
        self.folder = folder; self.interval = interval; self.excluded = excluded
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let file = folder.appendingPathComponent("shots.jsonl")
        FileManager.default.createFile(atPath: file.path, contents: nil, attributes: [.posixPermissions: 0o600])
        log = try FileHandle(forWritingTo: file)
    }

    func status(_ value: String) { if value != lastStatus { lastStatus = value; say(["event": "status", "status": value]) } }

    /// Called about 20 times a second. Counting clicks and keys needs no extra permission,
    /// and which keys were pressed is never seen.
    func tick() {
        if getppid() == 1 { finish() }
        let now = CGEventSource.counterForEventType(.combinedSessionState, eventType: .leftMouseDown)
        let clicked = now != clicks
        clicks = now
        if clicked { shoot(click: CGEvent(source: nil)?.location) }
        else if Date().timeIntervalSince(lastShot) >= interval { shoot(click: nil) }
    }

    func shoot(click: CGPoint?) {
        lastShot = Date()
        // macOS turns this on while a password box is in use.
        if IsSecureEventInputEnabled() { status("password"); return }
        guard let target = frontTarget() else { return }
        if excluded.contains(target.bundle) { status("skipped-app"); return }
        lock.lock(); let busy = waiting >= 4; lock.unlock()
        if busy && click == nil { return }
        guard let image = picture(of: target), image.width > 40, image.height > 40 else { status("no-picture"); return }
        let print = fingerprint(image), key = "\(target.bundle)|\(target.window.title)"
        let point = click.flatMap { target.frame.contains($0) ? $0 : nil }
        if point == nil && key == lastKey && !changed(print, lastPrint) { status("recording"); return }
        lastPrint = print; lastKey = key
        let keyCount = CGEventSource.counterForEventType(.combinedSessionState, eventType: .keyDown)
        let typed = Int(keyCount &- keys); keys = keyCount
        let taken = Date(), time = taken.timeIntervalSince1970 * 1000
        let element = point.flatMap { clickedElement(at: $0) }
        lock.lock(); waiting += 1; lock.unlock()
        work.async { [self] in
            defer { lock.lock(); waiting -= 1; lock.unlock() }
            autoreleasepool {
                // Read late, the table would no longer match the picture.
                let tables = Date().timeIntervalSince(taken) < 0.3 ? readTables(of: target) : []
                guard let lines = try? readText(image) else { return }
                let text = key + "\n" + lines.compactMap { $0["t"] as? String }.joined(separator: "\n")
                if point == nil && text == lastText { return }
                lastText = text
                let name = String(format: "%05d.jpg", count + 1)
                guard let size = writeJPEG(image, to: folder.appendingPathComponent(name)) else { status("disk"); return }
                count += 1
                var shot: [String: Any] = ["i": count, "time": time.rounded(), "app": target.app, "bundle": target.bundle,
                                           "window": target.window.title, "file": name, "width": size.0, "height": size.1, "keys": typed, "lines": lines]
                if !tables.isEmpty { shot["tables"] = tables }
                if let element { shot["target"] = element }
                if let point {
                    shot["click"] = [(point.x - target.frame.minX) / target.frame.width, (point.y - target.frame.minY) / target.frame.height].map(Double.init)
                }
                if let data = try? JSONSerialization.data(withJSONObject: shot, options: [.sortedKeys]) { log.write(data + Data([10])) }
                status("recording")
                say(["event": "shot", "count": count])
            }
        }
    }

    func finish() -> Never {
        work.sync {}
        try? log.close()
        say(["event": "done", "count": count])
        exit(0)
    }
}

// MARK: - Command line

func option(_ name: String) -> String? {
    let all = CommandLine.arguments
    guard let i = all.firstIndex(of: name), i + 1 < all.count else { return nil }
    return all[i + 1]
}

/// Kept for the life of the program. A local array is freed early by the optimizer, and Stop is never heard.
var stopSignals: [DispatchSourceSignal] = []

switch CommandLine.arguments.dropFirst().first {
case "--version":
    print("playbooks-recorder 1.0")
case "check":
    say(["screen": CGPreflightScreenCaptureAccess(), "accessibility": AXIsProcessTrusted()])
case "ask":
    say(["screen": CGRequestScreenCaptureAccess()])
case "read":
    guard let file = option("--image"), let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: file) as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil), let lines = try? readText(image) else { exit(2) }
    say(["width": image.width, "height": image.height, "lines": lines])
case "warm":
    // The first text reading after an install can take 20 seconds while macOS prepares it. Done ahead, no screenshot is missed.
    let sample = NSImage(size: NSSize(width: 400, height: 80), flipped: false) { area in
        NSColor.white.setFill(); area.fill()
        ("Local Playbooks 123" as NSString).draw(at: NSPoint(x: 20, y: 25), withAttributes: [.font: NSFont.systemFont(ofSize: 28), .foregroundColor: NSColor.black])
        return true
    }
    guard let image = sample.cgImage(forProposedRect: nil, context: nil, hints: nil), let lines = try? readText(image) else { exit(2) }
    say(["ready": !lines.isEmpty])
case "record":
    guard let out = option("--out") else { exit(64) }
    guard CGPreflightScreenCaptureAccess() else { say(["event": "error", "error": "permission"]); exit(3) }
    let excluded = Set((option("--exclude") ?? "").split(separator: ",").map(String.init))
        .union(["com.apple.keychainaccess", "com.apple.Passwords", "com.1password.1password", "com.agilebits.onepassword7", "com.bitwarden.desktop"])
    guard let recorder = try? Recorder(folder: URL(fileURLWithPath: out), interval: Double(option("--interval") ?? "") ?? 1, excluded: excluded) else {
        say(["event": "error", "error": "folder"]); exit(4)
    }
    for name in [SIGTERM, SIGINT] {
        signal(name, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: name, queue: .main)
        source.setEventHandler { recorder.finish() }
        source.resume(); stopSignals.append(source)
    }
    let timer = Timer(timeInterval: 0.05, repeats: true) { _ in recorder.tick() }
    RunLoop.main.add(timer, forMode: .common)
    say(["event": "ready"])
    RunLoop.main.run()
default:
    FileHandle.standardError.write(Data("usage: playbooks-recorder record --out <folder> | check | ask | read --image <file>\n".utf8))
    exit(64)
}
