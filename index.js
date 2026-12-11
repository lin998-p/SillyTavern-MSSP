/**
 * MSSP Provider —— SillyTavern 扩展
 *
 * 两件事：
 * 1. 在「聊天补全 → 来源」里注册一个名为 MSSP 的提供方，预置接口地址与鉴权方式。
 * 2. 把 SillyTavern 发出的 OpenAI Chat Completions 请求翻译成 MMSP 协议
 *    （POST {base}/stream，{model, messages, config}），再把 MMSP 事件流翻译回 OpenAI SSE 分块。
 *
 * 为什么需要第 2 步：go.penguin.ooo/api/v1 是 MMSP 服务端，不提供 /chat/completions。
 * 直接把它当 OpenAI 兼容源用会得到 "Please use MMSP with Base URL /api/v1"。
 */
/* global SillyTavern */

/** @typedef {import('../../../custom-providers.js').CustomProviderDefaults} CustomProviderDefaults */
/** @typedef {import('../../../custom-providers.js').ModelSetup} ModelSetup */
/** @typedef {import('../../../custom-providers.js').AuthPolicy} AuthPolicy */
/** @typedef {import('../../../custom-providers.js').Registration} Registration */

// 提供方 ID：发布后不要修改，已保存的连接会引用它。
const PROVIDER_ID = 'mssp';
const PROVIDER_LABEL = 'MSSP';
// MMSP 服务端的接口根地址，ends with /api/v1；对话走 {base}/stream，模型列表走 {base}/models。
const MMSP_BASE = 'https://go.penguin.ooo/api/v1';
const SETTINGS_KEY = 'mssp';
const LOG_PREFIX = '[MSSP]';

/** @type {CustomProviderDefaults} */
const CONNECTION = {
    custom_url: MMSP_BASE,
    custom_model: '',
    custom_include_headers: '',
    custom_exclude_body: '',
    custom_include_body: '',
    custom_prompt_post_processing: '',
};

/** @type {ModelSetup} */
const MODELS = { mode: 'discover' };

// MMSP 服务端用 Bearer 密钥：Authorization: Bearer <key>
/** @type {AuthPolicy} */
const AUTH = { mode: 'bearer', required: true };

const LINKS = {
    documentationUrl: 'https://mmsp.penguin.ooo/docs/server/',
    supportUrl: 'https://go.penguin.ooo',
    note: 'MMSP 协议已内置翻译：填 go.penguin.ooo 的 API Key 即可，模型 ID 从 /models 读取。',
};

/** @type {Registration|null} */
let registration = null;
/** 被替换掉的原始 fetch；null 表示当前没有安装拦截。 */
let originalFetch = null;
let shimFetch = null;

// ===== 工具函数 =====

function normalizeBase(url) {
    return String(url || '').trim().replace(/\/+$/, '');
}

/** 当前使用的 MMSP 接口根地址，可在扩展设置里覆盖。 */
function getBaseUrl() {
    try {
        const { extensionSettings } = SillyTavern.getContext();
        return normalizeBase(extensionSettings?.[SETTINGS_KEY]?.baseUrl || MMSP_BASE);
    } catch {
        return MMSP_BASE;
    }
}

/** 把 OpenAI 消息里的 content（字符串或分片数组）压成纯文本。 */
function contentToText(content) {
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        return content
            .map((part) => {
                if (typeof part === 'string') {
                    return part;
                }
                if (part && typeof part.text === 'string') {
                    return part.text;
                }
                return '';
            })
            .join('');
    }
    return '';
}

/**
 * OpenAI Chat Completions 请求体 → MMSP /stream 请求体。
 * 角色只有 user / assistant，系统提示进 config.system_prompt。
 * @param {object} body
 */
