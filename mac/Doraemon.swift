import AppKit
import SwiftUI
import UserNotifications

struct Paths: Decodable { let root, node, codex: String }
struct Health: Decodable {
  let online, direct, groups, attention, login: Bool
  let started: Double
  let active: Int
}

@main
struct Doraemon {
  @MainActor static func main() {
    signal(SIGPIPE, SIG_IGN)
    let app = NSApplication.shared
    if let url = Bundle.main.url(forResource: "Doraemon", withExtension: "icns"),
      let icon = NSImage(contentsOf: url)
    {
      app.applicationIconImage = icon
    }
    app.setActivationPolicy(.accessory)
    let menu = NSMenu()
    let edit = NSMenu(title: "编辑")
    for (name, action, key) in [
      ("撤销", "undo:", "z"), ("重做", "redo:", "Z"), ("剪切", "cut:", "x"), ("复制", "copy:", "c"),
      ("粘贴", "paste:", "v"), ("全选", "selectAll:", "a"),
    ] {
      edit.addItem(withTitle: name, action: Selector(action), keyEquivalent: key)
    }
    let editItem = NSMenuItem()
    editItem.submenu = edit
    menu.addItem(editItem)
    app.mainMenu = menu
    let controller = Controller()
    app.delegate = controller
    withExtendedLifetime(controller) { app.run() }
  }
}

struct Panel: View {
  @ObservedObject var model: Controller
  func row(_ symbol: String, _ title: String, _ value: String, _ tint: Color = .secondary)
    -> some View
  {
    HStack(spacing: 10) {
      Image(systemName: symbol).foregroundStyle(Palette.blue).frame(width: 18)
      Text(title)
      Spacer()
      Text(value).foregroundStyle(tint)
    }
  }
  func preference(_ title: String, _ value: Binding<Bool>) -> some View {
    HStack {
      Text(title)
      Spacer()
      Toggle(title, isOn: value).labelsHidden().toggleStyle(.switch).controlSize(.small)
    }
  }
  var body: some View {
    VStack(alignment: .leading, spacing: 11) {
      HStack(spacing: 11) {
        Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 44, height: 44)
        VStack(alignment: .leading, spacing: 3) {
          Text("Doraemon").font(.title2.bold())
          Text(model.uptime).foregroundStyle(.secondary).font(.caption)
        }
        Spacer()
        HStack(spacing: 5) {
          Circle().fill(model.tint).frame(width: 7, height: 7)
          Text(model.state).font(.caption.bold())
        }
        .padding(.vertical, 5).padding(.horizontal, 9).background(
          model.tint.opacity(0.12), in: Capsule())
      }
      VStack(spacing: 9) {
        row(
          "antenna.radiowaves.left.and.right", "飞书连接",
          model.health.map { $0.online ? "在线" : "重连中" } ?? "未连接",
          model.health?.online == true ? .green : .secondary)
        row("terminal", "Codex CLI", model.hasCLI ? "已安装" : "未找到")
        row("bubble.left", "本人私聊", model.channel(model.health?.direct))
        row("person.2", "群聊问答", model.channel(model.health?.groups))
        row("list.bullet.rectangle", "处理中", model.health.map { "\($0.active) 个任务" } ?? "—")
      }.padding(12).background(Palette.blue.opacity(0.075), in: RoundedRectangle(cornerRadius: 12))
      if !model.message.isEmpty {
        Text(model.message).font(.caption).foregroundStyle(.orange).fixedSize(
          horizontal: false, vertical: true)
      }
      Button {
        model.dashboard()
      } label: {
        Label("打开管理工作台", systemImage: "rectangle.grid.2x2").frame(maxWidth: .infinity)
      }
      .buttonStyle(.borderedProminent).tint(Palette.blue).controlSize(.large).disabled(
        model.health == nil)
      HStack(spacing: 8) {
        Button {
          model.control(!model.running)
        } label: {
          Label(model.running ? "停止" : "启动", systemImage: model.running ? "stop.fill" : "play.fill")
            .frame(maxWidth: .infinity)
        }
        Button {
          model.control(!model.retrying)
        } label: {
          Label(
            model.retrying ? "暂停" : "重启", systemImage: model.retrying ? "pause" : "arrow.clockwise"
          ).frame(maxWidth: .infinity)
        }.disabled(!model.running && !model.retrying)
        Button {
          model.showLog()
        } label: {
          Label("日志", systemImage: "doc.text").frame(maxWidth: .infinity)
        }
      }.controlSize(.regular).disabled(model.stopping)
      Divider()
      preference("登录时自动启动", Binding(get: { model.login }, set: { model.setLogin($0) }))
      preference(
        "异常与审批通知", Binding(get: { model.notifications }, set: { model.setNotifications($0) }))
      Divider()
      HStack {
        Text("仅限本机访问").font(.caption).foregroundStyle(.secondary)
        Spacer()
        Button("退出 Doraemon") { model.quit() }.buttonStyle(.plain)
      }
    }.padding(16).frame(width: 322).fixedSize(horizontal: false, vertical: true)
  }
}

