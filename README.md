# Ticket 起票工作台

用问题描述和截图生成 Backlog 工单草稿。可以在工作台修改草稿，也可以填入 Backlog 编辑页继续处理。

## 快速开始

发行包自带运行环境。解压后双击 macOS 的「启动 Ticket.command」或 Windows 的「启动 Ticket.cmd」，浏览器会自动打开工作台。使用时请保持启动窗口开启。macOS 或 Windows 首次运行时可能出现安全提示，处理方法见下文。

## macOS 安全提示

发行包未做签名与公证，macOS 可能拦截首次打开「启动 Ticket.command」，属预期现象：

- 双击「启动 Ticket.command」出现「无法打开」提示（「来自身份不明的开发者」或「Apple 无法检查其是否包含恶意软件」）时，先点「完成」（或「好」），不要点「移到废纸篓」。
- 然后打开「系统设置 → 隐私与安全性」，在「安全性」区域点「仍要打开」，输入密码或使用触控 ID 确认。macOS 14 及更早版本也可以用右键「启动 Ticket.command」→「打开」的方式放行。
- 想一开始就避免提示：解压前在「终端」执行 `xattr -d com.apple.quarantine <ZIP 文件路径>`；已解压的，执行 `xattr -dr com.apple.quarantine <发行包文件夹路径>`。把文件或文件夹拖进终端窗口可自动填入路径。
- 如果提示被公司统一安全策略拦截，请联系 IT 放行。请只从官方仓库的构建产物或公司内部渠道获取发行包。

## Windows 安全提示

发行包未做代码签名，Windows 会对来自网络的文件弹出安全提醒，属预期现象，按下面方法继续即可：

- 双击「启动 Ticket.cmd」时若出现「打开文件 - 安全警告」（发布者显示「未知发布者」），点「运行」。
- 若出现「Windows 已保护你的电脑」（Microsoft Defender SmartScreen），点「更多信息」，再点「仍要运行」。随包启动浏览器等程序时若出现同类提示，同样处理。
- 想一开始就避免提示：解压前右键 ZIP 文件 →「属性」→ 勾选「解除锁定」→「确定」，然后再解压；已解压的，可在发行包文件夹中打开 PowerShell 执行 `Get-ChildItem -Recurse | Unblock-File`。
- 如果提示被公司统一安全策略拦截，请联系 IT 放行。请只从官方仓库的构建产物或公司内部渠道获取发行包。

## 首次配置

在工作台左下角打开「配置工作台」。

