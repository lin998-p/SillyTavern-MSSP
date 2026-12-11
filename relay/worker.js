/*
 * MSSP 中转（Cloudflare Workers 版本）
 * 把 OpenAI 兼容请求翻译成 MMSP 协议，再把流式响应翻回 OpenAI SSE。
 *
 * 适用：手机 / 任意设备通过公网地址访问，无需本机常驻进程。
 *
 * 部署前在 wrangler.toml 里设置：
 *   [vars] MSSP_BASE = "https://go.penguin.ooo/api/v1"
 * 可选密钥（客户端不填 Key 时使用）：
 *   npx wrangler secret put MSSP_KEY
 */

const DEFAULT_BASE = 'https://go.penguin.ooo/api/v1';

const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
};

function baseUrl(env) {
    return String(env?.MSSP_BASE || DEFAULT_BASE).replace(/\/+$/, '');
}

function flattenContent(content) {
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        return content.map((part) => (typeof part === 'string' ? part : part?.text || part?.content || '')).join('');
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
    const config = {};
    if (systemParts.length) {
        config.system_prompt = systemParts.join('\n\n');
    }
    if (typeof body.temperature === 'number') {
        config.temperature = body.temperature;
    }
    if (typeof body.max_tokens === 'number') {
        config.max_tokens = body.max_tokens;
    }
    if (typeof body.max_completion_tokens === 'number') {
        config.max_tokens = body.max_completion_tokens;
    }
    return { model: body.model, messages, config };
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

/** MMSP 事件流 → OpenAI SSE 文本。 */
function translateToSSE(readable, { id, model, includeUsage }) {
    const created = Math.floor(Date.now() / 1000);
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const reader = readable.getReader();

    return new ReadableStream({
        async start(controller) {
            const say = (chunk) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
            let emitted = false;
            let finishReason = 'stop';
            let usage = null;
            let rawSample = '';
            let finished = false;
            const doneItems = [];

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
                            say(makeChunk(id, model, created, { content: item.text }, null, null));
                        }
                    } else if (item?.type === 'thinking.delta' || item?.type === 'reasoning.delta') {
                        matched = true;
                        const thinking = item.thinking || item.text;
                        if (thinking) {
                            say(makeChunk(id, model, created, { reasoning_content: thinking }, null, null));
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
                        say(makeChunk(id, model, created, { content: guess }, null, null));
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
                    say(makeChunk(id, model, created, { content: doneItems.join('') }, null, null));
                }
                if (!emitted) {
                    const sample = rawSample.trim() || '（MMSP 返回了空响应体）';
                    say(makeChunk(id, model, created, {
                        content: `【MMSP 未解析出文本，原始响应如下】\n${sample.slice(0, 1500)}`,
                    }, null, null));
                }
                say(makeChunk(id, model, created, {}, finishReason, includeUsage ? usage : null));
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                controller.close();
            } catch (error) {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: { message: String(error) } })}\n\n`));
                controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                controller.close();
            }
        },
        cancel() {
            reader.cancel().catch(() => {});
        },
    });
}

/** 非流式：读完整个流拼成一条 chat.completion。 */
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

function json(status, payload) {
    return new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS },
    });
}

function resolveKey(request, env) {
    const header = request.headers.get('authorization') || '';
    if (header.toLowerCase().startsWith('bearer ')) {
        return header.slice(7).trim();
    }
    if (header.trim()) {
        return header.trim();
    }
    return String(env?.MSSP_KEY || '').trim();
}

async function handleModels(request, env) {
    const key = resolveKey(request, env);
    if (!key) {
        return json(401, { error: { message: '缺少 API Key：请在客户端填 Key，或给 Worker 设置 MSSP_KEY 密钥' } });
    }
    const upstream = await fetch(`${baseUrl(env)}/models`, {
        headers: { Authorization: `Bearer ${key}` },
    }).catch((error) => ({ ok: false, status: 502, text: async () => String(error), headers: new Headers() }));
    const text = await upstream.text();
    return new Response(text, {
        status: upstream.status,
        headers: {
            'Content-Type': upstream.headers?.get?.('content-type') || 'application/json',
            ...CORS_HEADERS,
        },
    });
}

async function handleChat(request, env) {
    const key = resolveKey(request, env);
    if (!key) {
        return json(401, { error: { message: '缺少 API Key：请在客户端填 Key，或给 Worker 设置 MSSP_KEY 密钥' } });
    }

    let body = null;
    try {
        body = await request.json();
    } catch {
        return json(400, { error: { message: '请求体不是合法 JSON' } });
    }

    const model = body.model || 'unknown';
    const stream = body.stream !== false;
    const id = `chatcmpl-mssp-${Date.now().toString(36)}`;
    const includeUsage = Boolean(body.stream_options?.include_usage);

    let upstream;
    try {
        upstream = await fetch(`${baseUrl(env)}/stream`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'text/event-stream',
                Authorization: `Bearer ${key}`,
            },
            body: JSON.stringify(toMMSPRequest(body)),
        });
    } catch (error) {
        return json(502, { error: { message: `MMSP 请求失败：${error.message}` } });
    }

    if (!upstream.ok) {
        const detail = await upstream.text().catch(() => '');
        return new Response(detail || JSON.stringify({ error: { message: `MMSP ${upstream.status}` } }), {
            status: upstream.status,
            headers: { 'Content-Type': 'application/json', ...CORS_HEADERS },
        });
    }

    const contentType = String(upstream.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('application/json')) {
        const raw = await upstream.text().catch(() => '');
        let parsed = null;
        try {
            parsed = JSON.parse(raw);
        } catch {
            parsed = null;
        }
        const text = looseText(parsed);
        if (!stream) {
            return json(200, {
                id,
                object: 'chat.completion',
                created: Math.floor(Date.now() / 1000),
                model,
                choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
            });
        }
        const created = Math.floor(Date.now() / 1000);
        const payload = [
            `data: ${JSON.stringify(makeChunk(id, model, created, { content: text }, null, null))}`,
            `data: ${JSON.stringify(makeChunk(id, model, created, {}, 'stop', null))}`,
            'data: [DONE]',
            '',
        ].join('\n\n');
        return new Response(payload, {
            headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', ...CORS_HEADERS },
        });
    }

    if (!stream) {
        const completion = await collectCompletion(upstream.body, { id, model });
        return json(200, completion);
    }

    return new Response(translateToSSE(upstream.body, { id, model, includeUsage }), {
        headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', ...CORS_HEADERS },
    });
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        const path = url.pathname.replace(/\/+$/, '');

        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204, headers: CORS_HEADERS });
        }
        if (request.method === 'GET' && (path === '' || path === '/health')) {
            return json(200, { ok: true, target: baseUrl(env) });
        }
        if (request.method === 'GET' && (path === '/v1/models' || path === '/models')) {
            return handleModels(request, env);
        }
        if (request.method === 'POST' && (path === '/v1/chat/completions' || path === '/chat/completions')) {
            return handleChat(request, env);
        }
        return json(404, { error: { message: `未知路径 ${path}` } });
    },
};