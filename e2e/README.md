# SeedCode 客户端端到端测试

这套测试使用当前源码构建的真实 Vue 客户端、真实 SeedAgent 服务端、真实官方扩展，在 Chromium/Edge 中按用户交互执行。不是仅检查源码或 mock API 返回值。

## 准备

三个仓库默认放在同一父目录下：

- `seedcode`
- `seedagent`
- `seedagent-hub`

分别安装锁定依赖（`npm ci`）；Hub 如首次检出或 SDK 已变更，先在 Hub 执行 `npm run sync:sdk`（非相邻路径可设置 `SEEDAGENT_DIR`）。E2E 启动时会校验两仓 SDK 源码一致，拒绝使用旧副本。Windows 优先使用已安装的 Edge；其他环境安装 Playwright Chromium：

```sh
npx playwright install chromium
```

Linux CI 首次安装需要浏览器系统依赖时可执行 `npx playwright install --with-deps chromium`。可用 `SEED_E2E_AGENT_DIR`、`SEED_E2E_HUB_DIR` 指向其他源码 checkout；`SEED_E2E_BROWSER_CHANNEL` 指定浏览器 channel。不要指向正式数据目录，也不需要提供模型 API 密钥。

## 执行

```sh
npm run test:e2e
npm run test:e2e -- --project=desktop
npm run test:e2e -- --project=mobile
npm run test:e2e -- e2e/security.spec.ts
npm run test:e2e -- --list
npx playwright show-report
```

每次运行重新构建前端与选定的官方扩展，使用独立的临时 DATA_DIR、HOME、工作区、密钥缓存及随机 loopback 端口。测试通过 HTTP、WebSocket/流式响应连接实际服务，使用本地确定性 OpenAI 兼容测试模型，不访问真实付费供应商。测试不读取生产配置、密钥或聊天数据，浏览器网络被限制到本次测试明确注册的本地服务，服务端不继承正式配置且使用离线测试模型（不是 OS 级网络沙箱）；测试结束释放本次启动的进程及临时数据。

桌面项目使用 1440×900，移动项目使用 390×844 的触摸屏浏览器配置。测试在 `test-results/e2e/` 保存失败截图和 trace，在 `playwright-report/` 保存报告（均不纳入 Git）。

## 测试范围与边界

当前 10 个真实场景各执行桌面、移动布局两个项目（共 20 项）：

1. 创建会话、真实本地模型流式回复、消息持久化和历史正文搜索定位。
2. 聊天 Markdown 相对链接、嵌套文件、返回/关闭和工作区文件预览。
3. 顶栏连接状态 tooltip 的视口边界及关闭操作。
4. 工作区标签溢出、真实 PTY 命令输出、关闭/重连、停止及删除。
5. 桌面直接打开本地服务网页、移动端通过受控私有代理打开本地服务。
6. 陪伴精灵绑定、活动记录、空文件账本显示、自定义设置重载持久化。
7. 后台子代理真实工具调用、原生完成回报、在轨迹中继续对话及再次回报。
8. 两个真实浏览器的设备配对、单次码消费、设备权限与撤销。
9. 凭据文件清单、启用加密、监督重启、错误旧密码和修改加密密码。
10. 实际宿主健康状态、构建后页面与测试 Agent/模型的启动检查。

具体可执行用例以 `--list` 输出为准。不要把未覆盖、跳过或失败的功能写成通过。

浏览器移动尺寸不是 Android 真机，Edge 页面不是 Tauri 桌面原生窗口。原生文件选择器及完整备份/恢复 UI、系统麦克风/摄像头、通知、真实隧道服务器、真实供应商和设备硬件仍需对应环境的独立实机验收；涉及到时应按 AGENTS.md 报告实际测试边界，不使用真实数据替代隔离测试。真实文件交付账本的非空状态、PTY 自动发现监听端口及服务异常退出后终端恢复当前未覆盖。新增功能时将可重复的用户路径放回本套测试，不每次重新写一次性脚本。
