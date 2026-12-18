import AppKit
import SwiftUI

// 使用 SwiftUI 的属性包装器，以兼容未附带宏插件的 Command Line Tools。
typealias ViewState<Value> = SwiftUI.State<Value>

struct ResponseID: Decodable { let id: String }
private struct Reply<T: Decodable>: Decodable {
  let result: T?
  let error: String?
}
private struct Failure: LocalizedError {
  var errorDescription: String?
  init(_ text: String) { errorDescription = text }
}

extension Controller {
  // 写入串行化，避免大请求阻塞主线程。超时后不重发可能已经生效的修改。
  func request<T: Decodable>(_ method: String, _ body: [String: Any] = [:]) async throws -> T {
    guard let file = input?.fileHandleForWriting, health != nil, !stopping else {
      throw Failure("服务已停止")
    }
    let id = UUID().uuidString
    var bytes = try JSONSerialization.data(withJSONObject: [
      "id": id, "method": method, "data": body,
    ])
    guard bytes.count <= 512 * 1024 else { throw Failure("选择的成员过多") }
    bytes.append(10)
    let frame = bytes
    let data: Data? = await withCheckedContinuation { continuation in
      pending[id] = { continuation.resume(returning: $0) }
      writer.async {
        do { try file.write(contentsOf: frame) } catch {
          DispatchQueue.main.async { self.pending.removeValue(forKey: id)?(nil) }
        }
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + 30) { [weak self] in
        self?.pending.removeValue(forKey: id)?(nil)
      }
    }
    try Task.checkCancellation()
    guard let data else { throw Failure("服务未响应，请刷新核对操作结果。") }
    let reply = try JSONDecoder().decode(Reply<T>.self, from: data)
    if let result = reply.result { return result }
    switch reply.error {
    case "stale", "conflict": throw Failure("绑定已变更，请关闭编辑窗口并刷新。")
    case "member", "scope": throw Failure("请核对群成员、负责人及会话是否仍可用。")
    case "missing": throw Failure("找不到该会话，请刷新。")
    default: throw Failure("操作失败，请检查连接和访问权限后刷新。")
    }
  }
}
struct Preferences: Decodable, Equatable {
  var direct: Bool
  var groups: Bool
  var minutes, memory: Int
  enum CodingKeys: String, CodingKey {
    case direct = "private"
    case groups, minutes, memory
  }
}
struct Entry: Decodable, Identifiable { let id, name: String }
struct Conversation: Decodable, Identifiable {
  let id, name: String
  let project: String?
  let updated: Double
}
struct Index: Decodable {
  var projects: [Entry] = []
  var threads: [Conversation] = []
  func title(_ t: Conversation) -> String {
    (projects.first { $0.id == t.project }?.name ?? "未归类") + "  /  " + t.name
  }
}
struct LinkInfo: Decodable, Identifiable {
  let chat, code, thread, state, revision: String
  let primary, all: Bool?
  let readers: [String]
  let owners: [String: String]
  var id: String { code }
}
struct Job: Decodable, Identifiable {
  let id, state, channel: String
  let thread, code: String?
  let created: Double
  var status: String {
    [
      "desktop_wait": "等待桌面接收", "desktop_running": "原会话回答中",
      "done": "已完成", "failed": "处理失败", "waiting": "等待答复", "queued": "已排队", "native_wait": "已入队",
      "native_running": "处理中", "native_returning": "回传待确认", "uncertain": "发送待确认",
      "delivered": "已回传", "cancelled": "已取消", "answered": "已答复", "sending": "发送中",
      "available": "可查询", "injecting": "回传中",
    ][state] ?? state
  }
}
struct Snapshot: Decodable {
  let settings: Preferences
  let bindings: [LinkInfo]
  let tasks: [Job]
}
struct Preview: Decodable {
  struct Dialogue: Decodable { let question, answer: String }
  let dialogue: Dialogue?
  let loaded: Bool
}
struct ResultInfo: Decodable {
  let text: String
  let elapsed: Double?
}
enum Page: String, CaseIterable, Identifiable {
  case home = "数据概览"
  case groups = "群聊管理"
  case sessions = "会话管理"
  case jobs = "任务记录"
  case settings = "系统设置"
  var id: String { rawValue }
  var icon: String {
    switch self {
    case .home: return "square.grid.2x2"
    case .groups: return "person.2"
    case .sessions: return "bubble.left.and.bubble.right"
    case .jobs: return "checklist"
    case .settings: return "gearshape"
    }
  }
}
@MainActor final class Workspace: ObservableObject {
  let controller: Controller
  @Published var state: Snapshot?
  @Published var directoryRevision: String?
  @Published var hasIndex = false
  @Published var hasGroups = false
  @Published var index = Index()
  @Published var chats: [Entry] = []
  @Published var drawer: BindingFlow?
  @Published var toast: String?
  @Published var page: Page? = .home
  @Published var problem: String?
  @Published var loading = false
  private var revision = 0
  init(controller: Controller) { self.controller = controller }
  func refreshState() async {
    revision += 1
    let expected = revision
    do {
      let next: Snapshot = try await controller.request("state")
      if expected == revision { state = next }
    } catch {
      if !Task.isCancelled { problem = error.localizedDescription }
    }
  }
  func refresh() async {
    guard !loading else { return }
    loading = true
    defer { loading = false }
    problem = nil
    await refreshState()
    if Task.isCancelled { return }
    do {
      index = try await controller.request("catalog")
      hasIndex = true
    } catch {
      hasIndex = false
      problem = "无法读取 Codex 会话，请刷新。"
    }
    if Task.isCancelled { return }
    do {
      chats = try await controller.request("chats")
      hasGroups = true
      directoryRevision = UUID().uuidString
    } catch {
      hasGroups = false
      problem = "无法读取飞书群列表，请检查连接和权限。"
    }
  }
  func group(_ id: String?) -> String { chats.first { $0.id == id }?.name ?? "未找到群聊" }
  func title(_ id: String?) -> String { index.threads.first { $0.id == id }?.name ?? "未找到会话" }
  func name(_ job: Job) -> String {
    if job.channel == "私聊" { return title(job.thread) }
    return group(state?.bindings.first { $0.code == job.code }?.chat)
  }
  func verify() async throws {
    for _ in 0..<50 {
      if state != nil && !loading && !chats.isEmpty { break }
      try await Task.sleep(for: .milliseconds(100))
    }
    guard state != nil, index.threads.first?.id == "sample", chats.first?.id == "oc_test" else {
      throw Failure("fixture")
    }
    let members: [Entry] = try await controller.request("members", ["chat": "oc_test"])
    let preview: Preview = try await controller.request("preview", ["id": "sample"])
    let result: ResultInfo = try await controller.request("result", ["job": "sample"])
    guard members.count == 2, preview.dialogue?.answer.hasPrefix("按最新") == true,
      result.text == "已完成"
    else {
      throw Failure("response")
    }
    guard state?.tasks.first?.status == "已完成", state?.bindings.first?.primary == true else {
      throw Failure("snapshot")
    }
    let settings: Preferences = try await controller.request(
      "settings", ["private": true, "groups": true, "minutes": 30, "memory": 1])
    guard settings == state?.settings else { throw Failure("settings") }
    let days = DailyCounts.series(
      state?.tasks ?? [], days: 14,
      now: Date(timeIntervalSince1970: (state?.tasks.first?.created ?? 0) / 1000))
    guard days.count == 14, days.last?.all == 24, days.last?.done == 22, days.first?.all == 10
    else { throw Failure("trend") }
    for tab in Page.allCases {
      page = tab
      try await Task.sleep(for: .milliseconds(350))
      try capture(tab == .home ? "preview" : String(describing: tab))
    }
    try await verifyDrawer()
  }
  private func capture(_ name: String) throws {
    guard controller.test, let view = controller.window?.contentView,
      let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds)
    else { throw Failure("window") }
    view.cacheDisplay(in: view.bounds, to: bitmap)
    try bitmap.representation(using: .png, properties: [:])?.write(
      to: URL(fileURLWithPath: controller.paths.root + "/dist/workspace-" + name + ".png"))
  }
  private func verifyDrawer() async throws {
    guard controller.test, chats.count >= 3 else { throw Failure("test data") }
    page = .groups
    try await Task.sleep(for: .milliseconds(330))
    let flow = BindingFlow(model: self, chat: chats[0])
    drawer = flow
    try await Task.sleep(for: .milliseconds(600))
    guard flow.ready, flow.draft.owners.count == 2, flow.draft.active,
      !flow.dirty
    else {
      throw Failure("member load")
    }
    guard flow.summary.contains("测试库联调数据") else { throw Failure("integration summary") }
    try capture("drawer")
    flow.screen = .sessions
    try await Task.sleep(for: .milliseconds(330))
    try capture("choose-session")
    flow.draft.select("sample-1")
    guard !flow.draft.active, flow.dirty else { throw Failure("scope") }
    let detached = BindingFlow(model: self, chat: chats[0])
    detached.draft.select("sample-1")
    detached.choose(chats[1])
    guard case .change(let next) = detached.decision, next.id == chats[1].id,
      detached.chat?.id == chats[0].id
    else { throw Failure("discard") }
    flow.accept(.change(chats[2]))
    try await Task.sleep(for: .milliseconds(110))
    flow.choose(chats[1])
    try await Task.sleep(for: .milliseconds(600))
    guard flow.ready, flow.people.count == 300,
      flow.names["ou_member_000000"] != flow.names["ou_member_000001"],
      flow.draft.owners.isEmpty, flow.draft.readers.isEmpty, flow.draft.thread.isEmpty,
      flow.original == nil
    else { throw Failure("group isolation") }
    flow.screen = .readers
    flow.draft.readers = ["ou_member_000000", "ou_member_000001"]
    controller.window?.setContentSize(NSSize(width: 780, height: 540))
    try await Task.sleep(for: .milliseconds(420))
    try capture("choose-members")
    flow.back()
    try await Task.sleep(for: .milliseconds(320))
    try capture("compact")
    flow.draft.select("sample")
    flow.commit(removing: false)
    try await Task.sleep(for: .milliseconds(300))
    guard drawer === flow, !flow.failure.isEmpty, !flow.busy else { throw Failure("failed save") }
    flow.draft.owners["产品"] = "ou_member_000000"
    flow.commit(removing: false)
    try await Task.sleep(for: .milliseconds(450))
    guard drawer == nil, toast != nil else { throw Failure("success feedback") }
    print("PASS: drawer, 300 members, duplicate names, switched groups, compact window")
  }
}

