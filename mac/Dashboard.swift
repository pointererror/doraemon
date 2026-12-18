import AppKit
import Charts
import SwiftUI

enum Palette {
  static let blue = Color(red: 0, green: 0.49, blue: 0.81)
  static let green = Color(red: 0.03, green: 0.64, blue: 0.43)
  static let paper = Color(nsColor: .controlBackgroundColor)
  static let line = Color.secondary.opacity(0.17)
}
extension View {
  func card(_ inset: CGFloat = 15) -> some View {
    padding(inset).background(Palette.paper, in: RoundedRectangle(cornerRadius: 14))
      .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(Palette.line))
      .shadow(color: .black.opacity(0.025), radius: 4, y: 2)
  }
  func primaryAction() -> some View {
    buttonStyle(.borderedProminent).controlSize(.large).tint(Palette.blue)
  }
}
struct Tile: View {
  let symbol: String
  var color: Color = Palette.blue
  var size: CGFloat = 34
  var body: some View {
    Image(systemName: symbol).font(.system(size: size * 0.48, weight: .medium)).foregroundStyle(
      color
    )
    .frame(width: size, height: size).background(
      color.opacity(0.12), in: RoundedRectangle(cornerRadius: size * 0.28))
  }
}
private struct Indicator: View {
  let title: String
  let on: Bool
  var body: some View {
    HStack(spacing: 6) {
      Circle().fill(on ? Palette.green : Color.secondary).frame(width: 7, height: 7)
      Text(title).font(.callout.weight(.medium))
    }
  }
}
struct Search: View {
  let hint: String
  @Binding var text: String
  var body: some View {
    HStack {
      Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
      TextField(hint, text: $text).textFieldStyle(.plain)
      if !text.isEmpty {
        Button {
          text = ""
        } label: {
          Image(systemName: "xmark.circle.fill")
        }.buttonStyle(.plain)
      }
    }.padding(10).background(.secondary.opacity(0.09), in: RoundedRectangle(cornerRadius: 9))
  }
}
struct Dashboard: View {
  @ObservedObject var model: Workspace
  @ObservedObject var service: Controller
  @ViewState private var search = ""
  @ViewState private var chatID = ""
  @ViewState private var project = ""
  @ViewState private var expanded = ""
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Namespace private var navigation
  var motion: Animation? { reduceMotion ? nil : .easeInOut(duration: 0.22) }
  @ViewState private var detail: Job?
  @ViewState private var channel = ""
  @ViewState private var days = 7
  init(model: Workspace) {
    self.model = model
    service = model.controller
  }
  var page: Page { model.page ?? .home }
  var body: some View {
    GeometryReader { geo in
      HStack(spacing: 0) {
        sidebar.frame(width: geo.size.width < 940 ? 164 : 198)
        Divider()
        VStack(alignment: .leading, spacing: 14) {
          header
          if let issue = model.problem {
            Label(issue, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
          }
          if let state = model.state {
            content(state).id(page).transition(.opacity).frame(
              maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
          } else {
            ProgressView("正在读取本机状态…").frame(maxWidth: .infinity, maxHeight: .infinity)
          }
        }.padding(geo.size.width < 940 ? 14 : 21)
      }
    }.animation(motion, value: page).disabled(model.drawer != nil)
      .accessibilityHidden(model.drawer != nil)
      .background(Color(nsColor: .windowBackgroundColor)).frame(minWidth: 760, minHeight: 490)
      .tint(Palette.blue)
      .onChange(of: page) {
        search = ""
        expanded = service.test && page == .sessions ? "sample" : ""
      }
      .task {
        await model.refresh()
        while !Task.isCancelled {
          do { try await Task.sleep(for: .seconds(4)) } catch { return }
          await model.refreshState()
        }
      }
      .overlay {
        ZStack(alignment: .trailing) {
          if let flow = model.drawer {
            Color.black.opacity(0.24).onTapGesture { flow.close() }.transition(.opacity)
            BindingDrawer(flow: flow).frame(width: 536)
              .background(Palette.paper.shadow(color: .black.opacity(0.14), radius: 16, x: -5))
              .tint(Palette.blue)
              .transition(reduceMotion ? .opacity : .move(edge: .trailing))
          }
        }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .trailing).clipped()
      }
      .animation(motion, value: model.drawer != nil)
      .overlay(alignment: .bottom) {
        if let text = model.toast {
          Label(text, systemImage: "checkmark.circle.fill").padding(.horizontal, 18).padding(
            .vertical, 12
          )
          .background(.regularMaterial, in: Capsule()).shadow(
            color: .black.opacity(0.10), radius: 10
          )
          .padding(.bottom, 20).transition(.opacity)
          .task(id: text) {
            do {
              try await Task.sleep(for: .seconds(3))
              model.toast = nil
            } catch {}
          }
        }
      }.animation(motion, value: model.toast)
      .sheet(item: $detail) { job in Detail(model: model, title: model.name(job), job: job) }
  }
  var sidebar: some View {
    VStack(alignment: .leading, spacing: 5) {
      HStack(spacing: 7) {
        Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 41, height: 41)
        VStack(alignment: .leading, spacing: 3) {
          Text("Doraemon").font(.system(size: 18, weight: .bold))
          Text("智能问答助手").font(.caption).foregroundStyle(.secondary)
        }
      }.padding(.top, 14).padding(.leading, 3)
      ZStack {
        Path { path in
          path.move(to: CGPoint(x: 0, y: 0))
          path.addQuadCurve(to: CGPoint(x: 124, y: 0), control: CGPoint(x: 62, y: 17))
          path.addQuadCurve(to: CGPoint(x: 0, y: 0), control: CGPoint(x: 62, y: 11))
        }.fill(Color.red)
        Image(systemName: "bell.fill").font(.system(size: 13, weight: .bold)).foregroundStyle(
          .orange)
      }.frame(width: 124, height: 18).frame(maxWidth: .infinity).padding(.bottom, 7)
        .accessibilityHidden(true)
      ForEach(Page.allCases) { tab in
        Button {
          model.page = tab
        } label: {
          HStack(spacing: 12) {
            Image(systemName: tab.icon).frame(width: 19)
            Text(tab.rawValue).font(.system(size: 14, weight: .medium))
            Spacer()
          }.padding(.horizontal, 13).frame(height: 39)
            .foregroundStyle(page == tab ? Color.white : Color.primary)
            .background {
              if page == tab {
                RoundedRectangle(cornerRadius: 9).fill(Palette.blue).matchedGeometryEffect(
                  id: "selection", in: navigation)
              }
            }
            .contentShape(Rectangle())
        }.buttonStyle(.plain)
      }
      if page == .sessions {
        Divider().padding(.vertical, 9)
        Text("我的项目").font(.caption.bold()).foregroundStyle(.secondary).padding(.leading, 12)
        ScrollView {
          VStack(spacing: 3) {
            projectButton("全部项目", "")
            ForEach(model.index.projects) { p in projectButton(p.name, p.id) }
          }
        }
      }
      Spacer()
      Indicator(title: online ? "飞书在线" : "飞书重连中", on: online).padding(12)
    }.padding(.horizontal, 11).padding(.vertical, 8)
      .background(
        LinearGradient(
          colors: [
            Palette.blue.opacity(0.11), Palette.blue.opacity(0.055), Palette.blue.opacity(0.14),
          ], startPoint: .topLeading, endPoint: .bottomTrailing))
  }
  var online: Bool { service.health?.online == true }
  func projectButton(_ name: String, _ id: String) -> some View {
    Button {
      project = id
      expanded = ""
    } label: {
      HStack {
        Image(systemName: "folder")
        Text(name).lineLimit(1)
        Spacer()
      }.padding(9)
        .background(
          project == id ? Palette.blue.opacity(0.14) : .clear, in: RoundedRectangle(cornerRadius: 8)
        )
        .contentShape(Rectangle())
    }.buttonStyle(.plain).help(name)
  }
  var header: some View {
    HStack {
      Text(page.rawValue).font(.system(size: 25, weight: .bold))
      Spacer()
      if model.loading { ProgressView().controlSize(.small) }
      Button {
        Task { await model.refresh() }
      } label: {
        Label("刷新", systemImage: "arrow.clockwise")
      }
      .controlSize(.large).keyboardShortcut("r").disabled(model.loading)
      if page == .home || page == .sessions || page == .groups {
        Button {
          model.toast = nil
          model.drawer = BindingFlow(
            model: model, proposed: page == .sessions && !expanded.isEmpty ? expanded : nil)
        } label: {
          Label("绑定群聊", systemImage: "plus")
        }.primaryAction().disabled(!model.hasGroups || !model.hasIndex)
      }
    }
  }
  func primary(_ id: String) -> LinkInfo? {
    model.state?.bindings.first { $0.primary == true && $0.chat == id }
  }
  @ViewBuilder func content(_ s: Snapshot) -> some View {
    switch page {
    case .home: overview(s)
    case .groups: groups(s)
    case .sessions: sessions
    case .jobs: jobs(s.tasks)
    case .settings: SettingsPane(model: model, initial: s.settings)
    }
  }
  func overview(_ state: Snapshot) -> some View {
    let counts = DailyCounts.series(state.tasks, days: days)
    return GeometryReader { bounds in
      let wide = bounds.size.width >= 730
      ScrollView {
        VStack(spacing: 14) {
          LazyVGrid(
            columns: Array(repeating: GridItem(.flexible(), spacing: 12), count: wide ? 4 : 2),
            spacing: 12
          ) {
            metric(
              .groups, "飞书群聊", model.hasGroups ? model.chats.count : nil,
              "已绑定 \(state.bindings.filter{$0.primary==true}.count) 个群",
              "bubble.left.and.bubble.right", Palette.blue)
            metric(
              .sessions, "Codex 会话", model.hasIndex ? model.index.threads.count : nil,
              "\(model.index.projects.count) 个本地项目", "chevron.left.forwardslash.chevron.right",
              .teal)
            metric(.jobs, "今日任务", counts.last?.all, "私聊与群聊", "checklist", .orange)
            metric(.jobs, "今日完成", counts.last?.done, "已成功处理", "checkmark.circle", Palette.green)
          }
          let layout =
            wide ? AnyLayout(HStackLayout(spacing: 14)) : AnyLayout(VStackLayout(spacing: 14))
          layout {
            Trend(points: counts, days: $days).frame(height: 191).card()
            serviceState(state.settings).frame(
              width: wide ? max(215, bounds.size.width * 0.31 - 30) : nil, height: 191
            ).card()
          }
          VStack(spacing: 9) {
            HStack {
              Text("最近任务").font(.title3.bold())
              Spacer()
              Button("查看全部 →") {
                channel = ""
                model.page = .jobs
              }.buttonStyle(.link)
            }
            tableHeader
            if state.tasks.isEmpty { emptyTasks.frame(height: 100) }
            ForEach(state.tasks.prefix(5)) { job in jobRow(job) }
          }.card()
        }.padding(1)
      }
    }
  }
  func metric(
    _ page: Page, _ label: String, _ value: Int?, _ hint: String, _ symbol: String, _ color: Color
  ) -> some View {
    Button {
      model.page = page
    } label: {
      VStack(alignment: .leading, spacing: 5) {
        HStack {
          Tile(symbol: symbol, color: color, size: 27)
          Text(label).font(.headline)
          Spacer()
          Image(systemName: "arrow.up.right").foregroundStyle(.secondary)
        }
        Text(value.map { String($0) } ?? "—").font(
          .system(size: 27, weight: .bold, design: .rounded))
        Text(value == nil ? "暂不可用" : hint).font(.caption).foregroundStyle(.secondary)
      }.lineLimit(1).card(13).contentShape(Rectangle())
    }.buttonStyle(.plain).liftOnHover()
  }
  func serviceState(_ s: Preferences) -> some View {
    VStack(spacing: 0) {
      HStack {
        Text("服务状态").font(.title3.bold())
        Spacer()
        Button("管理设置 →") { model.page = .settings }.buttonStyle(.link)
      }
      Spacer()
      status("link", "飞书长连接", online, true)
      Divider()
      status("square.3.layers.3d", "Codex 索引", model.hasIndex, true)
      Divider()
      status("bubble.left", "本人私聊", s.direct, false)
      Divider()
      status("person.2", "群聊问答", s.groups, false)
    }
  }
  func status(_ icon: String, _ name: String, _ on: Bool, _ connection: Bool) -> some View {
    HStack {
      Image(systemName: icon).frame(width: 18)
      Text(name)
      Spacer()
      Indicator(title: connection ? (on ? "已连接" : "未连接") : (on ? "已开启" : "已关闭"), on: on)
    }.frame(height: 39)
  }
  var tableHeader: some View {
    HStack {
      Text("来源").frame(width: 80, alignment: .leading)
      Text("会话 / 群聊")
      Spacer()
      Text("时间").frame(width: 104)
      Text("状态").frame(width: 95)
      Text("操作").frame(width: 52)
    }
    .font(.callout.weight(.medium)).foregroundStyle(.secondary).padding(.horizontal, 10).frame(
      height: 29
    ).background(Palette.blue.opacity(0.065), in: RoundedRectangle(cornerRadius: 6))
  }
  var emptyTasks: some View {
    Label("暂无任务", systemImage: "tray").foregroundStyle(.secondary).frame(maxWidth: .infinity)
  }
  func jobs(_ tasks: [Job]) -> some View {
    let rows = tasks.filter {
      (channel.isEmpty || $0.channel == channel) && match(model.name($0) + " " + $0.status)
    }
    return VStack(spacing: 12) {
      HStack {
        Search(hint: "搜索任务名称或状态", text: $search)
        Picker("通道", selection: $channel) {
          Text("全部").tag("")
          Text("私聊").tag("私聊")
          Text("群聊").tag("群聊")
        }.labelsHidden().pickerStyle(.segmented).frame(width: 185)
      }
      tableHeader
      ScrollView {
        LazyVStack(spacing: 10) {
          ForEach(rows) { job in
            jobRow(job)
            Divider()
          }
        }
      }.overlay { if rows.isEmpty { emptyTasks } }
      Text("每个通道最多显示最近 500 条记录").font(.caption).foregroundStyle(.secondary)
    }.card()
  }
  func jobRow(_ j: Job) -> some View {
    let date = Date(timeIntervalSince1970: j.created / 1000)
    let tint: Color = j.complete ? Palette.green : (j.state == "failed" ? .red : .orange)
    return Button {
      detail = j
    } label: {
      HStack {
        Label(j.channel, systemImage: j.channel == "私聊" ? "bubble.left" : "person.2")
          .foregroundStyle(Palette.blue).frame(width: 80, alignment: .leading)
        Text(model.name(j)).lineLimit(1)
        Spacer()
        Text(
          date.formatted(
            date: Calendar.current.isDateInToday(date) ? .omitted : .numeric, time: .shortened)
        ).font(.caption).frame(width: 104)
        Text(j.status).font(.callout.weight(.medium)).padding(.horizontal, 9).padding(.vertical, 4)
          .background(tint.opacity(0.13), in: Capsule()).frame(width: 95)
        Text("详情 ›").foregroundStyle(Palette.blue).frame(width: 52)
      }.padding(.horizontal, 10).frame(minHeight: 27).contentShape(Rectangle())
    }.buttonStyle(.plain).liftOnHover()
  }
  func match(_ value: String) -> Bool {
    search.isEmpty || value.localizedCaseInsensitiveContains(search)
  }
  func groups(_ s: Snapshot) -> some View {
    let missing = Set(s.bindings.map(\.chat)).subtracting(model.chats.map(\.id)).sorted().map {
      Entry(id: $0, name: "不可用群聊 · " + String($0.suffix(6)))
    }
    let rows = (model.chats + missing).filter { match($0.name) }
    let chosen = rows.first { $0.id == chatID } ?? rows.first
    return GeometryReader { geo in
      HStack(spacing: 12) {
        VStack(spacing: 8) {
          Search(hint: "搜索群聊名称", text: $search)
          ScrollView {
            LazyVStack(spacing: 4) {
              ForEach(rows) { chat in
                let link = primary(chat.id)
                Button {
                  withAnimation(motion) { chatID = chat.id }
                } label: {
                  HStack(spacing: 9) {
                    GroupBadge(chat: chat, size: 34)
                    VStack(alignment: .leading, spacing: 5) {
                      Text(chat.name).font(.headline).lineLimit(1)
                      Text(
                        (link.map { $0.state == "active" ? "已启用" : "已暂停" } ?? "未绑定") + " · "
                          + String(chat.id.suffix(6))
                      ).font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right").font(.caption2).foregroundStyle(.secondary)
                  }.padding(10).frame(height: 65).background(
                    chosen?.id == chat.id ? Palette.blue.opacity(0.13) : .clear,
                    in: RoundedRectangle(cornerRadius: 10)
                  ).contentShape(Rectangle())
                }.buttonStyle(.plain).liftOnHover()
              }
            }
          }
        }.frame(width: min(258, geo.size.width * 0.34)).card(10)
        if let chat = chosen {
          GroupInspector(model: model, chat: chat, link: primary(chat.id), state: s) {
            model.toast = nil
            model.drawer = BindingFlow(model: model, chat: chat)
          }.id(chat.id).transition(.opacity).card(18)
        } else {
          ContentUnavailableView("没有匹配的群聊", systemImage: "person.2")
        }
      }
    }
  }
  var sessions: some View {
    let rows = model.index.threads.filter {
      (project.isEmpty || $0.project == project) && match(model.index.title($0))
    }
    let grouped = Dictionary(grouping: rows) {
      Calendar.current.startOfDay(for: Date(timeIntervalSince1970: $0.updated))
    }
    return VStack(spacing: 14) {
      Search(hint: "搜索项目或会话名称", text: $search)
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 5) {
          ForEach(grouped.keys.sorted(by: >), id: \.self) { day in
            Text(dayTitle(day)).font(.title3.bold()).padding(.vertical, 7)
            ForEach(grouped[day] ?? []) { t in
              sessionRow(t)
            }
          }
        }
      }.overlay {
        if rows.isEmpty && !model.loading {
          ContentUnavailableView("没有匹配的会话", systemImage: "bubble.left")
        }
      }
    }.card()
      .onChange(of: search) { expanded = "" }
  }
  func dayTitle(_ date: Date) -> String {
    if Calendar.current.isDateInToday(date) { return "今天" }
    if Calendar.current.isDateInYesterday(date) { return "昨天" }
    return date.formatted(date: .abbreviated, time: .omitted)
  }
  func sessionRow(_ t: Conversation) -> some View {
    let open = expanded == t.id
    let links = model.state?.bindings.filter { $0.thread == t.id } ?? []
    return VStack(spacing: 0) {
      Button {
        withAnimation(motion) { expanded = open ? "" : t.id }
      } label: {
        HStack(spacing: 12) {
          Image(systemName: "bubble.left").font(.title3).foregroundStyle(Palette.blue)
          VStack(alignment: .leading, spacing: 4) {
            Text(t.name).font(.headline)
            let projectName = model.index.projects.first { $0.id == t.project }?.name ?? "未归类"
            Text(([projectName] + links.map { model.group($0.chat) }).joined(separator: " · "))
              .font(.callout).foregroundStyle(.secondary)
          }.lineLimit(1)
          Spacer()
          Text(Date(timeIntervalSince1970: t.updated), style: .time).foregroundStyle(.secondary)
          Image(systemName: open ? "chevron.up" : "chevron.down").font(.caption)
        }.padding(13).background(open ? Palette.blue.opacity(0.12) : .clear).contentShape(
          Rectangle())
      }.buttonStyle(.plain)
      if open {
        Transcript(controller: service, id: t.id).id(t.id).transition(.opacity)
      }
    }.clipShape(RoundedRectangle(cornerRadius: 10)).overlay(
      RoundedRectangle(cornerRadius: 10).strokeBorder(
        open ? Palette.blue.opacity(0.4) : Color.clear))
  }
}

