import AppKit
import Security
import SwiftUI

@MainActor
final class Onboarding: ObservableObject {
  unowned let controller: Controller
  @Published var appID = ""
  @Published var secret = ""
  @Published var code = ""
  @Published var error = ""
  @Published var busy = false
  @Published var paired = false
  @Published var login = false
  private var task: Process?
  private var pipe: Pipe?

  init(_ controller: Controller) {
    self.controller = controller
    login = controller.login
  }

  // 认证成功才存入登录钥匙串。已有同名条目由服务核对，不静默覆盖。
  private func storeSecret() -> Bool {
    let fields: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: "feishu-codex",
      kSecAttrAccount as String: appID,
      kSecValueData as String: Data(secret.utf8),
    ]
    let result = SecItemAdd(fields as CFDictionary, nil)
    return result == errSecSuccess || result == errSecDuplicateItem
  }

  func cancel() {
    if let p = task, p.isRunning { p.terminate() }
    try? pipe?.fileHandleForWriting.close()
    pipe = nil
    task = nil
    secret = ""
    code = ""
    busy = false
  }

  func connect() {
    guard task == nil, !controller.test else { return }
    appID = appID.trimmingCharacters(in: .whitespacesAndNewlines)
    secret = secret.trimmingCharacters(in: .whitespacesAndNewlines)
    guard appID.range(of: "^cli_[A-Za-z0-9_]+$", options: .regularExpression) != nil,
      !secret.isEmpty, secret.utf8.count <= 512, appID.utf8.count <= 128
    else {
      error = "请检查 App ID 和 App Secret。"
      return
    }
    error = ""
    busy = true
    let p = controller.process(["scripts/pair.ts"])
    let input = Pipe()
    let out = Pipe()
    p.standardInput = input
    p.standardOutput = out
    task = p
    pipe = input
    do {
      let data = try JSONEncoder().encode(["appId": appID, "secret": secret])
      try p.run()
      try input.fileHandleForWriting.write(contentsOf: data + Data([10]))
    } catch {
      cancel()
      self.error = "无法启动配对，请检查源码和 Node 路径。"
      return
    }
    Task { [weak self] in
      do {
        for try await line in out.fileHandleForReading.bytes.lines {
          guard let self, self.task === p else { return }
          if line == "AUTHENTICATED" {
            guard self.storeSecret() else {
              self.cancel()
              self.error = "无法保存凭据，请解锁登录钥匙串后重试。"
              return
            }
            self.secret = ""
            try input.fileHandleForWriting.write(contentsOf: Data("CONNECT\n".utf8))
          } else if line.range(of: "^PAIR [a-f0-9]{12}$", options: .regularExpression) != nil {
            self.code = String(line.dropFirst(5))
          }
        }
      } catch {
        if p.isRunning { p.terminate() }
      }
      guard let self, self.task === p else { return }
      await Task.detached { p.waitUntilExit() }.value
      guard self.task === p else { return }
      self.cancel()
      switch p.terminationStatus {
      case 0 where self.controller.hasOwner: self.paired = true
      case 2: self.error = "已配对或有服务正在运行，请先退出其他实例。"
      case 3: self.error = "钥匙串中的凭据不一致，请检查 feishu-codex 对应的账户。"
      case 4: self.error = "本地配对记录写入失败，请检查用户数据目录权限。"
      case 5: self.error = "配对码已过期，请重新连接生成新码。"
      case 6: self.error = "长连接失败，请检查网络和飞书事件配置。"
      default: self.error = "连接失败，请检查应用凭据、机器人能力、网络及钥匙串访问权限。"
      }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 90) { [weak self] in
      guard let self, self.task === p, self.code.isEmpty else { return }
      self.cancel()
      self.error = "连接超时，请检查飞书配置及钥匙串授权后再试。"
    }
  }
}