struct Detail: View {
  @Environment(\.dismiss) var dismiss
  let model: Workspace
  let title: String
  let job: Job
  @ViewState private var text: String?
  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      HStack {
        Text(title).font(.title2.bold()).lineLimit(2)
        Spacer()
        Button("完成") { dismiss() }.keyboardShortcut(.cancelAction)
      }
      Divider()
      ScrollView {
        if let text {
          Text(verbatim: text).textSelection(.enabled).frame(
            maxWidth: .infinity, alignment: .leading)
        } else {
          ProgressView()
        }
      }
    }.padding(22).frame(width: 570, height: 410)
      .task {
        do {
          let j = job
          var info =
            j.channel + " · " + j.status + " · "
            + Date(timeIntervalSince1970: j.created / 1000).formatted()
          if j.channel == "私聊" {
            let result: ResultInfo = try await model.controller.request("result", ["job": j.id])
            if let ms = result.elapsed {
              info += "\n处理耗时 " + String(format: "%.1f", ms / 1000) + " 秒"
            }
            info += "\n\n" + result.text
          } else {
            info += "\n\n群聊任务仅展示状态。"
          }
          text = info
        } catch { text = error.localizedDescription }
      }
  }
}

struct SettingsPane: View {
  @ObservedObject var model: Workspace
  @ObservedObject var service: Controller
  @ViewState private var draft: Preferences
  @ViewState private var confirm = false
  @ViewState private var busy = false
  @ViewState private var note = ""
  init(model: Workspace, initial: Preferences) {
    self.model = model
    service = model.controller
    _draft = State(initialValue: initial)
  }
  var body: some View {
    Form {
      Section("消息通道") {
        Toggle("本人私聊", isOn: $draft.direct)
        Toggle("群聊问答", isOn: $draft.groups)
        Text("关闭通道后停止接收新请求，已提交的任务会继续处理。").foregroundStyle(.secondary)
      }.toggleStyle(.switch)
      Section("任务与上下文") {
        Stepper("原会话等待时间  \(draft.minutes) 分钟", value: $draft.minutes, in: 1...120)
        Stepper("群内引用追问保留  \(draft.memory) 轮", value: $draft.memory, in: 0...5)
        HStack {
          Text(note).foregroundStyle(.secondary)
          Spacer()
          Button("保存设置") { confirm = true }.buttonStyle(.borderedProminent).disabled(
            busy || draft == model.state?.settings)
        }
      }
      Section("本机 · 更改立即生效") {
        Toggle("登录时自动启动", isOn: Binding(get: { service.login }, set: { service.setLogin($0) }))
        Toggle(
          "异常与审批通知",
          isOn: Binding(get: { service.notifications }, set: { service.setNotifications($0) }))
        if !service.message.isEmpty { Text(service.message).foregroundStyle(.orange) }
      }.toggleStyle(.switch).disabled(service.test)
    }.formStyle(.grouped).disabled(busy).onChange(of: draft) { note = "" }
      .alert("保存设置？", isPresented: $confirm) {
        Button("取消", role: .cancel) {}
        Button("保存") { save() }
      } message: {
        Text(
          "本人私聊将" + (draft.direct ? "开启" : "关闭") + "，群聊问答将" + (draft.groups ? "对所有已启用绑定生效。" : "关闭。")
        )
      }
  }
  func save() {
    busy = true
    Task {
      defer { busy = false }
      do {
        let value: Preferences = try await service.request(
          "settings",
          [
            "private": draft.direct, "groups": draft.groups, "minutes": draft.minutes,
            "memory": draft.memory,
          ])
        draft = value
        await model.refreshState()
        note = "设置已保存"
      } catch { note = error.localizedDescription }
    }
  }
}
