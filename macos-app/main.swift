import Cocoa
import WebKit
import UserNotifications

final class AppController: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKScriptMessageHandler, UNUserNotificationCenterDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var statusItem: NSStatusItem!
    private var serverAddress: String = "http://127.0.0.1:3210"
    private var fallbackServicePath: String {
        ProcessInfo.processInfo.environment["CHATROOM_SERVICE_PATH"] ?? ""
    }
    private var forceTerminate = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMenus()
        setupStatusItem()
        setupWindow()
        setupNotifications()
        ensureServerAndLoad()
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showMainWindow()
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        return false
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if forceTerminate { return true }
        sender.orderOut(nil)
        return false
    }

    private func resolveNodePath() -> String? {
        var candidates: [String] = []
        if let custom = ProcessInfo.processInfo.environment["CHATROOM_NODE_PATH"], !custom.isEmpty {
            candidates.append(custom)
        }
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        candidates.append(contentsOf: [
            "/usr/local/bin/node",
            "/opt/homebrew/bin/node",
            "\(home)/.volta/bin/node",
            "\(home)/.local/bin/node",
            "/usr/bin/node"
        ])
        for path in candidates where FileManager.default.isExecutableFile(atPath: path) {
            return path
        }
        return nil
    }

    private func resolveServiceScript() -> String? {
        let bundleParent = Bundle.main.bundleURL.deletingLastPathComponent()
        let candidates = [
            bundleParent.appendingPathComponent("service.mjs").path,
            bundleParent.deletingLastPathComponent().appendingPathComponent("service.mjs").path,
            bundleParent.appendingPathComponent("工具/ai-chatroom/service.mjs").path,
            fallbackServicePath
        ]
        for path in candidates where !path.isEmpty && FileManager.default.fileExists(atPath: path) {
            return path
        }
        return nil
    }

    private func setupNotifications() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        showMainWindow()
        completionHandler()
    }

    private func setupStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = statusItem.button {
            if let img = NSImage(systemSymbolName: "bubble.left.and.bubble.right.fill", accessibilityDescription: "AI协作聊天室") {
                img.isTemplate = true
                button.image = img
                button.imagePosition = .imageLeading
            } else {
                button.title = "协作室"
            }
        }
        let menu = NSMenu()
        menu.addItem(withTitle: "打开聊天室主窗口", action: #selector(showMainWindow), keyEquivalent: "")
        menu.addItem(withTitle: "刷新聊天室页面", action: #selector(reloadPage), keyEquivalent: "")
        menu.addItem(withTitle: "在 Safari 中打开", action: #selector(openInSafari), keyEquivalent: "")
        menu.addItem(NSMenuItem.separator())
        menu.addItem(withTitle: "重启后台监听服务", action: #selector(restartBackendService), keyEquivalent: "")
        menu.addItem(NSMenuItem.separator())
        menu.addItem(withTitle: "仅退出窗口（保留后台监听）", action: #selector(quitWindowOnly), keyEquivalent: "")
        menu.addItem(withTitle: "完全退出（同时停止后台服务）", action: #selector(quitEverything), keyEquivalent: "")
        for item in menu.items { item.target = self }
        statusItem.menu = menu
    }

    private func setupMenus() {
        let mainMenu = NSMenu()

        // App Menu
        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu()
        appMenuItem.submenu = appMenu
        appMenu.addItem(withTitle: "显示主窗口", action: #selector(showMainWindow), keyEquivalent: "1")
        appMenu.addItem(withTitle: "在 Safari 中打开", action: #selector(openInSafari), keyEquivalent: "b")
        appMenu.addItem(withTitle: "重启后台服务", action: #selector(restartBackendService), keyEquivalent: "")
        appMenu.addItem(NSMenuItem.separator())
        appMenu.addItem(withTitle: "隐藏 AI协作室", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let quitClient = NSMenuItem(title: "退出窗口（保留后台监听）", action: #selector(quitWindowOnly), keyEquivalent: "q")
        quitClient.target = self
        appMenu.addItem(quitClient)
        let quitAll = NSMenuItem(title: "完全退出并停止后台服务", action: #selector(quitEverything), keyEquivalent: "q")
        quitAll.keyEquivalentModifierMask = [.command, .option]
        quitAll.target = self
        appMenu.addItem(quitAll)

        // Edit Menu (essential for Cmd+C / Cmd+V / Cmd+A inside WKWebView)
        let editMenuItem = NSMenuItem()
        mainMenu.addItem(editMenuItem)
        let editMenu = NSMenu(title: "编辑")
        editMenuItem.submenu = editMenu
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "复制", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")

        // View Menu
        let viewMenuItem = NSMenuItem()
        mainMenu.addItem(viewMenuItem)
        let viewMenu = NSMenu(title: "视图")
        viewMenuItem.submenu = viewMenu
        let reloadItem = NSMenuItem(title: "重新加载页面", action: #selector(reloadPage), keyEquivalent: "r")
        reloadItem.target = self
        viewMenu.addItem(reloadItem)
        let zoomIn = NSMenuItem(title: "放大", action: #selector(zoomInPage), keyEquivalent: "=")
        zoomIn.target = self
        viewMenu.addItem(zoomIn)
        let zoomOut = NSMenuItem(title: "缩小", action: #selector(zoomOutPage), keyEquivalent: "-")
        zoomOut.target = self
        viewMenu.addItem(zoomOut)
        let zoomReset = NSMenuItem(title: "实际大小", action: #selector(zoomResetPage), keyEquivalent: "0")
        zoomReset.target = self
        viewMenu.addItem(zoomReset)

        // Window Menu
        let winMenuItem = NSMenuItem()
        mainMenu.addItem(winMenuItem)
        let winMenu = NSMenu(title: "窗口")
        winMenuItem.submenu = winMenu
        winMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        winMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")

        NSApp.mainMenu = mainMenu
    }

    private func setupWindow() {
        let config = WKWebViewConfiguration()
        config.userContentController.add(self, name: "nativeApp")

        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.allowsBackForwardNavigationGestures = false

        let rect = NSRect(x: 0, y: 0, width: 1240, height: 800)
        window = NSWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        window.title = "AI 协作聊天室"
        window.minSize = NSSize(width: 820, height: 560)
        window.delegate = self
        window.contentView = webView
        window.center()
        window.setFrameAutosaveName("AICollabChatroomWindow")
        window.makeKeyAndOrderFront(nil)

        showStatusHTML(title: "正在连接本地 AI 协作聊天室…", detail: "正在检查并拉起本地服务与文件监听")
    }

    private func escapeHTML(_ text: String) -> String {
        text
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "'", with: "&#39;")
    }

    private func showStatusHTML(title: String, detail: String, showRetry: Bool = false) {
        let safeTitle = escapeHTML(title)
        let safeDetail = escapeHTML(detail)
        let btn = showRetry ? "<button onclick=\"window.webkit.messageHandlers.nativeApp.postMessage({type:'retry'})\" style='margin-top:16px;padding:8px 18px;border-radius:8px;border:1px solid #cbd5e1;background:#0f766e;color:#fff;font-size:14px;cursor:pointer;'>重新连接</button>" : ""
        let html = """
        <!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head>
        <body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;background:#f7f8fa;color:#1e293b;">
          <div style="text-align:center;max-width:460px;padding:32px;background:#fff;border-radius:16px;box-shadow:0 4px 20px rgba(0,0,0,0.05);">
            <h2 style="margin:0 0 10px;font-size:18px;">\(safeTitle)</h2>
            <p style="margin:0;font-size:13px;color:#64748b;line-height:1.6;word-break:break-all;">\(safeDetail)</p>
            \(btn)
          </div>
        </body></html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    private func runServiceCommand(_ action: String, extraArgs: [String] = [], completion: @escaping (Bool, String) -> Void) {
        DispatchQueue.global(qos: .userInitiated).async {
            guard let node = self.resolveNodePath() else {
                DispatchQueue.main.async {
                    completion(false, "未找到 Node.js（检查路径：/usr/local/bin/node、/opt/homebrew/bin/node）")
                }
                return
            }
            guard let script = self.resolveServiceScript() else {
                DispatchQueue.main.async {
                    completion(false, "未找到聊天室服务脚本 service.mjs，请确认 工具/ai-chatroom 目录存在。")
                }
                return
            }
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: node)
            proc.arguments = [script, action] + extraArgs
            var env = ProcessInfo.processInfo.environment
            env["PATH"] = "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin"
            proc.environment = env

            let pipe = Pipe()
            proc.standardOutput = pipe
            proc.standardError = pipe

            do {
                try proc.run()
                proc.waitUntilExit()
                let data = pipe.fileHandleForReading.readDataToEndOfFile()
                let out = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                DispatchQueue.main.async {
                    completion(proc.terminationStatus == 0, out)
                }
            } catch {
                DispatchQueue.main.async {
                    completion(false, error.localizedDescription)
                }
            }
        }
    }

    private func ensureServerAndLoad() {
        runServiceCommand("start", extraArgs: ["--no-browser"]) { [weak self] ok, output in
            guard let self = self else { return }
            if ok {
                if let range = output.range(of: #"http://127\.0\.0\.1:\d+"#, options: .regularExpression) {
                    self.serverAddress = String(output[range])
                }
                if let url = URL(string: self.serverAddress) {
                    self.webView.load(URLRequest(url: url))
                }
            } else {
                self.showStatusHTML(title: "本地聊天室服务启动失败", detail: output.isEmpty ? "请查看 ~/.ai-collab-chat/server.log" : output, showRetry: true)
            }
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let dict = message.body as? [String: Any], let type = dict["type"] as? String else { return }
        switch type {
        case "retry":
            showStatusHTML(title: "正在重新启动服务…", detail: "请稍候")
            ensureServerAndLoad()
        case "badge":
            let count = dict["count"] as? Int ?? 0
            let label = count > 0 ? (count > 99 ? "99+" : "\(count)") : nil
            NSApp.dockTile.badgeLabel = label
            if let btn = statusItem.button {
                btn.title = count > 0 ? " \(label!)" : ""
            }
        case "notify":
            guard !NSApp.isActive else { return }
            let title = dict["title"] as? String ?? "AI协作室新动态"
            let body = dict["body"] as? String ?? ""
            let content = UNMutableNotificationContent()
            content.title = title
            content.body = body
            content.sound = .default
            let req = UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil)
            UNUserNotificationCenter.current().add(req, withCompletionHandler: nil)
        default:
            break
        }
    }

    @objc private func showMainWindow() {
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func reloadPage() {
        if webView.url?.host == "127.0.0.1" {
            webView.reload()
        } else {
            ensureServerAndLoad()
        }
    }

    @objc private func openInSafari() {
        if let url = URL(string: serverAddress) {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func restartBackendService() {
        showMainWindow()
        showStatusHTML(title: "正在重启后台监听服务…", detail: "稍候将自动重新连接")
        runServiceCommand("stop") { [weak self] _, _ in
            self?.ensureServerAndLoad()
        }
    }

    @objc private func zoomInPage() {
        webView.pageZoom = min(2.0, webView.pageZoom + 0.1)
    }

    @objc private func zoomOutPage() {
        webView.pageZoom = max(0.7, webView.pageZoom - 0.1)
    }

    @objc private func zoomResetPage() {
        webView.pageZoom = 1.0
    }

    @objc private func quitWindowOnly() {
        forceTerminate = true
        NSApp.terminate(nil)
    }

    @objc private func quitEverything() {
        forceTerminate = true
        runServiceCommand("stop") { _, _ in
            NSApp.terminate(nil)
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = AppController()
app.delegate = delegate
app.run()