struct Transcript: View {
  let controller: Controller
  let id: String
  @ViewState private var preview: Preview?
  @ViewState private var error = ""
  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if let preview {
        if let dialogue = preview.dialogue {
          line("你", dialogue.question)
          line("Codex", dialogue.answer)
        } else {
          Text("暂无对话")
        }
        Text(preview.loaded ? "桌面已加载" : "未确认桌面加载").font(.caption).foregroundStyle(.secondary)
      } else if !error.isEmpty {
        Text(error).foregroundStyle(.orange)
      } else {
        ProgressView().controlSize(.small)
      }
    }.padding(16).frame(maxWidth: .infinity, alignment: .leading).background(
      Palette.blue.opacity(0.025)
    )
    .task {
      do { preview = try await controller.request("preview", ["id": id]) } catch {
        self.error = error.localizedDescription
      }
    }
  }
  func line(_ name: String, _ value: String) -> some View {
    HStack(alignment: .top, spacing: 10) {
      if name == "你" {
        Tile(symbol: "person", size: 30)
      } else {
        Image(nsImage: NSApp.applicationIconImage).resizable().frame(width: 30, height: 30)
      }
      VStack(alignment: .leading, spacing: 4) {
        Text(name).bold()
        Text(verbatim: value).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
      }
    }
  }
}
struct GroupBadge: View {
  let chat: Entry
  let size: CGFloat
  var body: some View {
    let kinds: [(String, String, Color)] = [
      ("学习|学生|教育|课程", "graduationcap.fill", Palette.blue), ("研发|技术|开发", "terminal.fill", .teal),
      ("产品|项目", "shippingbox.fill", .orange), ("活动|运营", "megaphone.fill", .pink),
      ("文档|知识", "book.fill", Palette.green),
    ]
    if let kind = kinds.first(where: {
      chat.name.range(of: $0.0, options: .regularExpression) != nil
    }) {
      return AnyView(Tile(symbol: kind.1, color: kind.2, size: size))
    }
    let colors: [Color] = [Palette.blue, .orange, .teal, .pink, .cyan, Palette.green]
    let color = colors[chat.id.utf8.reduce(0) { $0 + Int($1) } % colors.count]
    return AnyView(
      Text(String(chat.name.prefix(1))).font(.system(size: size * 0.48, weight: .semibold))
        .foregroundStyle(color).frame(width: size, height: size)
        .background(color.opacity(0.13), in: RoundedRectangle(cornerRadius: size * 0.27)))
  }
}
private struct GroupInspector: View {
  let model: Workspace
  let chat: Entry
  let link: LinkInfo?
  let state: Snapshot
  let edit: () -> Void
  @ViewState private var people: [Entry] = []
  @ViewState private var error = ""
  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 16) {
        HStack {
          GroupBadge(chat: chat, size: 46)
          VStack(alignment: .leading, spacing: 5) {
            Text(chat.name).font(.title3.bold()).lineLimit(2)
            let enabled = state.settings.groups && link?.state == "active"
            Indicator(
              title: !state.settings.groups
                ? "群聊总开关已关闭" : (link == nil ? "未绑定默认会话" : enabled ? "已启用" : "已暂停"), on: enabled)
          }
          Spacer()
          Button(link == nil ? "绑定会话" : "编辑授权", action: edit).buttonStyle(.borderedProminent)
        }
        Divider()
        if let link {
          section("folder", "绑定会话 · 原会话直连")
          Button(action: edit) {
            HStack {
              Image(systemName: "folder").foregroundStyle(Palette.blue)
              Text(model.title(link.thread)).lineLimit(2)
              Spacer()
              Image(systemName: "chevron.right")
            }.padding(12).background(
              Palette.blue.opacity(0.08), in: RoundedRectangle(cornerRadius: 9))
          }.buttonStyle(.plain)
          Divider()
          section("person.2", "提问权限")
          if link.all == true {
            Text("全群成员")
          } else if link.readers.isEmpty {
            Text("仅配对本人")
          } else {
            HStack(spacing: 7) {
              ForEach(Array(link.readers.prefix(4)), id: \.self) { id in
                avatar(id).help(name(id))
              }
              Text("指定成员 · \(link.readers.count) 人").foregroundStyle(.secondary)
            }
            Text(link.readers.map { name($0) }.joined(separator: "、")).textSelection(.enabled)
            Text("配对本人可直接提问，无需加入名单。").font(.callout).foregroundStyle(.secondary)
          }
          if !error.isEmpty { Text(error).foregroundStyle(.orange) }
          Divider()
          section("person.crop.circle", "负责人")
          if link.owners.isEmpty { Text("未授权主动联系").foregroundStyle(.secondary) }
          ForEach(link.owners.keys.sorted(), id: \.self) { role in
            HStack {
              avatar(link.owners[role] ?? "")
              Text(name(link.owners[role] ?? ""))
              Spacer()
              Text(role).foregroundStyle(Palette.blue).padding(.horizontal, 10).padding(
                .vertical, 4
              ).background(Palette.blue.opacity(0.10), in: Capsule())
            }
          }
        } else {
          Text("选择一个可在群内公开讨论的会话，指定可提问的成员。").foregroundStyle(.secondary)
        }
        let extras = state.bindings.filter { $0.chat == chat.id && $0.primary != true }
        if !extras.isEmpty {
          Divider()
          section("number", "单独绑定的需求")
          ForEach(extras) { item in
            Text(
              item.code + " · " + model.title(item.thread)
                + (item.state == "active" ? " · 已启用" : " · 已暂停"))
          }
        }
      }.frame(maxWidth: .infinity, alignment: .leading)
    }.task(id: [link?.revision, model.directoryRevision]) {
      people = []
      error = ""
      guard let link, !link.readers.isEmpty || !link.owners.isEmpty else { return }
      do { people = try await model.controller.request("members", ["chat": chat.id]) } catch {
        if !Task.isCancelled { self.error = "未能获取成员名称，请刷新重试。" }
      }
    }
  }
  func name(_ id: String) -> String {
    guard let person = people.first(where: { $0.id == id }) else {
      return "成员 · " + String(id.suffix(6))
    }
    return people.contains { $0.name == person.name && $0.id != id }
      ? person.name + " · " + id.suffix(6) : person.name
  }
  func avatar(_ id: String) -> some View {
    let colors: [Color] = [Palette.blue, .orange, .teal, .pink]
    let color = colors[id.utf8.reduce(0) { $0 + Int($1) } % colors.count]
    return Image(systemName: "person.fill").font(.system(size: 14)).foregroundStyle(color).frame(
      width: 29, height: 29
    ).background(color.opacity(0.12), in: Circle())
  }
  func section(_ icon: String, _ title: String) -> some View {
    Label(title, systemImage: icon).font(.headline)
  }
}

