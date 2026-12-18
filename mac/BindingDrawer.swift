import SwiftUI

extension View {
  func liftOnHover() -> some View { modifier(HoverFeedback()) }
}
private struct HoverFeedback: ViewModifier {
  @Environment(\.accessibilityReduceMotion) var reduced
  @ViewState private var hover = false
  func body(content: Content) -> some View {
    content.background(
      RoundedRectangle(cornerRadius: 10).fill(Palette.blue.opacity(hover ? 0.07 : 0))
    )
    .overlay(
      RoundedRectangle(cornerRadius: 10).strokeBorder(Palette.blue.opacity(hover ? 0.33 : 0))
        .allowsHitTesting(false)
    )
    .offset(y: hover && !reduced ? -1 : 0)
    .animation(reduced ? nil : .easeOut(duration: 0.14), value: hover)
    .onHover { hover = $0 }
  }
}

struct BindingOptions: Equatable {
  static let roles = ["产品", "前端", "后端", "测试"]
  var thread: String
  var active: Bool
  var everyone: Bool
  var readers: Set<String>
  var owners: [String: String]
  init(_ old: LinkInfo? = nil) {
    thread = old?.thread ?? ""
    active = old?.state == "active"
    everyone = old?.all ?? false
    readers = Set(old?.readers ?? [])
    owners = old?.owners ?? [:]
  }
  mutating func select(_ id: String) {
    if id != thread {
      active = false
      thread = id
    }
  }
}

