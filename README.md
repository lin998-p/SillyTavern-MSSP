# MSSP Provider for SillyTavern

为 [SillyTavern](https://github.com/SillyTavern/SillyTavern) 增加一个名为 **MSSP** 的聊天补全来源，并在客户端完成 **OpenAI Chat Completions ⇄ MMSP** 的双向翻译。

## 为什么要翻译

`https://go.penguin.ooo/api/v1` 是 **MMSP（Model Message Stream Protocol）** 服务端，不是 OpenAI 兼容网关：它没有 `/chat/completions`，只有：

| 接口 | 说明 |
| --- | --- |
| `GET {base}/models` | 模型列表，恰好是 OpenAI 的列表格式 |
| `POST {base}/stream` | 请求 `{model, messages, config}`，返回 SSE：每行 `data: <UniEvent>`，最后 `data: [DONE]` |

所以把地址直接填进 Custom (OpenAI-compatible) 会被服务端拒绝：

```
Unauthorized: Please use MMSP with Base URL /api/v1.
```

本扩展在浏览器里拦截 SillyTavern 发往 `{base}/chat/completions` 的请求，转成 MMSP `/stream`，再把 MMSP 事件流翻译回 OpenAI SSE 分块。翻译发生在客户端，不需要服务端插件，Android 端（TauriTavern 等 WebView 客户端）同样可用。

## 功能

- 在「聊天补全 → 来源」的 **Custom Providers** 分组中新增 `MSSP`，预置地址 `https://go.penguin.ooo/api/v1`
- 请求翻译：`messages` 拆分出系统提示（进 `config.system_prompt`），`max_tokens` / `temperature` 映射到 MMSP `config`
- 流式回译：`text.delta` → `content`，`thinking.delta` → `reasoning_content`，`stop` 事件带 `finish_reason` 与 `usage`，结束时补 `data: [DONE]`
- 非流式请求自动聚合成一条 `chat.completion`
- 模型列表直接命中服务端 `GET /models`
- 密钥由 SillyTavern 管理，扩展不读取、不保存

## 环境要求

- **浏览器版 SillyTavern**：1.20.0 或更新版本才能看到具名来源 `MSSP`；更低版本在「来源」里选 **Custom (OpenAI-compatible)**，地址填 `https://go.penguin.ooo/api/v1`，翻译层照常工作
- **TauriTavern（桌面/安卓原生客户端）**：它的对话请求由 Rust 层发出（前端只调用内部的 `/api/backends/chat-completions/generate`），扩展会按 `custom_url` 判断并接手。用法：来源选 **Custom (OpenAI-compatible)**，地址填 `https://go.penguin.ooo/api/v1`，模型 ID 手动填写
- 一个 MSSP API Key

## 安装

1. 打开 SillyTavern，进入「扩展（Extensions）」面板
2. 点击「安装扩展（Install Extension）」
3. 粘贴仓库地址：`https://github.com/lin998-p/SillyTavern-MSSP`
4. 确认安装后刷新页面

## 使用

浏览器版：

1. 打开「API 连接」→ 选择 **聊天补全（Chat Completion）**
2. 在「来源」下拉框的 **Custom Providers** 分组中选择 **MSSP**
3. 选择已保存的密钥，或输入新的 MSSP API Key
4. 点击 **连接（Connect）**
5. 选择模型；列表为空时展开 **Advanced** 手动填写模型 ID
6. 发送一条消息验证

TauriTavern：

1. 「API 连接」→ **聊天补全** → 来源选 **Custom (OpenAI-compatible)**
2. 地址填 `https://go.penguin.ooo/api/v1`，填入 MSSP API Key
3. 模型 ID 手动填写（例如 `deepseek-flash`）
4. 发送消息，看到「MMSP 协议翻译已生效」即表示接管成功

扩展加载与接管状态：页面加载时会提示一次「MSSP 扩展已加载」，第一次成功翻译时会提示「MMSP 协议翻译已生效」。

密钥的取用顺序：请求头 `Authorization` → 请求体里的密钥字段 → 「附加请求头」YAML 里的 `Authorization` 或 `x-mssp-key`。

TauriTavern 把密钥存在 Rust 后端，并禁止前端读取（会提示 `Keys exposure not allowed`），所以它的对话请求里可能不带可读的密钥。此时在该连接的 **附加请求头** 里加一行即可：

```yaml
x-mssp-key: <你的 MSSP Key>
```

## 协议对照

| OpenAI Chat Completions | MMSP |
| --- | --- |
| `POST {base}/chat/completions` | `POST {base}/stream` |
| `Authorization: Bearer <key>` | 同左 |
| `messages[]`（system/user/assistant） | `messages[]` 仅 `user`/`assistant`，各条为 `{role, content_items:[{type:'text.done', text}]}` |
| `messages[role=system].content` | `config.system_prompt` |
| `max_tokens` / `max_completion_tokens` | `config.max_tokens` |
| `temperature` | `config.temperature` |
| `stream: true` | SSE `data: <UniEvent>` … `data: [DONE]` |
| `choices[0].delta.content` | `content_items[].type == 'text.delta'` 的 `text` |
| `choices[0].finish_reason` / `usage` | `stop` 事件里的 `finish_reason` / `usage_metadata` |

## 已知限制

- 不转译工具调用（`tools` / `function calling`），相关参数会被忽略
- `top_p`、`frequency_penalty`、`presence_penalty` 等 MMSP 无对应项的采样参数不会发送
- 多模态消息只取其中的文字部分，图片不会上传
- 依赖浏览器的 `fetch` / `ReadableStream`，现代浏览器与 WebView 均支持

## 常见问题

**仍然报 `Unauthorized: Please use MMSP with Base URL /api/v1`**

说明翻译层没有接管请求。依次确认：扩展已启用；SillyTavern 不低于 1.20.0（或改用 Custom 手动配置）；地址以 `https://go.penguin.ooo/api/v1` 开头，没有多加 `/chat/completions`；刷新页面后再试。

**`404 No route for POST /chat/completions`**

同上，请求没被翻译。检查是不是把地址填在了别的提供方里，或者扩展被其他扩展覆盖了 `window.fetch`。

**提示 401 / 403**

密钥无效、过期或没有该模型权限，在 MSSP 控制台重新生成。

**模型列表拉取不出来**

展开 **Advanced** 手动填写模型 ID。

## 卸载

在扩展面板里关闭或删除扩展即可。关闭后翻译层会立即还原原始的 `fetch`。

## 许可证

[MIT](LICENSE)