struct SetupView: View {
  @ObservedObject var model: Onboarding
  var body: some View {
    VStack(alignment: .leading, spacing: 20) {
      HStack(spacing: 14) {
        Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 60, height: 60)
        VStack(alignment: .leading, spacing: 5) {
          Text("Doraemon").font(.title.bold())
          Text("在这台 Mac 上连接你自己的飞书机器人").foregroundStyle(.secondary)
        }
      }
      HStack(spacing: 10) {
        ForEach(Array(["连接应用", "本人配对", "完成"].enumerated()), id: \.offset) { i, title in
          let step = model.paired ? 2 : model.code.isEmpty ? 0 : 1
          HStack {
            Image(systemName: i < step ? "checkmark.circle.fill" : "\(i+1).circle.fill")
            Text(title).font(.headline)
          }.foregroundStyle(i <= step ? Palette.blue : Color.secondary)
          if i < 2 { Rectangle().fill(Color.secondary.opacity(0.22)).frame(height: 1) }
        }
      }
      if model.paired {
        Label("本人身份已绑定", systemImage: "checkmark.seal.fill").font(.title2.bold()).foregroundStyle(
          .green)
        Text("打开工作台即可管理群聊。私聊机器人发送「项目」浏览本机 Codex 会话。")
        Toggle("登录 Mac 时自动启动", isOn: $model.login)
      } else if model.code.isEmpty {
        VStack(alignment: .leading, spacing: 8) {
          Text("App ID").bold()
          TextField("cli_…", text: $model.appID)
          Text("App Secret").bold().padding(.top, 4)
          SecureField("输入飞书应用密钥", text: $model.secret)
        }.textFieldStyle(.roundedBorder).controlSize(.large).disabled(model.busy)
        Label("密钥仅保存到本机登录钥匙串", systemImage: "lock.shield").foregroundStyle(.secondary)
        Link("打开飞书开放平台 ↗", destination: URL(string: "https://open.feishu.cn/app")!)
      } else {
        Text("在飞书中私聊你的机器人，发送下面整行文字。")
        Text("配对 " + model.code).font(.system(size: 22, weight: .semibold, design: .monospaced))
          .textSelection(.enabled).frame(maxWidth: .infinity).padding(18)
          .background(Palette.blue.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
        Text("15 分钟内有效，请勿转发。确保已经订阅接收消息事件并发布应用。")
          .foregroundStyle(.secondary)
      }
      if !model.error.isEmpty {
        Text(model.error).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 0)
      HStack {
        if model.busy {
          ProgressView().controlSize(.small)
          Text(model.code.isEmpty ? "正在连接飞书…" : "等待私聊配对…")
        }
        Spacer()
        if model.paired {
          Button("打开管理工作台") { model.controller.finishSetup() }.buttonStyle(.borderedProminent)
        } else if model.busy {
          Button("返回配置") { model.cancel() }
        } else {
          Button("测试连接并继续") { model.connect() }.buttonStyle(.borderedProminent).keyboardShortcut(
            .defaultAction)
        }
      }.controlSize(.large)
    }.padding(32).frame(width: 510, height: 510).background(Color(nsColor: .windowBackgroundColor))
      .tint(Palette.blue)
  }
}

extension Controller {
  var hasOwner: Bool {
    FileManager.default.fileExists(
      atPath: folder.appendingPathComponent("private-owner.sha256").path)
  }
  func showSetup() {
    pop.orderOut(nil)
    if setupWindow == nil {
      let model = Onboarding(self)
      onboarding = model
      let w = NSWindow(
        contentViewController: NSHostingController(rootView: SetupView(model: model)))
      w.title = "Doraemon · 首次配置"
      w.styleMask = [.titled, .closable, .miniaturizable]
      w.isReleasedWhenClosed = false
      w.center()
      w.delegate = self
      setupWindow = w
    }
    NSApp.activate(ignoringOtherApps: true)
    setupWindow?.makeKeyAndOrderFront(nil)
  }
  // 工作台自测使用独立窗口和模拟状态，不访问钥匙串或连接飞书。
  func verifySetup() async {
    guard test else { return }
    showSetup()
    guard let model = onboarding, let w = setupWindow, let view = w.contentView else { exit(12) }
    for step in 0...2 {
      model.code = step == 1 ? "示例配对码" : ""
      model.busy = step == 1
      model.paired = step == 2
      try? await Task.sleep(nanoseconds: 200_000_000)
      view.layoutSubtreeIfNeeded()
      guard w.isVisible, view.bounds.width >= 500, view.bounds.height >= 500 else { exit(12) }
      if step == 0, let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) {
        view.cacheDisplay(in: view.bounds, to: rep)
        let file = URL(fileURLWithPath: paths.root).appendingPathComponent("dist/setup-preview.png")
        try? rep.representation(using: .png, properties: [:])?.write(to: file)
      }
    }
    w.orderOut(nil)
    setupWindow = nil
    onboarding = nil
    print("PASS: onboarding screens")
  }

  func finishSetup() {
    guard !test, hasOwner, let model = onboarding, model.paired else { return }
    if model.login != login { setLogin(model.login) }
    setupWindow?.orderOut(nil)
    setupWindow = nil
    onboarding = nil
    pendingOpen = true
    start()
  }
}