extension Job {
  var complete: Bool { state == "done" || state == "delivered" }
}
struct DailyCounts: Identifiable {
  let id: Date
  let all, done: Int
  static func series(_ tasks: [Job], days: Int, now: Date = Date()) -> [DailyCounts] {
    let calendar = Calendar.current
    let today = calendar.startOfDay(for: now)
    let grouped = Dictionary(grouping: tasks) {
      calendar.startOfDay(for: Date(timeIntervalSince1970: $0.created / 1000))
    }
    return (0..<days).reversed().compactMap { offset in
      guard let day = calendar.date(byAdding: .day, value: -offset, to: today) else { return nil }
      let items = grouped[day] ?? []
      return DailyCounts(id: day, all: items.count, done: items.filter(\.complete).count)
    }
  }
}
private struct Trend: View {
  let points: [DailyCounts]
  @Binding var days: Int
  var body: some View {
    VStack(alignment: .leading, spacing: 9) {
      HStack {
        Text("任务趋势").font(.title3.bold())
        Spacer()
        Picker("时间", selection: $days) {
          Text("近 7 天").tag(7)
          Text("近 14 天").tag(14)
        }.pickerStyle(.segmented).labelsHidden().frame(width: 155)
      }
      HStack(spacing: 18) {
        IndicatorKey(title: "全部任务", color: Palette.blue)
        IndicatorKey(title: "已完成", color: Palette.green)
      }
      Chart(points) { p in
        AreaMark(x: .value("日期", p.id), y: .value("全部任务", p.all))
          .foregroundStyle(
            LinearGradient(
              colors: [Palette.blue.opacity(0.17), Palette.blue.opacity(0.01)], startPoint: .top,
              endPoint: .bottom))
        LineMark(x: .value("日期", p.id), y: .value("任务数", p.all), series: .value("类型", "全部任务"))
          .foregroundStyle(Palette.blue).symbol(.circle).symbolSize(21)
        LineMark(x: .value("日期", p.id), y: .value("任务数", p.done), series: .value("类型", "已完成"))
          .foregroundStyle(Palette.green).symbol(.circle).symbolSize(18)
      }.chartYScale(domain: 0...max(4, (points.map(\.all).max() ?? 0) + 1))
        .chartYAxis {
          AxisMarks(position: .leading, values: .automatic(desiredCount: 5)) { v in
            AxisGridLine(stroke: StrokeStyle(dash: [3, 3]))
            AxisValueLabel()
          }
        }
        .chartXAxis {
          AxisMarks(
            values: points.enumerated().compactMap {
              days == 7 || $0.offset % 2 == 1 ? $0.element.id : nil
            }
          ) { v in
            AxisValueLabel(
              format: .dateTime.month(.defaultDigits).day(), centered: false, anchor: .top)
          }
        }.chartXScale(range: .plotDimension(startPadding: 20, endPadding: 20))
    }
  }
}
private struct IndicatorKey: View {
  let title: String
  let color: Color
  var body: some View {
    HStack(spacing: 5) {
      Circle().fill(color).frame(width: 8, height: 8)
      Text(title).font(.caption)
    }
  }
}