final class MenuPanel: NSPanel {
  override var canBecomeKey: Bool { true }
  override func cancelOperation(_ sender: Any?) { orderOut(nil) }
  override func resignKey() {
    super.resignKey()
    if isVisible { orderOut(nil) }
  }
}

@MainActor
final class Controller: NSObject, NSApplicationDelegate, ObservableObject, NSWindowDelegate,
  UNUserNotificationCenterDelegate
{
  let test =
    CommandLine.arguments.contains("--verify") || CommandLine.arguments.contains("--verify-panel")
  lazy var folder =
    test
    ? FileManager.default.temporaryDirectory.appendingPathComponent(
      "Doraemon-test-" + UUID().uuidString)
    : FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(
      "Library/Application Support/feishu-codex")
  lazy var logURL = folder.appendingPathComponent("menu.log")
  var paths: Paths!
  var status: NSStatusItem!
  let pop = MenuPanel(
    contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered,
    defer: false)
  var setupWindow: NSWindow?
  var onboarding: Onboarding?
  var window: NSWindow?
  var child: Process?
  var input: Pipe?
  var retry: Timer?
  @Published var retrying = false
  var failures = 0
  var last = Date()
  var startTime = Date()
  var verifyStep = 0
  var pendingOpen = CommandLine.arguments.contains("--dashboard")
  var wake: Date?
  @Published var message = "" {
    didSet {
      if message != oldValue && pop.isVisible {
        DispatchQueue.main.async {
          if self.pop.isVisible {
            self.layoutPanel()
          }
        }
      }
    }
  }
  @Published var running = false
  @Published var stopping = false
  @Published var health: Health?
  @Published var login = false
  @Published var notifications = UserDefaults.standard.bool(forKey: "notices")
  var hasCLI: Bool { FileManager.default.isExecutableFile(atPath: paths.codex) }
  var state: String {
    if stopping { return "停止中" }
    guard let h = health else { return running ? "启动中" : (failures > 0 ? "异常" : "已停止") }
    if !h.online { return "重连中" }
    return h.attention ? "待确认" : (h.active > 0 ? "处理中" : "运行中")
  }
  var tint: Color {
    guard let h = health else { return failures > 0 ? .red : .gray }
    if !h.online || h.attention { return .orange }
    return h.active > 0 ? .blue : .green
  }
  var uptime: String {
    guard let h = health else { return "本机机器人服务" }
    let m = max(0, Int(Date().timeIntervalSince1970 - h.started / 1000) / 60)
    return m == 0 ? "已运行不足 1 分钟" : "已运行 \(m/60) 小时 \(m%60) 分钟"
  }
  func channel(_ value: Bool?) -> String { value.map { $0 ? "已开启" : "已关闭" } ?? "—" }
  func applicationDidFinishLaunching(_ note: Notification) {
    guard let url = Bundle.main.url(forResource: "paths", withExtension: "json"),
      let data = try? Data(contentsOf: url),
      let config = try? JSONDecoder().decode(Paths.self, from: data)
    else { exit(2) }
    paths = config
    try? FileManager.default.createDirectory(
      at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    if !test {
      if let id = Bundle.main.bundleIdentifier,
        let other = NSRunningApplication.runningApplications(withBundleIdentifier: id).first(
          where: { $0.processIdentifier != ProcessInfo.processInfo.processIdentifier })
      {
        other.activate(options: [])
        exit(0)
      }
      login = FileManager.default.fileExists(
        atPath: NSHomeDirectory() + "/Library/LaunchAgents/local.feishu-codex.dashboard.plist")
      UNUserNotificationCenter.current().delegate = self
    }
    status = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    status.button?.target = self
    status.button?.action = #selector(toggle)
    pop.level = .popUpMenu
    pop.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    pop.isOpaque = false
    pop.backgroundColor = .clear
    pop.hasShadow = true
    pop.hidesOnDeactivate = false
    pop.isReleasedWhenClosed = false
    NotificationCenter.default.addObserver(
      self, selector: #selector(screenChanged),
      name: NSApplication.didChangeScreenParametersNotification, object: nil)
    NSWorkspace.shared.notificationCenter.addObserver(
      self, selector: #selector(awake), name: NSWorkspace.didWakeNotification, object: nil)
    if test { DispatchQueue.main.asyncAfter(deadline: .now() + 40) { exit(9) } }
    if CommandLine.arguments.contains("--verify-panel") {
      running = true
      health = Health(
        online: true, direct: true, groups: false, attention: false, login: false,
        started: Date().timeIntervalSince1970 * 1000 - 4_500_000, active: 0)
      update()
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
        self.toggle()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { self.inspectPanel() }
      }
      return
    }
    Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
      Task { @MainActor in self?.check() }
    }
    if test {
      Task {
        await self.verifySetup()
        self.start()
      }
    } else {
      start()
    }
  }
  // 在真实菜单栏窗口内检查每块屏幕，最后强制窄高度验证滚动布局。
  func inspectPanel() {
    guard let v = pop.contentViewController?.view, let w = v.window, let screen = panelScreen else {
      exit(12)
    }
    let box = w.convertToScreen(v.convert(v.bounds, to: nil))
    let natural = NSHostingView(rootView: Panel(model: self)).fittingSize.height
    print("screen", screen.visibleFrame, "window", w.frame, "content", box, "natural", natural)
    guard w.isVisible, screen.visibleFrame.contains(w.frame), screen.visibleFrame.contains(box),
      abs(box.height - min(ceil(natural), heightLimit ?? screen.visibleFrame.height - 12)) < 1
    else { exit(13) }
    if verifyStep == 0, let bitmap = v.bitmapImageRepForCachingDisplay(in: v.bounds) {
      v.cacheDisplay(in: v.bounds, to: bitmap)
      let image = NSImage(size: v.bounds.size)
      image.lockFocus()
      NSColor.windowBackgroundColor.setFill()
      v.bounds.fill()
      bitmap.draw(in: v.bounds)
      image.unlockFocus()
      if let data = image.tiffRepresentation,
        let png = NSBitmapImageRep(data: data)?.representation(using: .png, properties: [:])
      {
        try? png.write(to: URL(fileURLWithPath: paths.root + "/dist/menu-preview.png"))
      }
    }
    let screens = NSScreen.screens
    if heightLimit != nil {
      func findScroll(_ view: NSView) -> NSScrollView? {
        if let scroll = view as? NSScrollView { return scroll }
        for child in view.subviews {
          if let scroll = findScroll(child) { return scroll }
        }
        return nil
      }
      guard let scroll = findScroll(v), let document = scroll.documentView,
        document.bounds.height > scroll.contentSize.height
      else { exit(14) }
      let bottom = document.isFlipped ? document.bounds.maxY - 1 : document.bounds.minY
      document.scrollToVisible(NSRect(x: 0, y: bottom, width: 1, height: 1))
      let visible = scroll.documentVisibleRect
      let gap =
        document.isFlipped
        ? document.bounds.maxY - visible.maxY : visible.minY - document.bounds.minY
      print("scroll bottom gap", gap)
      guard abs(gap) < 1 else { exit(15) }
      pop.cancelOperation(nil)
      guard !pop.isVisible else { exit(16) }
      print("PASS: menu geometry, screen changes, scroll to bottom, dismissal")
      exit(0)
    }
    if verifyStep < screens.count {
      panelScreen = screens[verifyStep]
      panelX =
        verifyStep == 0 ? screens[verifyStep].frame.maxX - 2 : screens[verifyStep].frame.minX + 2
    } else {
      heightLimit = 260
    }
    verifyStep += 1
    if verifyStep == 1 { message = "服务暂时无法连接，请检查运行日志、钥匙串或重复启动。" }
    layoutPanel()
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.45) { self.inspectPanel() }
  }
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
    if setupWindow != nil {
      showSetup()
    } else if health != nil {
      dashboard()
    } else {
      toggle()
    }
    return true
  }
  @objc func toggle() {
    if setupWindow != nil { showSetup(); return }
    if pop.isVisible {
      pop.orderOut(nil)
      return
    }
    if let button = status.button {
      NSApp.activate(ignoringOtherApps: true)
      let point = NSEvent.mouseLocation
      guard
        let screen = NSScreen.screens.first(where: { $0.frame.contains(point) }) ?? button.window?
          .screen ?? NSScreen.main
      else { return }
      let anchor = button.convert(button.bounds, to: nil)
      let location = button.window?.convertToScreen(anchor).midX ?? point.x
      let x = abs(location - point.x) <= button.bounds.width ? location : point.x
      panelScreen = screen
      panelX = x
      layoutPanel()
      pop.makeKeyAndOrderFront(nil)
    }
  }
  var panelScreen: NSScreen?
  var panelX: CGFloat = 0
  var heightLimit: CGFloat?
  @objc func screenChanged() {
    if pop.isVisible { pop.orderOut(nil) }
  }
  func layoutPanel() {
    guard let screen = panelScreen else { return }
    let content = Panel(model: self)
    let natural = NSHostingView(rootView: content).fittingSize
    let available = min(screen.visibleFrame.height - 12, heightLimit ?? .greatestFiniteMagnitude)
    let height = max(1, min(ceil(natural.height), available))
    let root: AnyView
    if height < natural.height {
      root = AnyView(ScrollView(.vertical) { content }.frame(width: natural.width, height: height))
    } else {
      root = AnyView(content)
    }
    let shape = RoundedRectangle(cornerRadius: 18, style: .continuous)
    let surface = AnyView(
      root.frame(width: natural.width, height: height, alignment: .top)
        .background(.regularMaterial).clipShape(shape)
        .overlay(shape.strokeBorder(Color.primary.opacity(0.12))))
    if let host = pop.contentViewController as? NSHostingController<AnyView> {
      host.rootView = surface
    } else {
      let host = NSHostingController(rootView: surface)
      host.sizingOptions = []
      pop.contentViewController = host
    }
    // 以点击所在屏幕为准，避免菜单栏代理窗口位于另一块屏幕时弹窗越界。
    let bounds = screen.visibleFrame
    let x = max(bounds.minX + 6, min(panelX - natural.width / 2, bounds.maxX - natural.width - 6))
    pop.setFrame(
      NSRect(x: round(x), y: floor(bounds.maxY - height - 6), width: natural.width, height: height),
      display: true)
  }
  private lazy var menuIcon: NSImage? = {
    let pocket = NSApp.applicationIconImage.copy() as? NSImage
    pocket?.size = NSSize(width: 21, height: 21)
    return pocket
  }()
  func update() {
    let symbol =
      health?.attention == true
      ? "exclamationmark.bubble.fill" : "bubble.left.and.text.bubble.right.fill"
    let image =
      NSImage(systemSymbolName: symbol, accessibilityDescription: "Doraemon")
      ?? NSImage(systemSymbolName: "bubble.left.fill", accessibilityDescription: "Doraemon")
    status.button?.image = health?.attention == true ? image : (menuIcon ?? image)
    status.button?.imagePosition = .imageLeading
    status.button?.attributedTitle = NSAttributedString(
      string: " ●",
      attributes: [.foregroundColor: NSColor(tint), .font: NSFont.systemFont(ofSize: 11)])
    status.button?.toolTip = "Doraemon · " + state
  }
  func record(_ line: String) {
    let text = ISO8601DateFormatter().string(from: Date()) + "  " + line + "\n"
    if let size = try? logURL.resourceValues(forKeys: [.fileSizeKey]).fileSize, size > 256000 {
      try? Data().write(to: logURL, options: .atomic)
    }
    if !FileManager.default.fileExists(atPath: logURL.path) {
      FileManager.default.createFile(
        atPath: logURL.path, contents: nil, attributes: [.posixPermissions: 0o600])
    }
    guard let file = try? FileHandle(forWritingTo: logURL) else { return }
    defer { try? file.close() }
    do {
      try file.seekToEnd()
      try file.write(contentsOf: Data(text.utf8))
    } catch {}
  }
  func showLog() {
    pop.orderOut(nil)
    NSWorkspace.shared.open(logURL)
  }
  func process(_ args: [String]) -> Process {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: paths.node)
    // Node 启动时会读取当前目录。脚本按绝对路径加载，避免在文稿目录中初始化工作目录。
    let script = URL(fileURLWithPath: paths.root).appendingPathComponent(args[0])
    p.arguments = [script.path] + args.dropFirst()
    p.currentDirectoryURL = folder
    p.environment = [
      "HOME": NSHomeDirectory(),
      "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      "CODEX_BIN": paths.codex, "DORAEMON_APP": Bundle.main.executableURL!.path,
      "LANG": "en_US.UTF-8",
    ]
    p.standardError = FileHandle.nullDevice
    p.standardOutput = FileHandle.nullDevice
    return p
  }
  func start() {
    guard child == nil else { return }
    if !test && !hasOwner { update(); showSetup(); return }
    retry?.invalidate()
    retrying = false
    let p = process(
      test
        ? ["scripts/native-fixture.ts", folder.path]
        : ["src/private-service.ts", "--admin", "--all-local"])
    let out = Pipe()
    input = Pipe()
    p.standardInput = input
    p.standardOutput = out
    message = ""
    p.terminationHandler = { [weak self] p in DispatchQueue.main.async { self?.ended(p) } }
    do { try p.run() } catch {
      message = "启动失败，请检查项目路径、Node 和文件访问权限。"
      failures += 1
      record(message)
      update()
      return
    }
    child = p
    running = true
    startTime = Date()
    last = Date()
    update()
    record("正在启动本机服务")
    Task.detached { [weak self] in
      do {
        for try await line in out.fileHandleForReading.bytes.lines {
          if line.hasPrefix("DORAEMON_STATUS "),
            let h = try? JSONDecoder().decode(Health.self, from: Data(line.dropFirst(16).utf8))
          {
            DispatchQueue.main.async { if self?.child === p { self?.receive(h) } }
          } else if line.hasPrefix("DORAEMON_REPLY ") {
            let bytes = Data(line.dropFirst("DORAEMON_REPLY ".count).utf8)
            if let header = try? JSONDecoder().decode(ResponseID.self, from: bytes) {
              DispatchQueue.main.async {
                if self?.child === p { self?.pending.removeValue(forKey: header.id)?(bytes) }
              }
            }
          } else if [
            "本机服务已加载", "机器人身份已确认", "private startup failed", "native read unavailable",
            "native card update unconfirmed",
            "group queue unavailable", "card updated done", "card updated failed", "reconnected",
          ].contains(line) {
            DispatchQueue.main.async { self?.record(line) }
          }
        }
      } catch {}
    }
  }
  var restart = false
  var quitting = false
  func receive(_ h: Health) {
    if stopping { return }
    let before = health
    health = h
    last = Date()
    login = h.login
    if h.online {
      if before?.online != true { message = "" }
      wake = nil
      if Date().timeIntervalSince(startTime) > 60 { failures = 0 }
    }
    if before?.online != h.online {
      record(h.online ? "飞书在线" : "飞书连接中")
      if !h.online && before != nil { notify("飞书连接已断开，正在重连") }
    }
    if h.attention && before?.attention != true { notify("Codex 正等待确认，请在电脑查看") }
    update()
    if test {
      if verifyStep == 0 {
        verifyStep = 1
        dashboard()
      } else if verifyStep == 3 {
        verifyStep = 4
        control(true)
      } else if verifyStep == 5 {
        verifyStep = 6
        control(false)
      }
    } else if pendingOpen {
      pendingOpen = false
      dashboard()
    }
  }
  func ended(_ p: Process) {
    guard child === p else { return }
    child = nil
    let interrupted = pending
    pending.removeAll()
    for resolve in interrupted.values { resolve(nil) }
    input = nil
    running = false
    health = nil
    let deliberate = stopping
    stopping = false
    if window?.isVisible == true { pendingOpen = true }
    window?.orderOut(nil)
    window = nil
    if quitting {
      NSApp.terminate(nil)
      return
    }
    if deliberate {
      record("服务已停止")
      update()
      if test && verifyStep == 6 {
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) {
          guard self.child == nil else { exit(10) }
          print("PASS: window, SwiftUI, native IPC, crash recovery, restart and stop")
          exit(0)
        }
        return
      }
      if restart {
        restart = false
        if test { verifyStep = 5 }
        start()
      }
      return
    }
    failures += 1
    if test && verifyStep == 2 { verifyStep = 3 }
    message = "服务异常退出，正在自动恢复。"
    if failures >= 4 { message = "连续启动失败，请检查运行日志、钥匙串或重复启动。" }
    record(message)
    if failures == 1 || failures == 4 { notify(message) }
    update()
    let delay = test ? 0.5 : min(120.0, Double(failures * failures * 3))
    retrying = true
    retry = Timer.scheduledTimer(withTimeInterval: delay, repeats: false) { [weak self] _ in
      Task { @MainActor in if self?.retrying == true { self?.start() } }
    }
  }
  func confirmBusy() -> Bool {
    guard let h = health, h.active > 0 else { return true }
    let alert = NSAlert()
    alert.messageText = "还有 \(h.active) 个任务，确定中断回传吗？"
    alert.informativeText = "停止机器人不会撤销已进入 Codex 的任务。"
    alert.addButton(withTitle: "取消")
    alert.addButton(withTitle: "继续")
    return alert.runModal() == .alertSecondButtonReturn
  }
  func control(_ run: Bool) {
    if stopping || !confirmBusy() { return }
    retry?.invalidate()
    retrying = false
    failures = 0
    message = ""
    guard let p = child else {
      if run { start() } else { update() }
      return
    }
    restart = run
    stopping = true
    update()
    try? input?.fileHandleForWriting.close()
    if p.isRunning { p.terminate() }
  }
  func quit() {
    guard confirmBusy() else { return }
    quitting = true
    retry?.invalidate()
    retrying = false
    if let p = child, p.isRunning {
      try? input?.fileHandleForWriting.close()
      p.terminate()
    } else {
      NSApp.terminate(nil)
    }
  }
  func applicationWillTerminate(_ notification: Notification) {
    onboarding?.cancel()
    try? input?.fileHandleForWriting.close()
    if let p = child, p.isRunning { p.terminate() }
  }
  @objc func awake() {
    last = Date()
    wake = Date()
    record("电脑已唤醒，正在检查服务")
  }
  func check() {
    guard running, !stopping else { return }
    // 首次心跳前可能在等待系统授权或飞书认证，运行中的心跳仍按 45 秒检查。
    if health == nil {
      guard Date().timeIntervalSince(startTime) > 120 else { return }
      wake = nil
      record("首次启动超时，检查文稿访问、钥匙串和飞书连接")
      control(true)
      return
    }
    if Date().timeIntervalSince(last) > 45
      || (wake.map { Date().timeIntervalSince($0) > 30 } ?? false)
    {
      wake = nil
      if (health?.active ?? 0) == 0 {
        record("心跳或唤醒检查超时，尝试恢复")
        control(true)
      } else {
        message = "连接异常，仍有任务，请在电脑核对。"
      }
    }
  }
  func setLogin(_ value: Bool) {
    guard !test else { return }
    let p = process(["scripts/native-login.ts", value ? "on" : "off"])
    do {
      try p.run()
      p.waitUntilExit()
      if p.terminationStatus == 0 {
        login = value
        message = ""
        record(value ? "已打开登录自启" : "已关闭登录自启")
      } else {
        message = "登录项配置失败，请检查是否已有其他启动项。"
      }
    } catch { message = "无法更改登录项。" }
  }
  func setNotifications(_ value: Bool) {
    guard !test else { return }
    if !value {
      notifications = false
      UserDefaults.standard.set(false, forKey: "notices")
      return
    }
    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) {
      granted, _ in
      DispatchQueue.main.async {
        self.notifications = granted
        UserDefaults.standard.set(granted, forKey: "notices")
        if !granted { self.message = "请在系统设置中允许 Doraemon 发送通知。" }
      }
    }
  }
  func notify(_ text: String) {
    guard notifications, !test else { return }
    let content = UNMutableNotificationContent()
    content.title = "Doraemon"
    content.body = text
    UNUserNotificationCenter.current().add(
      UNNotificationRequest(identifier: "doraemon-state", content: content, trigger: nil))
  }
  nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter, willPresent notification: UNNotification,
    withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
  ) { completionHandler([.banner]) }
  var pending: [String: (Data?) -> Void] = [:]
  let writer = DispatchQueue(label: "local.doraemon.commands")
  // 窗口关闭按钮和抽屉共用草稿保护，避免误关时丢失未保存的授权。
  func windowShouldClose(_ sender: NSWindow) -> Bool {
    guard sender === window,
      let host = sender.contentViewController as? NSHostingController<Dashboard>,
      let flow = host.rootView.model.drawer
    else { return true }
    if flow.busy { return false }
    if flow.dirty {
      flow.close()
      return false
    }
    return true
  }
  func windowWillClose(_ notification: Notification) {
    if let w = notification.object as? NSWindow, w === setupWindow {
      onboarding?.cancel()
      NSApp.terminate(nil)
      return
    }
    if let w = notification.object as? NSWindow, w === window { window = nil }
  }
  func dashboard() {
    pop.orderOut(nil)
    if window == nil {
      let workspace = Workspace(controller: self)
      let host = NSHostingController(rootView: Dashboard(model: workspace))
      let w = NSWindow(contentViewController: host)
      w.styleMask = [.titled, .resizable, .closable, .miniaturizable]
      w.title = "Doraemon"
      w.minSize = NSSize(width: 780, height: 540)
      w.setContentSize(
        NSSize(
          width: min(1100, (NSScreen.main?.visibleFrame.width ?? 1140) - 40),
          height: min(740, (NSScreen.main?.visibleFrame.height ?? 820) - 80)))
      w.isReleasedWhenClosed = false
      w.delegate = self
      w.center()
      window = w
      if test && verifyStep == 1 {
        Task {
          do {
            try await workspace.verify()
            guard w.isVisible else { exit(11) }
            verifyStep = 2
            child?.terminate()
          } catch { exit(11) }
        }
      }
    }
    NSApp.activate(ignoringOtherApps: true)
    window?.makeKeyAndOrderFront(nil)
  }
}