export function buildMMSPRequest(body) {
    const source = Array.isArray(body?.messages) ? body.messages : [];
    const systemParts = [];
    const messages = [];

    for (const message of source) {
        const text = contentToText(message?.content);
        if (!text) {
            continue;
        }
        if (message.role === 'system' || message.role === 'developer') {
            systemParts.push(text);
            continue;
        }
        messages.push({
            role: message.role === 'assistant' ? 'assistant' : 'user',
            content_items: [{ type: 'text.done', text }],
        });
    }

    const config = {};
    const maxTokens = body?.max_tokens ?? body?.max_completion_tokens;
    if (typeof maxTokens === 'number' && maxTokens > 0) {
        config.max_tokens = maxTokens;
    }
    if (typeof body?.temperature === 'number') {
        config.temperature = body.temperature;
    }
    if (systemParts.length) {
        config.system_prompt = systemParts.join('\n\n');
    }

    return { model: body?.model, messages, config };
}

/** MMSP usage_metadata → OpenAI usage。 */
function toOpenAIUsage(meta) {
    if (!meta || typeof meta !== 'object') {
        return null;
    }
    const prompt = Number(meta.prompt_tokens) || 0;
    const completion = (Number(meta.response_tokens) || 0) + (Number(meta.thoughts_tokens) || 0);
    return {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt + completion,
    };
}

/** MMSP finish_reason → OpenAI finish_reason。 */
function toOpenAIFinishReason(reason) {
    switch (reason) {
        case 'length':
        case 'tool_calls':
        case 'content_filter':
            return reason;
        default:
            return 'stop';
    }
}

/**
 * 解析一行 SSE，返回其中的 data 负载；不是数据行时返回 null。
 * @param {string} line
 */
function parseSSELine(line) {
    if (!line || line.startsWith(':')) {
        return null;
    }
    if (!line.startsWith('data:')) {
        return null;
    }
    return line.slice(5).trim();
}

// ===== MMSP → OpenAI =====

/** 从形状不确定的事件里尽量找出文本，作为协议差异时的兜底。 */
function looseText(event) {
    if (!event || typeof event !== 'object') {
        return '';
    }
    const candidates = [
        event.text,
        event.content,
        event.delta,
        event?.delta?.text,
        event?.message?.content,
        event?.choices?.[0]?.delta?.content,
        event?.choices?.[0]?.message?.content,
        Array.isArray(event?.content) ? event.content[0]?.text : undefined,
    ];
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate) {
            return candidate;
        }
    }
    return '';
}

function makeChunk(id, model, created, delta, finishReason, usage) {
    const choice = { index: 0, delta };
    if (finishReason) {
        choice.finish_reason = finishReason;
    }
    const chunk = { id, object: 'chat.completion.chunk', created, model, choices: [choice] };
    if (usage) {
        chunk.usage = usage;
    }
    return chunk;
}

/**
 * 标准 SSE 分帧：一条事件的数据行可能被拆成多行，必须按空行切分再拼接。
 * @param {(payload: string) => (boolean|void)} onPayload 返回 false 表示终止
 */
function createSSEParser(onPayload) {
    let buffer = '';
    let dataLines = [];

    const dispatch = () => {
        if (!dataLines.length) {
            return true;
        }
        const payload = dataLines.join('\n');
        dataLines = [];
        return onPayload(payload) !== false;
    };

    return {
        feed(text) {
            buffer += text;
            let index = buffer.indexOf('\n');
            while (index >= 0) {
                const line = buffer.slice(0, index).replace(/\r$/, '');
                buffer = buffer.slice(index + 1);
                if (line === '') {
                    if (!dispatch()) {
                        return false;
                    }
                } else if (line.startsWith('data:')) {
                    dataLines.push(line.slice(5).replace(/^ /, ''));
                }
                index = buffer.indexOf('\n');
            }
            return true;
        },
        flush() {
            const tail = buffer.replace(/\r$/, '');
            buffer = '';
            if (tail.startsWith('data:')) {
                dataLines.push(tail.slice(5).replace(/^ /, ''));
            }
            return dispatch();
        },
    };
}

/**
 * 把 MMSP 事件流翻译成 OpenAI SSE 文本流。
 * 只把 text.delta / thinking.delta 当作增量，text.done 仅在整条消息没有出过增量时兜底。
 * @param {ReadableStream<Uint8Array>} readable MMSP 的响应体
 * @param {{id: string, model: string, includeUsage: boolean}} options
 * @returns {ReadableStream<Uint8Array>}
 */
