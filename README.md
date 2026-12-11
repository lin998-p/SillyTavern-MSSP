# MSSP Provider for SillyTavern

为 [SillyTavern](https://github.com/SillyTavern/SillyTavern) 增加一个名为 **MSSP** 的聊天补全来源。

MSSP 使用 OpenAI 兼容接口并以 SSE 流式返回内容，本扩展把接口地址、模型发现方式和 Bearer 鉴权预置好，安装后在来源下拉列表里直接选 `MSSP` 就能用，不必手抄 endpoint 或调请求参数。

## 功能

- 在「聊天补全 → 来源」的 **Custom Providers** 分组中新增 `MSSP`
- 预置接口根地址：`https://go.penguin.ooo/api/v1`
- 连接后自动从 `/models` 读取模型列表；拉不到时可在 Advanced 里手动输入模型 ID
- Bearer 鉴权（`Authorization: Bearer <key>`），密钥由 SillyTavern 自己保存，扩展不读取、不保存密钥
- 流式对话使用 SSE（`text/event-stream`），由 SillyTavern 原生处理
- 卸载扩展后，已保存的连接仍可继续使用

## 环境要求

- SillyTavern **1.20.0 或更新版本**（自定义提供方 API 版本 1）
- 一个 MSSP API Key

更低版本的 SillyTavern 没有 `customProviders` 接口，扩展会静默跳过注册，只在控制台输出一条提示。

## 安装

1. 打开 SillyTavern，进入「扩展（Extensions）」面板
2. 点击「安装扩展（Install Extension）」
3. 粘贴仓库地址：`https://github.com/lin998-p/SillyTavern-MSSP`
4. 确认安装后刷新页面

## 使用

1. 打开「API 连接」→ 选择 **聊天补全（Chat Completion）**
2. 在「来源」下拉框的 **Custom Providers** 分组中选择 **MSSP**
3. 在卡片里选择已保存的密钥，或输入新的 MSSP API Key
4. 点击 **连接（Connect）**
5. 在模型下拉框里选择模型；如果列表为空，展开 **Advanced** 手动填写模型 ID
6. 发送一条消息验证

## 协议说明

| 项目 | 说明 |
| --- | --- |
| 接口根地址 | `https://go.penguin.ooo/api/v1` |
| 对话接口 | `POST {base}/chat/completions` |
| 模型列表 | `GET {base}/models` |
| 鉴权 | `Authorization: Bearer <api_key>` |
| 流式 | `Accept: text/event-stream`，逐行 `data: {...}`，以 `data: [DONE]` 结束 |

## 常见问题

**模型列表拉取不出来**

`/models` 可能被网关关闭或需要额外权限。展开 **Advanced**，直接在模型 ID 输入框里填写可用模型名即可，不影响对话。

**提示 401 / 403**

密钥无效、过期或没有该模型的权限。在 MSSP 控制台重新生成密钥后再试。

**无法连接 / TLS 握手失败**

先确认浏览器能正常打开 `https://go.penguin.ooo`，再检查本地网络、代理和证书。

**来源列表里没有 MSSP**

确认 SillyTavern 版本不低于 1.20.0，并在扩展面板里确认本扩展开关已打开。

## 卸载

在扩展面板里关闭或删除扩展即可。扩展只注册来源，不会修改 SillyTavern 的其它设置。

## 许可证

[MIT](LICENSE)