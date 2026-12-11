/**
 * MSSP Provider —— SillyTavern 扩展
 *
 * 在「聊天补全」的来源列表里新增一个名为 MSSP 的自定义提供方。
 * MSSP 走 OpenAI 兼容接口：{base}/chat/completions（流式返回 text/event-stream）、{base}/models。
 * 扩展只负责描述连接：预置接口地址、模型发现方式和鉴权方式，不会自动连接，也不会读取或保存用户的密钥。
 */
/* global SillyTavern */

/** @typedef {import('../../../custom-providers.js').CustomProviderDefaults} CustomProviderDefaults */
/** @typedef {import('../../../custom-providers.js').ModelSetup} ModelSetup */
/** @typedef {import('../../../custom-providers.js').AuthPolicy} AuthPolicy */
/** @typedef {import('../../../custom-providers.js').Registration} Registration */

// 提供方 ID：小写字母、数字和短横线，发布后不要修改，已保存的连接会引用它。
const PROVIDER_ID = 'mssp';
// 来源列表里显示的名称。
const PROVIDER_LABEL = 'MSSP';

/** @type {CustomProviderDefaults} */
const CONNECTION = {
    // MSSP 的接口根地址，不带 /chat/completions、不带密钥、不带查询串。
    custom_url: 'https://go.penguin.ooo/api/v1',
    // 其余为可选覆盖项，默认留空，用户可在 Advanced 中修改。
    custom_model: '',
    custom_include_headers: '',
    custom_exclude_body: '',
    custom_include_body: '',
    custom_prompt_post_processing: '',
};

/** @type {ModelSetup} */
const MODELS = {
    // 连接后从 {custom_url}/models 读取模型列表；拉取失败时可在 Advanced 里手动填模型 ID。
    mode: 'discover',
};

// MSSP 使用 Bearer 密钥：Authorization: Bearer <key>
/** @type {AuthPolicy} */
const AUTH = { mode: 'bearer', required: true };

// 提供方卡片上的说明与链接。
const LINKS = {
    documentationUrl: 'https://go.penguin.ooo',
    supportUrl: 'https://go.penguin.ooo',
    note: '在 go.penguin.ooo 控制台创建 API Key，然后选择或新增密钥并点击连接。',
};

const LOG_PREFIX = `[Provider: ${PROVIDER_LABEL}]`;

/** @type {Registration|null} */
let registration = null;

/** activate 与 enable 都可能触发，重复注册必须无害。 */
export function onActivate() {
    if (registration) {
        return;
    }

    const { customProviders } = SillyTavern.getContext();

    if (!customProviders || customProviders.apiVersion !== 1) {
        console.warn(`${LOG_PREFIX} 当前 SillyTavern 不支持自定义提供方（API 版本 1），未添加 MSSP。请升级到 1.20.0 或更新版本。`);
        return;
    }

    try {
        // SillyTavern 会自行识别调用来自哪个扩展，不需要在这里维护扩展名。
        registration = customProviders.register(PROVIDER_ID, {
            label: PROVIDER_LABEL,
            defaults: CONNECTION,
            models: MODELS,
            auth: AUTH,
            ...LINKS,
        });
    } catch (error) {
        console.error(`${LOG_PREFIX} 注册失败：`, error);
        return;
    }
}

/** disable、delete、clean 都会触发。用户已保存的连接会继续可用。 */
export function onDisable() {
    if (!registration) {
        return;
    }

    registration.unregister();
    registration = null;
}