export function translateMMSPStream(readable, options) {
    const { id, model, includeUsage } = options;
    const created = Math.floor(Date.now() / 1000);
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    return new ReadableStream({
        async start(controller) {
            const reader = readable.getReader();
            let emittedText = false;
            let finishReason = 'stop';
            let usage = null;
            let rawSample = '';
            let finished = false;
            const doneItems = [];

            const push = (chunk) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));

            const handleEvent = (event) => {
                const kind = event?.event_type || event?.type;
                if (kind === 'stop' || kind === 'done' || kind === 'finish') {
                    finishReason = toOpenAIFinishReason(event.finish_reason || event.stop_reason);
                    usage = toOpenAIUsage(event.usage_metadata || event.usage) || usage;
                    return false;
                }
                let matched = false;
                for (const item of event?.content_items || []) {
                    if (item?.type === 'text.delta') {
                        matched = true;
                        if (item.text) {
                            emittedText = true;
                            push(makeChunk(id, model, created, { content: item.text }, null, null));
                        }
                    } else if (item?.type === 'thinking.delta' || item?.type === 'reasoning.delta') {
                        matched = true;
                        if (item.thinking || item.text) {
                            push(makeChunk(id, model, created, { reasoning_content: item.thinking || item.text }, null, null));
                        }
                    } else if (item?.type === 'text.done') {
                        matched = true;
                        doneItems.push(item.text || '');
                    }
                }
                // 兜底：服务端事件形状与预期不一致时，尽量从常见字段里取出文本。
                if (!matched) {
                    const guess = looseText(event);
                    if (guess) {
                        emittedText = true;
                        push(makeChunk(id, model, created, { content: guess }, null, null));
                    }
                }
                return true;
            };

            const parser = createSSEParser((payload) => {
                if (payload === '[DONE]') {
                    finished = true;
                    return false;
                }
                let event = null;
                try {
                    event = JSON.parse(payload);
                } catch {
                    console.warn(`${LOG_PREFIX} 无法解析的 MMSP 事件：`, payload);
                    return true;
                }
                if (!handleEvent(event)) {
                    finished = true;
                    return false;
                }
                return true;
            });

            try {
                while (!finished) {
                    const { done, value } = await reader.read();
                    if (done) {
                        break;
                    }
                    const decoded = decoder.decode(value, { stream: true });
                    if (rawSample.length < 2000) {
                        rawSample += decoded;
                    }
                    if (!parser.feed(decoded)) {
                        break;
                    }
                }
                if (!finished) {
                    parser.flush();
                }

                // 整条消息没有任何增量时（例如只给出完整项），用拼接后的完整文本补一次。
                if (!emittedText && doneItems.length) {
                    emittedText = true;
                    push(makeChunk(id, model, created, { content: doneItems.join('') }, null, null));
                }
                // 仍然没有文本：把服务端原始内容直接写进回复，便于定位协议差异。
                if (!emittedText) {
                    const sample = rawSample.trim() || '（MMSP 返回了空响应体）';
                    push(makeChunk(id, model, created, { content: `【MMSP 未解析出文本，原始响应如下】\n${sample.slice(0, 1500)}` }, null, null));
                }
                push(makeChunk(id, model, created, {}, finishReason, includeUsage ? usage : null));
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            } catch (error) {
                console.error(`${LOG_PREFIX} 流式翻译失败：`, error);
                const message = error instanceof Error ? error.message : String(error);
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message } })}\n\n`));
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            } finally {
                reader.releaseLock?.();
                controller.close();
            }
        },
    });
}

/** 非流式请求：读完整个 MMSP 流，拼成一条 chat.completion。 */
export async function collectMMSPCompletion(readable, { id, model }) {
    const reader = readable.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let finishReason = 'stop';
    let usage = null;
    let rawSample = '';
    let finished = false;

    const parser = createSSEParser((payload) => {
        if (payload === '[DONE]') {
            finished = true;
            return false;
        }
        let event = null;
        try {
            event = JSON.parse(payload);
        } catch {
            return true;
        }
        const kind = event?.event_type || event?.type;
        if (kind === 'stop' || kind === 'done' || kind === 'finish') {
            finishReason = toOpenAIFinishReason(event.finish_reason || event.stop_reason);
            usage = toOpenAIUsage(event.usage_metadata || event.usage) || usage;
            finished = true;
            return false;
        }
        for (const item of event?.content_items || []) {
            if (item?.type === 'text.delta' && item.text) {
                text += item.text;
            } else if (item?.type === 'text.done' && item.text && !text) {
                text = item.text;
            }
        }
        if (!text) {
            text = looseText(event);
        }
        return true;
    });

    while (!finished) {
        const { done, value } = await reader.read();
        if (done) {
            break;
        }
        const decoded = decoder.decode(value, { stream: true });
        if (rawSample.length < 2000) {
            rawSample += decoded;
        }
        if (!parser.feed(decoded)) {
            break;
        }
    }
    if (!finished) {
        parser.flush();
    }
    if (!text) {
        text = `【MMSP 未解析出文本，原始响应如下】\n${(rawSample.trim() || '（MMSP 返回了空响应体）').slice(0, 1500)}`;
    }

    return {
        id,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: finishReason }],
        usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
}

// ===== 请求拦截 =====

function readHeader(headers, name) {
    if (!headers) {
        return '';
    }
    if (typeof headers.get === 'function') {
        return headers.get(name) || '';
    }
    const key = Object.keys(headers).find((item) => item.toLowerCase() === name.toLowerCase());
    return key ? String(headers[key]) : '';
}

/** 判断这个 URL 是不是发往我们 MMSP 服务端的对话请求。 */
function isMSSPChatUrl(url) {
    try {
        const parsed = new URL(url, window.location.href);
        const base = new URL(getBaseUrl());
        if (parsed.origin !== base.origin) {
            return false;
        }
        return parsed.pathname.replace(/\/+$/, '').endsWith('/chat/completions');
    } catch {
        return false;
    }
}

function jsonErrorResponse(status, message) {
    const body = JSON.stringify({ error: { message, type: 'mssp_error' } });
    return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
}

// TauriTavern 把对话请求发给自己的内部路由，再由 Rust 构造上游请求；在这里同样可以接手。
const INTERNAL_GENERATE_PATH = '/api/backends/chat-completions/generate';

function isInternalGenerateUrl(url) {
    return matchesInternalPath(url, INTERNAL_GENERATE_PATH);
}

function matchesInternalPath(url, path) {
    try {
        const parsed = new URL(url, window.location.href);
        return parsed.pathname.replace(/\/+$/, '') === path;
    } catch {
        return false;
    }
}

/** 这个地址是否指向我们的 MMSP 服务端。 */
function isMSSPBase(url) {
    try {
        const target = new URL(String(url || '').trim());
        const base = new URL(getBaseUrl());
        const targetPath = target.pathname.replace(/\/+$/, '');
        const basePath = base.pathname.replace(/\/+$/, '');
        return target.origin === base.origin && (targetPath === basePath || targetPath.startsWith(`${basePath}/`));
    } catch {
        return false;
    }
}

// 翻译第一次真正生效时给一次提示，方便在打不开控制台的客户端上确认。
let notified = false;
let startNotified = false;

/** 第一次真正发出 MMSP 请求时提示一次，用于确认接管生效。 */
function notifyStart(model) {
    if (startNotified) {
        return;
    }
    startNotified = true;
    try {
        globalThis.toastr?.info?.(`正在通过 MMSP 调用模型 ${model || '（未指定）'}`, 'MSSP', { timeOut: 5000 });
    } catch {
        // 忽略
    }
}

function notifyTranslation() {
    if (notified) {
        return;
    }
    notified = true;
    try {
        globalThis.toastr?.info?.('MMSP 协议翻译已生效', 'MSSP');
    } catch {
        // 没有 toastr 时忽略
    }
}

/** 从自定义请求头 YAML 里取某个头的值。 */
function headerFromYaml(yaml, name) {
    if (!yaml) {
        return '';
    }
    for (const line of String(yaml).split(/\r?\n/)) {
        const match = line.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*(.+?)\s*$/);
        if (match && match[1].toLowerCase() === name) {
            return match[2].replace(/^["']|["']$/g, '');
        }
    }
    return '';
}

/**
 * 取请求里的密钥。TauriTavern 把 Key 存在后端且禁止读取（Keys exposure not allowed），
 * 所以除了请求头与请求体字段，额外支持在「附加请求头」里显式写一行给本扩展用：
 *   x-mssp-key: <你的 Key>
 * 或 Authorization: Bearer <你的 Key>
 */
async function resolveAuthorization(headers, body) {
    const authorization = readHeader(headers, 'authorization');
    if (authorization) {
        return authorization;
    }
    const candidates = [body?.custom_api_key, body?.api_key, body?.api_key_custom, body?.key];
    const found = candidates.find((value) => typeof value === 'string' && value.trim());
    if (found) {
        return `Bearer ${found.trim()}`;
    }
    const yaml = body?.custom_include_headers;
    const configured = headerFromYaml(yaml, 'authorization');
    if (configured) {
        return configured.startsWith('Bearer ') ? configured : `Bearer ${configured}`;
    }
    const dedicated = headerFromYaml(yaml, 'x-mssp-key') || headerFromYaml(body?.custom_include_body, 'x-mssp-key');
    return dedicated ? `Bearer ${dedicated}` : '';
}

async function readJsonBody(init) {
    if (typeof init?.body === 'string') {
        return JSON.parse(init.body);
    }
    if (init?.body == null) {
        return {};
    }
    return JSON.parse(await new Response(init.body).text());
}

/** 把一条 OpenAI 形状的请求翻译成 MMSP 调用，再按 OpenAI 形状回包。 */
async function respondWithMMSP(body, authorization, signal, viaTavern = false) {
    const base = getBaseUrl();
    const model = body.model || body.custom_model || 'unknown';
    const requestId = `chatcmpl-mssp-${Date.now().toString(36)}`;
    const stream = body.stream !== false;
    const includeUsage = Boolean(body.stream_options?.include_usage);
    notifyStart(model);

    const mmspBody = buildMMSPRequest(body);
    // 直连外部接口会被 WebView 的 CORS 拦掉；TauriTavern 提供了 /proxy/<url> 中转，
    // 但不同版本对「整条 URL 塞进路径」的匹配方式不一致，按顺序试到能用为止。
    const endpoint = `${base}/stream`;
    const targets = viaTavern
        ? [`/proxy/${endpoint}`, `/proxy/${encodeURIComponent(endpoint)}`, endpoint]
        : [endpoint];
    const target = targets[0];
    console.debug(`${LOG_PREFIX} → MMSP ${endpoint}`, mmspBody);

    // 某些 WebView 会静默挂起跨域请求，这里加超时与异常兜底，避免界面一直没反应。
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 90000);
    if (signal) {
        signal.addEventListener?.('abort', () => controller.abort(), { once: true });
    }

    const buildInit = () => ({
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
            ...(authorization ? { Authorization: authorization } : {}),
        },
        body: JSON.stringify(mmspBody),
        signal: controller.signal,
    });

    let upstream = null;
    let failure = '';
    const transport = getTransportFetch();
    console.debug(`${LOG_PREFIX} 传输层：${transport === originalFetch ? '扩展内层 fetch' : '宿主外层 fetch'}`);
    for (const candidate of targets) {
        try {
            const response = await transport(candidate, buildInit());
            const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
            if (contentType.includes('text/html')) {
                // 拿到 TT 自己的页面说明这条写法没被代理路由接住，换下一种。
                await response.text().catch(() => '');
                failure = `${candidate} 返回了 HTML 页面`;
                continue;
            }
            upstream = response;
            break;
        } catch (error) {
            failure = `${candidate}: ${error?.message || error}`;
        }
    }
    clearTimeout(timer);

    if (!upstream) {
        const hostKeys = (() => {
            try {
                const host = globalThis.__TAURITAVERN__ || globalThis.__TAURITAVERN_HOST__;
                return host ? Object.keys(host).join(',') : '无';
            } catch {
                return '未知';
            }
        })();
        const message = `MMSP 请求失败（${endpoint}）：${failure || '没有可用的传输方式'}；宿主接口：${hostKeys}`;
        console.error(`${LOG_PREFIX} ${message}`);
        try {
            globalThis.toastr?.error?.(message, 'MSSP', { timeOut: 20000 });
        } catch {
            // 忽略
        }
        return jsonErrorResponse(502, message);
    }

    if (!upstream.ok) {
        const detail = await upstream.text().catch(() => '');
        console.error(`${LOG_PREFIX} MMSP 返回 ${upstream.status}：`, detail);
        try {
            globalThis.toastr?.error?.(`MMSP ${upstream.status}：${(detail || '无响应体').slice(0, 300)}`, 'MSSP', { timeOut: 15000 });
        } catch {
            // 忽略
        }
        return new Response(detail || JSON.stringify({ error: { message: `MMSP ${upstream.status}` } }), {
            status: upstream.status,
            headers: { 'Content-Type': 'application/json' },
        });
    }

    // 少数网关会忽略流式请求直接回一份 JSON，这里按整条消息处理。
    const contentType = upstream.headers?.get?.('content-type') || '';
    if (contentType.includes('application/json')) {
        const raw = await upstream.text().catch(() => '');
        let parsed = null;
        try {
            parsed = JSON.parse(raw);
        } catch {
            parsed = null;
        }
        const text = looseText(parsed);
        console.debug(`${LOG_PREFIX} MMSP 非流式响应：`, raw.slice(0, 500));
        notifyTranslation();
        if (!stream) {
            return new Response(JSON.stringify({
                id: requestId,
                object: 'chat.completion',
                created: Math.floor(Date.now() / 1000),
                model,
                choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
                usage: toOpenAIUsage(parsed?.usage_metadata) || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        const created = Math.floor(Date.now() / 1000);
        const body = [
            `data: ${JSON.stringify(makeChunk(requestId, model, created, { content: text }, null, null))}`,
            `data: ${JSON.stringify(makeChunk(requestId, model, created, {}, 'stop', null))}`,
            'data: [DONE]',
            '',
        ].join('\n\n');
        return new Response(body, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
        });
    }

    if (!stream) {
        const completion = await collectMMSPCompletion(upstream.body, { id: requestId, model });
        notifyTranslation();
        return new Response(JSON.stringify(completion), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
        });
    }

    const translated = translateMMSPStream(upstream.body, { id: requestId, model, includeUsage });
    notifyTranslation();
    return new Response(translated, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
    });
}

/**
 * 取真正用于对外发请求的 fetch。
 * 宿主如果在扩展之后又包了一层 fetch，就必须用外层那个，否则 /proxy/ 之类的宿主路由根本走不到。
 */
function getTransportFetch() {
    try {
        if (shimFetch && typeof window !== 'undefined' && window.fetch && window.fetch !== shimFetch) {
            return window.fetch.bind(window);
        }
    } catch {
        // 忽略
    }
    return originalFetch;
}

/** 浏览器版 SillyTavern：直接发往 MMSP 服务端的请求。 */
async function handleChatRequest(url, init) {
    let body = {};
    try {
        body = await readJsonBody(init);
    } catch {
        return jsonErrorResponse(400, 'MSSP: 无法解析请求体');
    }
    return respondWithMMSP(body, await resolveAuthorization(init?.headers, body), init?.signal);
}

/** TauriTavern：内部路由把对话请求交给 Rust，这里按 custom_url 判断是否属于 MSSP。 */
async function handleInternalGenerate(url, init) {
    let body = {};
    try {
        body = await readJsonBody(init);
    } catch {
        return originalFetch(url, init);
    }
    if (!isMSSPBase(body?.custom_url)) {
        return originalFetch(url, init);
    }
    const authorization = await resolveAuthorization(init?.headers, body);
    if (!authorization) {
        const hint = 'MSSP: 未取到 API Key，请在「附加请求头」里加一行 x-mssp-key: <你的 Key>';
        try {
            globalThis.toastr?.error?.(hint, 'MSSP', { timeOut: 15000 });
        } catch {
            // 忽略
        }
        return jsonErrorResponse(401, hint);
    }
    console.debug(`${LOG_PREFIX} 接手 TauriTavern 内部请求，custom_url=${body.custom_url}`);
    return respondWithMMSP(body, authorization, init?.signal, true);
}

function installFetchShim() {
    if (originalFetch) {
        return;
    }
    if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
        console.warn(`${LOG_PREFIX} 当前环境没有 fetch，无法启用 MMSP 翻译。`);
        return;
    }

    originalFetch = window.fetch.bind(window);
    shimFetch = function msspFetch(input, init) {
        try {
            const rawUrl = typeof input === 'string' ? input : input?.url;
            const method = String(init?.method || (typeof input === 'object' ? input?.method : '') || 'GET').toUpperCase();
            if (method === 'POST' && typeof rawUrl === 'string' && init) {
                if (isInternalGenerateUrl(rawUrl)) {
                    return handleInternalGenerate(rawUrl, init);
                }
                if (isMSSPChatUrl(rawUrl)) {
                    return handleChatRequest(rawUrl, init);
                }
            }
        } catch (error) {
            console.error(`${LOG_PREFIX} 拦截请求时出错，按原样放行：`, error);
        }
        return originalFetch(input, init);
    };
    window.fetch = shimFetch;
    console.debug(`${LOG_PREFIX} 已启用 MMSP 协议翻译。`);
}

function uninstallFetchShim() {
    if (!originalFetch) {
        return;
    }
    window.fetch = originalFetch;
    originalFetch = null;
    console.debug(`${LOG_PREFIX} 已停用 MMSP 协议翻译。`);
}

// ===== 生命周期 =====

/** 在提供方卡片里显示翻译层的运行状态，方便打不开控制台的客户端确认。 */
function renderStatus() {
    try {
        const { customProviders } = SillyTavern.getContext();
        const slot = document.getElementById('custom_provider_extension_settings');
        if (!slot || slot.childElementCount || !registration || customProviders?.active() !== registration.id) {
            return;
        }
        const line = document.createElement('div');
        line.className = 'mssp-status';
        line.style.cssText = 'opacity:.8;font-size:90%;padding:4px 0;';
        line.textContent = `MMSP 协议翻译：${originalFetch ? '已启用' : '未启用'} · 目标 ${getBaseUrl()}/stream`;
        slot.append(line);
    } catch {
        // 界面区域不存在时忽略
    }
}

/** activate 与 enable 都可能触发，重复注册必须无害。 */
export function onActivate() {
    installFetchShim();

    try {
        globalThis.toastr?.info?.(`MSSP 扩展已加载，协议翻译${originalFetch ? '已启用' : '未启用'}`, 'MSSP', { timeOut: 4000 });
    } catch {
        // 忽略
    }

    if (registration) {
        return;
    }

    const { customProviders, eventSource, eventTypes } = SillyTavern.getContext();
    if (!customProviders || customProviders.apiVersion !== 1) {
        console.warn(`${LOG_PREFIX} 当前 SillyTavern 不支持自定义提供方（API 版本 1），未添加 MSSP 来源；仍可用 Custom (OpenAI-compatible) 手动填 ${MMSP_BASE}，翻译照常生效。`);
        try {
            globalThis.toastr?.warning?.('当前版本不支持自定义提供方，请在来源里选 Custom (OpenAI-compatible) 并填入 MSSP 地址', 'MSSP');
        } catch {
            // 忽略
        }
        return;
    }

    try {
        registration = customProviders.register(PROVIDER_ID, {
            label: PROVIDER_LABEL,
            defaults: CONNECTION,
            models: MODELS,
            auth: AUTH,
            ...LINKS,
        });
    } catch (error) {
        console.error(`${LOG_PREFIX} 注册提供方失败：`, error);
        return;
    }

    eventSource.on(eventTypes.CUSTOM_CONNECTION_CHANGED, renderStatus);
    eventSource.on(eventTypes.CHATCOMPLETION_SOURCE_CHANGED, renderStatus);
    renderStatus();
}

/** disable、delete、clean 都会触发。 */
export function onDisable() {
    uninstallFetchShim();

    try {
        const { eventSource, eventTypes } = SillyTavern.getContext();
        eventSource.removeListener(eventTypes.CUSTOM_CONNECTION_CHANGED, renderStatus);
        eventSource.removeListener(eventTypes.CHATCOMPLETION_SOURCE_CHANGED, renderStatus);
    } catch {
        // 忽略
    }

    if (registration) {
        registration.unregister();
        registration = null;
    }
}