1. **模型 API Key**。在「模型 API」选择服务商，粘贴该服务商发放的 Key 并保存。内置 OpenAI、OpenRouter、Claude、DeepSeek、Kimi 国内站、Google Gemini、阿里云百炼北京、智谱 GLM、硅基流动国内站和火山方舟按量计费。保存后可在工作台顶部选择模型，也可以输入完整模型 ID。
2. **Backlog API Key**。登录公司的 Backlog 站点，打开「个人设置（個人設定）→ API」，点击「注册（登録）」生成密钥。回到工作台的「Backlog」，填写站点地址（例如 `https://your-space.backlog.com`，填到域名为止）和「Backlog API Key」，点击「保存 Backlog 配置」，再选择项目和工单类型。 [Backlog 官方说明](https://support-ja.backlog.com/hc/ja/articles/360035641754-API%E3%81%AE%E8%A8%AD%E5%AE%9A)

密钥在工作台界面填写，保存在本机。需要结合本地源码分析时，先选择项目，再配置该项目的代码目录。CLI 可用 `/repo` 设置当前项目的目录。

其他兼容网关、服务商的其他地域或专属地址可选「自定义 API」，填写模型 API 基础地址和协议（Chat Completions 或 Responses）。若网关没有模型列表接口，请同时填入模型 ID，连接会在首次生成草稿时验证。CLI 可以运行 `npm run ticket -- config api --provider custom`，或将 `custom` 换成 `deepseek` 等服务商名称。

Claude 使用 Anthropic Console 发放的 API Key。工作区专用 Key 只需填 Key，未绑定工作区的 Key 还需填写 Workspace ID。CLI 可用 `npm run ticket -- config api --provider anthropic`。

模型选择框可调整「思考强度」，可选档位按模型支持情况显示，并分别记住每个模型的选择。CLI 使用 `/effort` 调整，`/effort auto` 恢复默认。

## 起票

1. 选择项目、类型和起票语言，描述问题并添加截图，然后点击「整理草稿」。分类、日期、负责人和通知对象可按需调整。
2. 展开「当前草稿」，点击「编辑草稿与附件」修改标题、正文或附件。普通保存不调用 AI。需要按新增截图补写正文时，可勾选编辑区的 AI 选项。
3. 点击「官网预览」，在专用浏览器登录 Backlog，再回工作台点击「已进入新建页，继续填入」。填完会停在 Backlog 编辑页，可继续修改并手动提交。也可用「复制标题」「复制正文」手动填写，或在工作台点击「创建工单」并确认，直接提交。

从已有工单起草时，展开「关联工单与资料」，填写已配置站点的工单编号或详情链接。可粘贴接口文档或 MR 片段作为补充。只填工单编号时，工作台默认起草前端配合工单。关联票正文和补充资料会发送至所选模型，并随草稿保存在本机。原票截图通过原票链接查看。草稿中的「起票资料」会显示关联票链接和补充资料字数。需要重新核对原始资料时，输入修改要求并点击「发送原始起票资料并更新」。

生成时可以点「新建对话」开始第二份草稿。最多同时生成两份，点击左侧「生成中」的对话可查看进度或单独停止。刷新网页后，工作台会重新显示仍在生成的对话。

提交结果待确认时，点击「核对创建结果」搜索或输入工单编号，核对正文后确认关联。暂未找到时可稍后继续核对。

配置、草稿及其对话默认保存在用户主目录的 `.config/backlog-ticket/`。打开旧草稿可查看该版本分支的原始描述和修改记录。继续修改时，当前草稿、原始描述和近期已生成版本的修改要求会发送给模型服务，删除整份草稿时也会删除对话记录。生成时选用的截图和相关源码片段同样会发送给模型服务。

### 工单写作规则

工作台和 CLI 会随同一次拟稿请求加载两份规则。项目 `backlog-ticket` 的通用写法用于组织触发条件、证据与可验收的结果。排版规则参考 Cursor 的 `technical-writing`，用编号表达操作顺序，用逐行列表或小表格呈现取值映射，让短票保留为短段落。两份规则已随应用提供。[公共写作规则来源](https://github.com/cursor/plugins/blob/main/pstack/skills/technical-writing/SKILL.md)

选定语言、工单模板、项目正文记法及本次修改范围优先。例如，日文模板的固定标题和截图引用沿用 Backlog 记法，只改标题时沿用旧稿正文。

同一复现场景的操作按项目记法连续编号，步骤之间可以穿插截图。草稿和创建前的确认框支持在预览与原文之间切换。预览会显示标题、列表、表格、本机截图及其说明。「编辑草稿」和「复制正文」保留 Backlog 或 Markdown 原始记法。

旧稿没有保存正文格式且无法从内容判断时，打开草稿会尝试核对当前匹配项目的记法。无法核对时直接显示原文。确认后如项目记法发生变化，需要重新预览才能创建工单。

团队如需补充内部写作约定，可在本机 `config.json` 中加入 `projectWritingRules`。键为站点地址和项目编号，值为准备发给模型的票面写作要求。每次拟稿只附上目标项目的文本。例如：

```json
{
  "projectWritingRules": {
    "https://example.backlog.com/DEMO": "配合票中，将调用方和接收方各自需要完成的事项分行写明。"
  }
}
```

## 从源码运行

需要 Node.js 22 或以上版本。使用源码分析或构建发行包时还需安装 ripgrep（`rg`）。

```sh
npm ci
npx playwright install chromium
npm run web
```

Backlog 工单类型的标题和正文模板都可选。工作台会沿用已配置的章节和检查项，去掉模板里的填写提示。用 `npm run web -- --no-templates` 启动可跳过本次运行中所有工单类型的模板，也可以使用单数 `--no-template`。

CLI 可运行 `npm run ticket -- init` 配置、`npm run ticket -- chat` 起票，或用 `npm run ticket -- --help` 查看命令。可在对应架构的 macOS 或 Windows 上运行 `npm run package:web` 生成发行包。

## 在 GitHub 打包

工作流合入默认分支后，打开仓库的「Actions → 打包 Ticket → Run workflow」，选分支和平台。Apple 芯片选 `macos-15`，Intel Mac 选 `macos-15-intel`，Windows x64 选 `windows-2025`。

构建完成后，在该次运行的「Artifacts」下载 ZIP（需登录 GitHub，保留 7 天）。默认分支的构建还会发布到 Releases，下载链接固定、无需 GitHub 账号，可直接发给同事：

- 下载页：<https://github.com/taige221/Backlog_ticket/releases>
- Apple 芯片 Mac：<https://github.com/taige221/Backlog_ticket/releases/download/pkg-darwin-arm64/Ticket-web-darwin-arm64.zip>
- Intel Mac：<https://github.com/taige221/Backlog_ticket/releases/download/pkg-darwin-x64/Ticket-web-darwin-x64.zip>
- Windows x64：<https://github.com/taige221/Backlog_ticket/releases/download/pkg-win32-x64/Ticket-web-win32-x64.zip>

三个链接固定不变，内容为各自平台最近一次构建；构建时间、提交编号和 Node 版本见 Release 说明和包内 `build-manifest.json`。打包使用仓库中的源码，无需填写模型或 Backlog 密钥。
