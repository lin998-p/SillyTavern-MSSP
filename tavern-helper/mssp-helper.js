/**
 * MSSP 酒馆助手脚本（JS-Slash-Runner / Tavern Helper）
 *
 * 作用：让只支持 OpenAI 协议的酒馆接上 MMSP 接口。
 *   - 拦截发往 MMSP 的 /chat/completions 请求，改写成 POST {base}/stream
 *   - 把 MMSP 的流式事件翻译回 OpenAI SSE（text.delta → content，thinking.delta → reasoning_content）
 *   - 依次尝试 宿主代理 /proxy、直连 两种传输方式
 *
 * 安装：JS-Slash-Runner → 脚本库 → 新建脚本 → 粘贴本文件内容 → 保存并启用。
 * 配置：酒馆「扩展」面板里会出现「MSSP 脚本」区块，填接口地址和 API Key。
 * 用法：来源选 Custom (OpenAI-compatible)，地址填 https://go.penguin.ooo/api/v1，模型手填。
 *
 * 作者：lin998-p · 仓库：https://github.com/lin998-p/SillyTavern-MSSP
 */
(function () {
    'use strict';

    const VERSION = '1.0.0';
    const LOG = '[MSSP]';
    const STORAGE_KEY = 'mssp-helper:v1';
    const DEFAULT_BASE = 'https://go.penguin.ooo/api/v1';

    if (window.__MSSP_HELPER__ === VERSION) {
        console.log(`${LOG} 脚本已加载（${VERSION}），跳过重复初始化。`);
        return;
    }
    window.__MSSP_HELPER__ = VERSION;

    // ===== 配置 =====

    function loadConfig() {
        const fallback = { baseUrl: DEFAULT_BASE, apiKey: '', enabled: true };
        try {
            const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
            return { ...fallback, ...saved };
        } catch {
            return fallback;
        }
    }

    let config = loadConfig();

    function saveConfig(next) {
        config = { ...config, ...next };
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
        } catch (error) {
            console.warn(`${LOG} 保存配置失败：`, error);
        }
        return config;
    }

    function toast(type, message, options) {
        try {
            const fn = globalThis.toastr?.[type];
            if (typeof fn === 'function') {
                fn.call(globalThis.toastr, message, 'MSSP', options || { timeOut: 5000 });
            }
        } catch {
            // 没有 toastr 时忽略
        }
    }

    // ===== 协议转换 =====

    function flattenContent(content) {
        if (typeof content === 'string') {
            return content;
        }
        if (Array.isArray(content)) {
            return content
                .map((part) => (typeof part === 'string' ? part : part?.text || part?.content || ''))
                .join('');
        }
        return '';
    }

    /** OpenAI 请求 → MMSP 请求体。 */
    function toMMSPRequest(body) {
        const systemParts = [];
        const messages = [];
        for (const message of body.messages || []) {
            const text = flattenContent(message?.content);
            if (!text) {
                continue;
            }
            if (message.role === 'system' || message.role === 'developer') {
                systemParts.push(text);
            } else {
                messages.push({
                    role: message.role === 'assistant' ? 'assistant' : 'user',
                    content_items: [{ type: 'text.done', text }],
                });
            }
        }
        const mmspConfig = {};
        if (systemParts.length) {
            mmspConfig.system_prompt = systemParts.join('\n\n');
        }
        if (typeof body.temperature === 'number') {
            mmspConfig.temperature = body.temperature;
        }
        if (typeof body.max_tokens === 'number') {
            mmspConfig.max_tokens = body.max_tokens;
        }
        if (typeof body.max_completion_tokens === 'number') {
            mmspConfig.max_tokens = body.max_completion_tokens;
        }
        return { model: body.model, messages, config: mmspConfig };
    }

    function looseText(event) {
        if (!event || typeof event !== 'object') {
            return '';
        }
        const candidates = [
            event.text,
            typeof event.content === 'string' ? event.content : undefined,
            typeof event.delta === 'string' ? event.delta : undefined,
            event?.delta?.text,
            event?.message?.content,
            event?.choices?.[0]?.delta?.content,
        ];
        for (const candidate of candidates) {
            if (typeof candidate === 'string' && candidate) {
                return candidate;
            }
        }
        return '';
    }

    function toFinishReason(reason) {
        const value = String(reason || '').toLowerCase();
        if (value === 'length' || value === 'max_tokens') {
            return 'length';
        }
        if (value === 'content_filter') {
            return 'content_filter';
        }
        if (value === 'tool_calls') {
            return 'tool_calls';
        }
        return 'stop';
    }

    function toUsage(meta) {
        if (!meta) {
            return null;
        }
        const prompt = meta.input_tokens ?? meta.prompt_tokens ?? 0;
        const completion = meta.output_tokens ?? meta.completion_tokens ?? 0;
        return {
            prompt_tokens: prompt,
            completion_tokens: completion,
            total_tokens: meta.total_tokens ?? prompt + completion,
        };
    }

    /** 标准 SSE 分帧：数据行可能跨多行，按空行切分。 */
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

    /** MMSP 事件流 → OpenAI SSE 流。 */
    function translateStream(readable, { id, model, includeUsage }) {
        const created = Math.floor(Date.now() / 1000);
        const encoder = new TextEncoder();
        const decoder = new TextDecoder();

        return new ReadableStream({
            async start(controller) {
                const reader = readable.getReader();
                let emitted = false;
                let finishReason = 'stop';
                let usage = null;
                let rawSample = '';
                let finished = false;
                const doneItems = [];

                const push = (chunk) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));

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
                        finishReason = toFinishReason(event.finish_reason || event.stop_reason);
                        usage = toUsage(event.usage_metadata || event.usage) || usage;
                        finished = true;
                        return false;
                    }
                    let matched = false;
                    for (const item of event?.content_items || []) {
                        if (item?.type === 'text.delta') {
                            matched = true;
                            if (item.text) {
                                emitted = true;
                                push(makeChunk(id, model, created, { content: item.text }, null, null));
                            }
                        } else if (item?.type === 'thinking.delta' || item?.type === 'reasoning.delta') {
                            matched = true;
                            const thinking = item.thinking || item.text;
                            if (thinking) {
                                push(makeChunk(id, model, created, { reasoning_content: thinking }, null, null));
                            }
                        } else if (item?.type === 'text.done') {
                            matched = true;
                            doneItems.push(item.text || '');
                        }
                    }
                    if (!matched) {
                        const guess = looseText(event);
                        if (guess) {
                            emitted = true;
                            push(makeChunk(id, model, created, { content: guess }, null, null));
                        }
                    }
                    return true;
                });

                try {
                    while (!finished) {
                        const { done, value } = await reader.read();
                        if (done) {
                            break;
                        }
                        const text = decoder.decode(value, { stream: true });
                        if (rawSample.length < 2000) {
                            rawSample += text;
                        }
                        if (!parser.feed(text)) {
                            break;
                        }
                    }
                    if (!finished) {
                        parser.flush();
                    }
                    if (!emitted && doneItems.length) {
                        emitted = true;
                        push(makeChunk(id, model, created, { content: doneItems.join('') }, null, null));
                    }
                    if (!emitted) {
                        const sample = rawSample.trim() || '（MMSP 返回了空响应体）';
                        push(makeChunk(id, model, created, {
                            content: `【MMSP 未解析出文本，原始响应如下】\n${sample.slice(0, 1500)}`,
                        }, null, null));
                    }
                    push(makeChunk(id, model, created, {}, finishReason, includeUsage ? usage : null));
                    controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                } catch (error) {
                    console.error(`${LOG} 流翻译失败：`, error);
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: String(error) } })}\n\n`));
                    controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                } finally {
                    reader.releaseLock?.();
                    controller.close();
                }
            },
        });
    }

    async function collectCompletion(readable, { id, model }) {
        const reader = readable.getReader();
        const decoder = new TextDecoder();
        let text = '';
        let finishReason = 'stop';
        let usage = null;
        let finished = false;
        let rawSample = '';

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
                finishReason = toFinishReason(event.finish_reason || event.stop_reason);
                usage = toUsage(event.usage_metadata || event.usage) || usage;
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
            const chunkText = decoder.decode(value, { stream: true });
            if (rawSample.length < 2000) {
                rawSample += chunkText;
            }
            if (!parser.feed(chunkText)) {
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

    const nativeFetch = window.fetch.bind(window);
    let notified = false;

    function baseUrl() {
        return String(config.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
    }

    function isMSSPUrl(url) {
        try {
            const target = new URL(String(url || '').trim(), window.location.href);
            const base = new URL(baseUrl(), window.location.href);
            const targetPath = target.pathname.replace(/\/+$/, '');
            const basePath = base.pathname.replace(/\/+$/, '');
            return target.host === base.host && (targetPath === basePath || targetPath.startsWith(`${basePath}/`));
        } catch {
            return false;
        }
    }

    function isInternalGenerate(url) {
        try {
            return new URL(url, window.location.href).pathname.replace(/\/+$/, '')
                === '/api/backends/chat-completions/generate';
        } catch {
            return false;
        }
    }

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

    function resolveKey(headers, body) {
        const header = readHeader(headers, 'authorization');
        if (header) {
            return header;
        }
        const yaml = body?.custom_include_headers;
        const fromYaml = headerFromYaml(yaml, 'authorization');
        if (fromYaml) {
            return fromYaml.startsWith('Bearer ') ? fromYaml : `Bearer ${fromYaml}`;
        }
        const dedicated = headerFromYaml(yaml, 'x-mssp-key') || headerFromYaml(body?.custom_include_body, 'x-mssp-key');
        if (dedicated) {
            return `Bearer ${dedicated}`;
        }
        const candidate = [body?.custom_api_key, body?.api_key, body?.api_key_custom, body?.key]
            .find((value) => typeof value === 'string' && value.trim());
        if (candidate) {
            return `Bearer ${candidate.trim()}`;
        }
        return config.apiKey ? `Bearer ${config.apiKey.trim()}` : '';
    }

    /**
     * 取真正用于对外发请求的 fetch。
     * 宿主若在脚本之后又包了一层 fetch，必须用外层那个，/proxy 才能走到宿主路由。
     */
    function transportFetch() {
        try {
            if (window.fetch && window.fetch !== msspFetch) {
                return window.fetch.bind(window);
            }
        } catch {
            // 忽略
        }
        return nativeFetch;
    }

    function jsonError(status, message) {
        return new Response(JSON.stringify({ error: { message, type: 'mssp_error' } }), {
            status,
            headers: { 'Content-Type': 'application/json' },
        });
    }

    function notifyOnce() {
        if (notified) {
            return;
        }
        notified = true;
        toast('info', 'MSSP 协议翻译已生效', { timeOut: 4000 });
    }

    async function respondWithMMSP(body, authorization, signal) {
        const base = baseUrl();
        const model = body.model || body.custom_model || 'unknown';
        const requestId = `chatcmpl-mssp-${Date.now().toString(36)}`;
        const stream = body.stream !== false;
        const includeUsage = Boolean(body.stream_options?.include_usage);
        const endpoint = `${base}/stream`;
        const mmspBody = toMMSPRequest(body);

        // 宿主代理 → 直连，按顺序试。
        const targets = [`/proxy/${endpoint}`, `/proxy/${encodeURIComponent(endpoint)}`, endpoint];

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 90000);
        signal?.addEventListener?.('abort', () => controller.abort(), { once: true });
        const init = () => ({
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'text/event-stream',
                ...(authorization ? { Authorization: authorization } : {}),
            },
            body: JSON.stringify(mmspBody),
            signal: controller.signal,
        });

        const doFetch = transportFetch();
        let upstream = null;
        let failure = '';
        for (const target of targets) {
            try {
                const response = await doFetch(target, init());
                const type = String(response.headers?.get?.('content-type') || '').toLowerCase();
                if (type.includes('text/html')) {
                    await response.text().catch(() => '');
                    failure = `${target} 返回了 HTML 页面`;
                    continue;
                }
                upstream = response;
                break;
            } catch (error) {
                failure = `${target}: ${error?.message || error}`;
            }
        }
        clearTimeout(timer);

        if (!upstream) {
            const message = `MMSP 请求失败（${endpoint}）：${failure || '没有可用的传输方式'}`;
            toast('error', message, { timeOut: 20000 });
            return jsonError(502, message);
        }

        if (!upstream.ok) {
            const detail = await upstream.text().catch(() => '');
            toast('error', `MMSP ${upstream.status}：${(detail || '无响应体').slice(0, 300)}`, { timeOut: 15000 });
            return new Response(detail || JSON.stringify({ error: { message: `MMSP ${upstream.status}` } }), {
                status: upstream.status,
                headers: { 'Content-Type': 'application/json' },
            });
        }

        const contentType = String(upstream.headers?.get?.('content-type') || '').toLowerCase();
        if (contentType.includes('application/json')) {
            const raw = await upstream.text().catch(() => '');
            let parsed = null;
            try {
                parsed = JSON.parse(raw);
            } catch {
                parsed = null;
            }
            const text = looseText(parsed);
            notifyOnce();
            if (stream) {
                const created = Math.floor(Date.now() / 1000);
                const payload = [
                    `data: ${JSON.stringify(makeChunk(requestId, model, created, { content: text }, null, null))}`,
                    `data: ${JSON.stringify(makeChunk(requestId, model, created, {}, 'stop', null))}`,
                    'data: [DONE]',
                    '',
                ].join('\n\n');
                return new Response(payload, {
                    status: 200,
                    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
                });
            }
            return new Response(JSON.stringify({
                id: requestId,
                object: 'chat.completion',
                created: Math.floor(Date.now() / 1000),
                model,
                choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
            }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }

        notifyOnce();
        if (!stream) {
            const completion = await collectCompletion(upstream.body, { id: requestId, model });
            return new Response(JSON.stringify(completion), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
            });
        }
        return new Response(translateStream(upstream.body, { id: requestId, model, includeUsage }), {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' },
        });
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

    async function msspFetch(input, init) {
        try {
            if (!config.enabled) {
                return nativeFetch(input, init);
            }
            const url = typeof input === 'string' ? input : input?.url;
            const method = String(init?.method || 'GET').toUpperCase();
            if (method === 'POST' && typeof url === 'string' && init) {
                if (isInternalGenerate(url)) {
                    const body = await readJsonBody(init);
                    if (!isMSSPUrl(body?.custom_url)) {
                        return nativeFetch(input, init);
                    }
                    const authorization = resolveKey(init.headers, body);
                    if (!authorization) {
                        const hint = 'MSSP: 未取到 API Key，请在「附加请求头」加一行 x-mssp-key: <你的 Key>，或在本脚本设置里填 Key';
                        toast('error', hint, { timeOut: 15000 });
                        return jsonError(401, hint);
                    }
                    return respondWithMMSP(body, authorization, init.signal);
                }
                if (isMSSPUrl(url) && url.replace(/\/+$/, '').endsWith('/chat/completions')) {
                    const body = await readJsonBody(init);
                    return respondWithMMSP(body, resolveKey(init.headers, body), init.signal);
                }
            }
        } catch (error) {
            console.error(`${LOG} 拦截出错，按原样放行：`, error);
        }
        return nativeFetch(input, init);
    }

    window.fetch = msspFetch;

    // ===== 设置面板 =====

    function buildPanel() {
        if (document.getElementById('mssp-helper-settings')) {
            return;
        }
        const host = document.getElementById('extensions_settings');
        if (!host) {
            return;
        }
        const box = document.createElement('div');
        box.id = 'mssp-helper-settings';
        box.className = 'mssp-helper';
        box.innerHTML = `
            <div class="inline-drawer">
                <div class="inline-drawer-toggle inline-drawer-header">
                    <b>MSSP 脚本</b>
                    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
                </div>
                <div class="inline-drawer-content">
                    <label>接口地址
                        <input id="mssp-base" class="text_pole" type="text" placeholder="${DEFAULT_BASE}">
                    </label>
                    <label>API Key
                        <input id="mssp-key" class="text_pole" type="password" placeholder="留空则用附加请求头里的 x-mssp-key">
                    </label>
                    <label class="checkbox_label">
                        <input id="mssp-enabled" type="checkbox">
                        <span>启用协议翻译</span>
                    </label>
                    <div class="mssp-actions">
                        <div class="menu_button" id="mssp-save">保存</div>
                        <div class="menu_button" id="mssp-test">测试连接</div>
                    </div>
                    <small id="mssp-hint"></small>
                </div>
            </div>`;
        host.append(box);

        const baseInput = box.querySelector('#mssp-base');
        const keyInput = box.querySelector('#mssp-key');
        const enabledInput = box.querySelector('#mssp-enabled');
        const hint = box.querySelector('#mssp-hint');

        const refresh = () => {
            baseInput.value = config.baseUrl || DEFAULT_BASE;
            keyInput.value = config.apiKey || '';
            enabledInput.checked = config.enabled !== false;
            hint.textContent = `版本 ${VERSION} · 目标 ${baseUrl()}/stream`;
        };
        refresh();

        box.querySelector('#mssp-save').addEventListener('click', () => {
            saveConfig({
                baseUrl: baseInput.value.trim() || DEFAULT_BASE,
                apiKey: keyInput.value.trim(),
                enabled: enabledInput.checked,
            });
            refresh();
            toast('success', 'MSSP 设置已保存', { timeOut: 3000 });
        });

        box.querySelector('#mssp-test').addEventListener('click', async () => {
            saveConfig({ baseUrl: baseInput.value.trim() || DEFAULT_BASE, apiKey: keyInput.value.trim() });
            refresh();
            hint.textContent = '正在测试…';
            const target = `${baseUrl()}/models`;
            try {
                const response = await nativeFetch(target, {
                    headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {},
                });
                const text = await response.text();
                hint.textContent = `HTTP ${response.status}：${text.slice(0, 200)}`;
            } catch (error) {
                hint.textContent = `直连失败：${error?.message || error}（TauriTavern 里属正常，实际发消息会走宿主代理）`;
            }
        });
    }

    function boot() {
        try {
            buildPanel();
        } catch (error) {
            console.warn(`${LOG} 创建设置面板失败：`, error);
        }
        console.log(`${LOG} 脚本已加载 v${VERSION}，目标 ${baseUrl()}/stream`);
        toast('info', `MSSP 脚本已加载 v${VERSION}`, { timeOut: 3000 });
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
        boot();
    }

    jQuery?.(document).on('click', '.mssp-helper .inline-drawer-toggle', function () {
        this.parentElement?.classList.toggle('open');
    });
})();