@MainActor final class BindingFlow: ObservableObject {
  enum Screen: Hashable {
    case groups, configuration, sessions, readers
    case owner(String)
    var title: String {
      switch self {
      case .groups: return "选择飞书群"
      case .configuration: return "群聊配置"
      case .sessions: return "选择默认会话"
      case .readers: return "选择提问成员"
      case .owner(let role): return "选择" + role + "负责人"
      }
    }
  }
  enum Decision: Identifiable {
    case close
    case change(Entry)
    case save, remove
    var id: String { title }
    var title: String {
      switch self {
      case .close: return "放弃未保存的修改？"
      case .change: return "放弃当前修改并切换群聊？"
      case .save: return "确认保存群聊配置？"
      case .remove: return "解除默认会话绑定？"
      }
    }
  }
  weak var model: Workspace?
  let index: Index
  let chats: [Entry]
  let proposed: String?
  @Published var chat: Entry?
  @Published var screen: Screen = .groups
  @Published var draft = BindingOptions()
  @Published var decision: Decision?
  @Published var people: [Entry] = []
  @Published var busy = false
  @Published var ready = false
  @Published var warning = ""
  @Published var failure = ""
  @Published var retry = 0
  private(set) var original: LinkInfo?
  private(set) var names: [String: String] = [:]
  private var initial = BindingOptions()
  init(model: Workspace, chat: Entry? = nil, proposed: String? = nil) {
    self.model = model
    self.index = model.index
    self.chats = model.chats
    self.proposed = proposed
    if let chat { reset(to: chat) }
  }
  func primary(_ id: String) -> LinkInfo? {
    model?.state?.bindings.first { $0.primary == true && $0.chat == id }
  }
  var thread: Conversation? { index.threads.first { $0.id == draft.thread } }
  var dirty: Bool { draft != initial }
  var missing: String? {
    if !ready { return "等待群成员加载" }
    if thread == nil { return "请选择默认会话" }
    if original != nil && !dirty { return "配置未变更" }
    return nil
  }
  func close() {
    guard !busy else { return }
    if dirty { decision = .close } else { model?.drawer = nil }
  }
  func back() {
    guard !busy else { return }
    if screen == .configuration || chat == nil { close() } else { screen = .configuration }
  }
  func choose(_ next: Entry) {
    guard !busy else { return }
    if next.id == chat?.id {
      screen = .configuration
      return
    }
    if dirty { decision = .change(next) } else { reset(to: next) }
  }
  // 不沿用上一个群的成员、负责人或版本。仅保留从会话页带入的会话选择。
  private func reset(to next: Entry) {
    chat = next
    original = primary(next.id)
    initial = BindingOptions(original)
    draft = initial
    if let proposed { draft.select(proposed) }
    people = []
    names = [:]
    ready = false
    failure = ""
    warning = ""
    retry += 1
    screen = .configuration
  }
  func loadMembers() async {
    guard let chat, let model else { return }
    let request = retry
    failure = ""
    do {
      let rows: [Entry] = try await model.controller.request("members", ["chat": chat.id])
      guard !Task.isCancelled, request == retry, self.chat?.id == chat.id else { return }
      let grouped = Dictionary(grouping: rows, by: \.name)
      var unique: [String: String] = [:]
      people = rows.filter { person in
        guard unique[person.id] == nil else { return false }
        unique[person.id] =
          (grouped[person.name]?.count ?? 0) > 1
          ? person.name + " · " + person.id.suffix(6) : person.name
        return true
      }
      names = unique
      let ids = Set(names.keys)
      if !draft.readers.isSubset(of: ids) || !Set(draft.owners.values).isSubset(of: ids) {
        draft.readers.formIntersection(ids)
        draft.owners = draft.owners.filter { ids.contains($0.value) }
        warning = "已从草稿移除离群成员，请核对提问权限和负责人。"
      }
      ready = true
    } catch {
      if !Task.isCancelled && request == retry { failure = "无法读取群成员，请检查权限后重试。" }
    }
  }
  var summary: String {
    var text = (chat?.name ?? "") + " → " + (thread?.name ?? "会话不可用")
    let scope = draft.readers.isEmpty ? "仅配对本人可提问" : "本人及指定成员可提问（名单 \(draft.readers.count) 人）"
    text +=
      "\n" + (draft.active ? "启用" : "暂停") + " · "
      + (draft.everyone ? "全群可提问" : scope)
    text += "\n原会话直连 · 继承会话权限，提示词不能强制阻止写入"
    text += "\n获准提问的成员可直接要求新增或修改测试库联调数据。"
    let contacts = BindingOptions.roles.compactMap { role in
      draft.owners[role].map { role + " " + (names[$0] ?? "未找到成员") }
    }
    if !contacts.isEmpty { text += "\n允许主动联系 " + contacts.joined(separator: "、") }
    if original != nil { text += "\n旧回复关联会失效，此绑定未发送的任务将取消。" }
    if model?.state?.settings.groups != true { text += "\n群聊总开关已关闭。" }
    return text
  }
  func commit(removing: Bool) {
    guard let model, let chat, !busy, removing ? original != nil : missing == nil else { return }
    busy = true
    failure = ""
    Task {
      defer { busy = false }
      do {
        if removing, let old = original {
          let _: Bool = try await model.controller.request(
            "unbind", ["code": old.code, "revision": old.revision])
        } else {
          let revision: Any = original.map { $0.revision as Any } ?? NSNull()
          let _: Bool = try await model.controller.request(
            "bind",
            [
              "chat": chat.id, "thread": draft.thread, "revision": revision,
              "active": draft.active,
              "readers": draft.everyone ? [] : Array(draft.readers), "all": draft.everyone,
              "owners": draft.owners,
            ])
        }
        await model.refreshState()
        if model.drawer === self {
          model.drawer = nil
          model.toast = removing ? "已解除绑定" : "已保存 · " + chat.name
        }
      } catch { failure = error.localizedDescription }
    }
  }
  func accept(_ d: Decision) {
    switch d {
    case .close: model?.drawer = nil
    case .change(let chat): reset(to: chat)
    case .save: commit(removing: false)
    case .remove: commit(removing: true)
    }
  }
}

struct BindingDrawer: View {
  @ObservedObject var flow: BindingFlow
  @Environment(\.accessibilityReduceMotion) var reduced
  @ViewState private var query = ""
  @ViewState private var project = ""
  @ViewState private var preview = ""
  @ViewState private var selectedOnly = false
  var motion: Animation? { reduced ? nil : .easeInOut(duration: 0.19) }
  var body: some View {
    VStack(spacing: 0) {
      header
      Divider()
      panel.id(flow.screen).transition(.opacity).frame(
        maxWidth: .infinity, maxHeight: .infinity, alignment: .top
      )
      .background(Palette.blue.opacity(0.035))
      Divider()
      footer
    }
    .background(Palette.paper).contentShape(Rectangle())
    .disabled(flow.busy)
    .onChange(of: flow.screen) {
      query = ""
      project = ""
      preview = ""
      selectedOnly = false
    }
    .animation(motion, value: flow.screen)
    .animation(motion, value: flow.draft.everyone)
    .animation(motion, value: flow.draft.active)
    .animation(motion, value: flow.draft.readers.count)
    .task(id: flow.retry) { await flow.loadMembers() }
    .alert(item: $flow.decision) { decision in
      switch decision {
      case .save:
        return Alert(
          title: Text(decision.title), message: Text(flow.summary),
          primaryButton: .default(Text("确认保存")) { flow.accept(decision) },
          secondaryButton: .cancel(Text("返回核对")))
      case .remove:
        return Alert(
          title: Text(decision.title),
          message: Text((flow.chat?.name ?? "") + " 将失去默认会话。旧回复关联会失效，该绑定未发送的任务会取消。"),
          primaryButton: .destructive(Text("解除绑定")) { flow.accept(decision) },
          secondaryButton: .cancel(Text("取消")))
      default:
        return Alert(
          title: Text(decision.title),
          primaryButton: .destructive(Text("放弃修改")) { flow.accept(decision) },
          secondaryButton: .cancel(Text("继续编辑")))
      }
    }
  }
  var header: some View {
    HStack(spacing: 12) {
      if flow.screen != .configuration && flow.chat != nil {
        Button {
          flow.back()
        } label: {
          Image(systemName: "chevron.left").frame(width: 24, height: 24)
        }.buttonStyle(.plain).help("返回配置")
      } else {
        Tile(symbol: "link", size: 36)
      }
      VStack(alignment: .leading, spacing: 3) {
        Text(flow.screen.title).font(.system(size: 19, weight: .bold))
        Text(subtitle).lineLimit(1).foregroundStyle(.secondary).font(.callout)
      }
      Spacer()
      Button {
        flow.close()
      } label: {
        Image(systemName: "xmark").font(.body.weight(.medium)).frame(width: 28, height: 28)
          .background(.secondary.opacity(0.1), in: Circle())
      }.buttonStyle(.plain).help("关闭")
    }.padding(.horizontal, 21).padding(.vertical, 12)
  }
  var subtitle: String {
    if flow.screen == .configuration { return "群内所有人都能看到回复，请只绑定可公开讨论的会话。" }
    if let chat = flow.chat { return chat.name }
    if let id = flow.proposed, let t = flow.index.threads.first(where: { $0.id == id }) {
      return "将绑定到 " + t.name
    }
    return "选择机器人所在的群，再配置会话和提问权限。"
  }
  @ViewBuilder var panel: some View {
    switch flow.screen {
    case .groups: groups
    case .configuration: configuration
    case .sessions: sessions
    case .readers: members(nil)
    case .owner(let role): members(role)
    }
  }
  var footer: some View {
    VStack(alignment: .leading, spacing: 10) {
      if flow.screen == .configuration && !flow.failure.isEmpty {
        HStack {
          Text(flow.failure).foregroundStyle(.orange)
          Spacer()
          if !flow.ready { Button("重新加载") { flow.retry += 1 } }
        }
      }
      HStack(spacing: 12) {
        if flow.screen == .configuration {
          if flow.original != nil {
            Button("解除绑定", role: .destructive) { flow.decision = .remove }.buttonStyle(.plain)
              .foregroundStyle(.red)
          }
          Spacer()
          if let missing = flow.missing { Text(missing).font(.callout).foregroundStyle(.secondary) }
          if flow.busy { ProgressView().controlSize(.small) }
          Button("取消") { flow.back() }.keyboardShortcut(.cancelAction).controlSize(.large)
          Button(flow.busy ? "提交中…" : "保存配置") { flow.decision = .save }.primaryAction().disabled(
            flow.missing != nil)
        } else {
          if flow.screen == .readers {
            Text("已选 \(flow.draft.readers.count) 人").foregroundStyle(.secondary)
          }
          Spacer()
          if flow.screen == .readers {
            Button("完成选择") { flow.back() }.primaryAction().keyboardShortcut(.cancelAction)
          } else {
            Button(flow.chat == nil ? "取消" : "返回配置") { flow.back() }.controlSize(.large)
              .keyboardShortcut(.cancelAction)
          }
        }
      }
    }.padding(.horizontal, 21).padding(.vertical, 11)
  }
  var configuration: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 8) {
        if let chat = flow.chat {
          VStack(spacing: 8) {
            Button {
              flow.screen = .groups
            } label: {
              HStack(spacing: 10) {
                GroupBadge(chat: chat, size: 40)
                VStack(alignment: .leading, spacing: 3) {
                  Text("飞书群").font(.caption).foregroundStyle(.secondary)
                  Text(chat.name).font(.headline).lineLimit(2)
                }
                Spacer()
                change
              }.contentShape(Rectangle())
            }.buttonStyle(.plain)
            Divider()
            Button {
              flow.screen = .sessions
            } label: {
              HStack(spacing: 10) {
                Tile(symbol: "bubble.left.and.bubble.right", size: 40)
                VStack(alignment: .leading, spacing: 3) {
                  Text("默认会话").font(.caption).foregroundStyle(.secondary)
                  if let t = flow.thread {
                    Text(t.name).font(.headline).lineLimit(2)
                    Text(projectName(t)).font(.caption).foregroundStyle(.secondary)
                  } else {
                    Text("选择项目和会话").foregroundStyle(Palette.blue)
                  }
                }
                Spacer()
                if flow.thread != nil { change } else { Image(systemName: "chevron.right") }
              }.contentShape(Rectangle())
            }.buttonStyle(.plain)
            Divider()
            Text("原会话直连 · 继承桌面会话工具及权限")
              .font(.caption).foregroundStyle(.secondary)
            Text("获准提问的成员可查询日志、查看代码并直接要求新增或修改测试库联调数据。请使用专用会话。")
              .font(.caption).foregroundStyle(.secondary)
            HStack {
              Text("启用此绑定")
              Spacer()
              Toggle("启用此绑定", isOn: $flow.draft.active).labelsHidden().toggleStyle(.switch)
                .controlSize(.small)
            }
            if let original = flow.original,
              original.thread != flow.draft.thread && !flow.draft.active
            {
              Text("已切换会话，请核对权限后手动启用。").foregroundStyle(.orange)
            }
            if flow.model?.state?.settings.groups != true {
              Text("群聊总开关已关闭，保存后仍不会自动回复。").foregroundStyle(.orange)
            }
          }.card(12)
        }
        VStack(alignment: .leading, spacing: 8) {
          HStack {
            Label("提问权限", systemImage: "person.2").font(.headline)
            Spacer()
            Picker("提问权限", selection: $flow.draft.everyone) {
              Text("指定成员").tag(false)
              Text("全群成员").tag(true)
            }.labelsHidden().pickerStyle(.segmented).frame(width: 190)
          }
          if flow.draft.everyone {
            Text("所有群成员都可以 @ 机器人提问。").font(.callout).foregroundStyle(.secondary)
          } else if flow.ready {
            HStack {
              Button {
                flow.screen = .readers
              } label: {
                Label("选择成员", systemImage: "plus")
              }.buttonStyle(.link)
              Spacer()
              Text("已选 \(flow.draft.readers.count) 人").foregroundStyle(.secondary)
            }
            Text(flow.draft.readers.isEmpty ? "未选其他成员，仅配对本人可提问。" : "配对本人可直接提问，无需加入名单。")
              .font(.callout).foregroundStyle(.secondary)
            if !flow.draft.readers.isEmpty { chips }
          } else if flow.failure.isEmpty {
            ProgressView("正在加载成员…").controlSize(.small)
          }
          if !flow.warning.isEmpty { Text(flow.warning).foregroundStyle(.orange) }
        }.card(12)
        VStack(alignment: .leading, spacing: 7) {
          Label("主动联系负责人", systemImage: "at").font(.headline)
          Text("仅授权以下角色接收机器人主动发起的确认请求。").font(.callout).foregroundStyle(.secondary)
          LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 8) {
            ForEach(BindingOptions.roles, id: \.self) { role in
              let id = flow.draft.owners[role]
              Button {
                flow.screen = .owner(role)
              } label: {
                HStack {
                  Tile(symbol: id == nil ? "person.badge.plus" : "person.fill", size: 30)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(role).font(.caption).foregroundStyle(.secondary)
                    Text(id.flatMap { flow.names[$0] } ?? "未授权").lineLimit(1)
                  }
                  Spacer()
                  Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                }.padding(7).background(
                  .secondary.opacity(0.06), in: RoundedRectangle(cornerRadius: 10))
              }.buttonStyle(.plain).liftOnHover().disabled(!flow.ready)
            }
          }
        }.card(12)
      }.padding(14)
    }
  }
  var change: some View {
    HStack(spacing: 4) {
      Text("更换")
      Image(systemName: "chevron.right").font(.caption)
    }.foregroundStyle(Palette.blue)
  }
  func toggle(_ values: inout Set<String>, _ id: String) {
    if !values.insert(id).inserted { values.remove(id) }
  }
  var chips: some View {
    ScrollView(.horizontal, showsIndicators: true) {
      LazyHStack(spacing: 6) {
        ForEach(flow.draft.readers.sorted(), id: \.self) { id in
          Button {
            flow.draft.readers.remove(id)
          } label: {
            HStack(spacing: 6) {
              Text(flow.names[id] ?? "成员").lineLimit(1)
              Image(systemName: "xmark").font(.caption2.bold())
            }
            .foregroundStyle(Palette.blue).padding(.horizontal, 10).padding(.vertical, 6)
            .background(Palette.blue.opacity(0.10), in: Capsule())
          }.buttonStyle(.plain).help("移除 " + (flow.names[id] ?? "成员"))
        }
      }
    }.frame(height: 35)
  }
  func matches(_ name: String) -> Bool {
    query.isEmpty || name.localizedCaseInsensitiveContains(query)
  }
  var groups: some View {
    let rows = flow.chats.filter { matches($0.name) }
    return VStack(spacing: 12) {
      Search(hint: "搜索飞书群", text: $query)
      ScrollView {
        LazyVStack(spacing: 5) {
          ForEach(rows) { chat in
            let old = flow.primary(chat.id)
            Button {
              flow.choose(chat)
            } label: {
              HStack(spacing: 10) {
                GroupBadge(chat: chat, size: 38)
                VStack(alignment: .leading, spacing: 5) {
                  Text(chat.name).font(.headline).lineLimit(2)
                  Text(
                    (old.map { flow.model?.title($0.thread) ?? "已绑定" } ?? "未绑定") + " · "
                      + String(chat.id.suffix(6))
                  ).font(.callout).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer()
                Image(
                  systemName: chat.id == flow.chat?.id ? "checkmark.circle.fill" : "chevron.right"
                ).foregroundStyle(Palette.blue)
              }.padding(11).contentShape(Rectangle())
            }.buttonStyle(.plain).liftOnHover()
          }
        }
      }.overlay { if rows.isEmpty { Text("没有匹配的群聊").foregroundStyle(.secondary) } }
    }.padding(18)
  }
  func projectName(_ thread: Conversation) -> String {
    flow.index.projects.first { $0.id == thread.project }?.name ?? "未归类"
  }
  var sessions: some View {
    let rows = flow.index.threads.filter {
      (project.isEmpty || project == $0.project) && matches(flow.index.title($0))
    }
    return VStack(spacing: 12) {
      HStack {
        Search(hint: "搜索项目或会话", text: $query)
        Picker("项目", selection: $project) {
          Text("全部项目").tag("")
          ForEach(flow.index.projects) { item in Text(item.name).tag(item.id) }
        }.labelsHidden().frame(width: 155)
      }
      ScrollView {
        LazyVStack(spacing: 6) {
          ForEach(rows) { t in
            let chosen = flow.draft.thread == t.id
            VStack(spacing: 0) {
              HStack {
                Button {
                  flow.draft.select(t.id)
                  flow.back()
                } label: {
                  HStack(spacing: 10) {
                    Image(systemName: chosen ? "checkmark.circle.fill" : "circle").foregroundStyle(
                      Palette.blue)
                    VStack(alignment: .leading, spacing: 4) {
                      Text(t.name).font(.headline).lineLimit(2)
                      Text(
                        projectName(t) + " · " + Date(timeIntervalSince1970: t.updated).formatted()
                          + " · " + String(t.id.suffix(6))
                      ).font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                  }.contentShape(Rectangle())
                }.buttonStyle(.plain)
                Button(preview == t.id ? "收起" : "预览") {
                  withAnimation(motion) { preview = preview == t.id ? "" : t.id }
                }.buttonStyle(.link)
              }.padding(12)
              if preview == t.id, let service = flow.model?.controller {
                Transcript(controller: service, id: t.id).id(t.id)
              }
            }.background(
              (chosen ? Palette.blue.opacity(0.09) : Palette.paper),
              in: RoundedRectangle(cornerRadius: 10)
            ).liftOnHover()
          }
        }
      }.overlay { if rows.isEmpty { Text("没有匹配的会话").foregroundStyle(.secondary) } }
    }.padding(18)
  }
  func members(_ role: String?) -> some View {
    let rows = flow.people.filter {
      (matches($0.name) || matches(String($0.id.suffix(6))))
        && (!selectedOnly || flow.draft.readers.contains($0.id))
    }
    return VStack(alignment: .leading, spacing: 10) {
      HStack {
        Search(hint: "搜索成员姓名或编号后缀", text: $query)
        if role == nil { Toggle("只看已选", isOn: $selectedOnly).toggleStyle(.checkbox) }
      }
      if let role {
        Button("取消该角色的授权") {
          flow.draft.owners[role] = nil
          flow.back()
        }.buttonStyle(.link).disabled(flow.draft.owners[role] == nil)
      } else if !flow.draft.readers.isEmpty {
        chips
      }
      ScrollView {
        LazyVStack(spacing: 3) {
          ForEach(rows) { p in
            let selected =
              role.map { flow.draft.owners[$0] == p.id } ?? flow.draft.readers.contains(p.id)
            Button {
              if let role {
                flow.draft.owners[role] = p.id
                flow.back()
              } else {
                toggle(&flow.draft.readers, p.id)
              }
            } label: {
              HStack(spacing: 10) {
                Text(String(p.name.prefix(1))).font(.headline).foregroundStyle(Palette.blue).frame(
                  width: 32, height: 32
                ).background(Palette.blue.opacity(0.1), in: Circle())
                Text(flow.names[p.id] ?? p.name).lineLimit(1)
                Spacer()
                Image(systemName: selected ? "checkmark.circle.fill" : "circle").font(.title3)
                  .foregroundStyle(selected ? Palette.blue : Color.secondary)
              }.padding(8).background(
                selected ? Palette.blue.opacity(0.06) : .clear,
                in: RoundedRectangle(cornerRadius: 10)
              ).contentShape(Rectangle())
            }.buttonStyle(.plain).liftOnHover()
          }
        }
      }.overlay { if rows.isEmpty { Text("没有匹配的成员").foregroundStyle(.secondary) } }
    }.padding(18)
  }
}
