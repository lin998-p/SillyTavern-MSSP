#!/usr/bin/env node
/*
 * MSSP 中转服务器
 * 把 OpenAI 兼容请求（/v1/chat/completions）翻译成 MMSP 协议（POST {base}/stream），
 * 再把 MMSP 的流式响应翻译回 OpenAI SSE。仅用 Node 内置模块，无需安装依赖。
 *
 * 用法：
 *   set MSSP_KEY=你的Key
 *   node mssp-relay.cjs
 * 可选环境变量：
 *   PORT       监听端口，默认 8787
 *   MSSP_BASE  MMSP 接口地址，默认 https://go.penguin.ooo/api/v1
 *   MSSP_KEY   默认 API Key（客户端没带 Authorization 时使用）
 *   MSSP_DEBUG 设为 1 时打印上游原始流，便于排查协议差异
 */

const http = require('node:http');
const os = require('node:os');

const PORT = Number(process.env.PORT || 8787);
const MSSP_BASE = String(process.env.MSSP_BASE || 'https://go.penguin.ooo/api/v1').replace(/\/+$/, '');
const DEFAULT_KEY = String(process.env.MSSP_KEY || '').trim();
const DEBUG = process.env.MSSP_DEBUG === '1';

// ===== 工具函数 =====

function log(...args) {
    console.log(`[${new Date().toLocaleTimeString()}]`, ...args);
}

/** 把 message.content 统一压成纯文本（字符串或分段数组）。 */
function flattenContent(content) {
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        return content
            .map((part) => {
                if (typeof part === 'string') {
                    return part;
                }
                return part?.text || part?.content || '';
            })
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
        } else if (message.role === 'assistant') {
            messages.push({ role: 'assistant', content_items: [{ type: 'text.done', text }] });
        } else {
            messages.push({ role: 'user', content_items: [{ type: 'text.done', text }] });
        }
    }

    const config = {};
    if (systemParts.length) {
        config.system_prompt = systemParts.join('\n\n');
    }
    if (typeof body.temperature === 'number') {
        config.temperature = body.temperature;
    }
    if (typeof body.top_p === 'number') {
        config.top_p = body.top_p;
    }
    if (typeof body.max_tokens === 'number') {
        config.max_tokens = body.max_tokens;
    }
    if (typeof body.max_completion_tokens === 'number') {
        config.max_tokens = body.max_completion_tokens;
    }
    if (typeof body.stop === 'string') {
        config.stop = [body.stop];
    } else if (Array.isArray(body.stop)) {
        config.stop = body.stop;
    }

    return { model: body.model, messages, config };
}

/** 从形状不确定的事件里尽量取出文本。 */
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
        event?.choices?.[0]?.message?.content,
        Array.isArray(event.content) ? event.content[0]?.text : undefined,
    ];
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate) {
            return candidate;
        }
    }
    return '';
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

function toFinishReason(reason) {
    switch (String(reason || '').toLowerCase()) {
        case 'length':
        case 'max_tokens':
            return 'length';
        case 'tool_calls':
            return 'tool_calls';
        case 'content_filter':
            return 'content_filter';
        default:
            return 'stop';
    }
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

function chunk(id, model, created, delta, finishReason) {
    const choice = { index: 0, delta };
    if (finishReason) {
        choice.finish_reason = finishReason;
    }
    return { id, object: 'chat.completion.chunk', created, model, choices: [choice] };
}

// ===== HTTP 处理 =====

function readBody(req) {
    return new Promise((resolve, reject) => {
        const parts = [];
        req.on('data', (part) => parts.push(part));
        req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
        req.on('error', reject);
    });
}

function sendJson(res, status, payload) {
    const text = JSON.stringify(payload);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(text),
        'Access-Control-Allow-Origin': '*',
    });
    res.end(text);
}

function resolveKey(req) {
    const header = req.headers.authorization || '';
    if (header.toLowerCase().startsWith('bearer ')) {
        return header.slice(7).trim();
    }
    if (header.trim()) {
        return header.trim();
    }
    return DEFAULT_KEY;
}

async function handleModels(req, res) {
    const key = resolveKey(req);
    if (!key) {
        sendJson(res, 401, { error: { message: '缺少 API Key：请设置 MSSP_KEY 或在请求头里带 Authorization' } });
        return;
    }
    try {
        const upstream = await fetch(`${MSSP_BASE}/models`, { headers: { Authorization: `Bearer ${key}` } });
        const text = await upstream.text();
        res.writeHead(upstream.status, {
            'Content-Type': upstream.headers.get('content-type') || 'application/json',
            'Access-Control-Allow-Origin': '*',
        });
        res.end(text);
        log(`GET /v1/models → ${upstream.status}`);
    } catch (error) {
        sendJson(res, 502, { error: { message: `拉取模型列表失败：${error.message}` } });
        log(`GET /v1/models → 502 ${error.message}`);
    }
}

async function handleChat(req, res) {
    const key = resolveKey(req);
    if (!key) {
        sendJson(res, 401, { error: { message: '缺少 API Key：请设置 MSSP_KEY 或在请求头里带 Authorization' } });
        return;
    }

    let body = null;
    try {
        body = JSON.parse((await readBody(req)) || '{}');
    } catch {
        sendJson(res, 400, { error: { message: '请求体不是合法 JSON' } });
        return;
    }

    const model = body.model || 'unknown';
    const stream = body.stream !== false;
    const requestId = `chatcmpl-mssp-${Date.now().toString(36)}`;
    const mmspBody = toMMSPRequest(body);
    log(`POST /v1/chat/completions model=${model} stream=${stream} messages=${mmspBody.messages.length}`);

    let upstream;
    try {
        upstream = await fetch(`${MSSP_BASE}/stream`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'text/event-stream',
                Authorization: `Bearer ${key}`,
            },
            body: JSON.stringify(mmspBody),
        });
    } catch (error) {
        sendJson(res, 502, { error: { message: `MMSP 请求失败：${error.message}` } });
        log(`上游请求失败：${error.message}`);
        return;
    }

    if (!upstream.ok) {
        const detail = await upstream.text().catch(() => '');
        log(`上游 ${upstream.status}：${detail.slice(0, 300)}`);
        sendJson(res, upstream.status, { error: { message: `MMSP ${upstream.status}: ${detail || '无响应体'}` } });
        return;
    }

    // 少数网关会忽略流式请求直接回 JSON。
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
        if (stream) {
            const created = Math.floor(Date.now() / 1000);
            res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*' });
            res.write(`data: ${JSON.stringify(chunk(requestId, model, created, { content: text }, null))}\n\n`);
            res.write(`data: ${JSON.stringify(chunk(requestId, model, created, {}, 'stop'))}\n\n`);
            res.write('data: [DONE]\n\n');
            res.end();
        } else {
            sendJson(res, 200, {
                id: requestId,
                object: 'chat.completion',
                created: Math.floor(Date.now() / 1000),
                model,
                choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
                usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
            });
        }
        return;
    }

    // 逐块读取上游 SSE，边翻译边转发。
    let emitted = false;
    let collected = '';
    let finishReason = 'stop';
    let usage = null;
    let rawSample = '';
    let doneText = '';
    const created = Math.floor(Date.now() / 1000);

    if (stream) {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'Access-Control-Allow-Origin': '*',
        });
    }

    const writeChunk = (delta, finish) => {
        if (stream) {
            res.write(`data: ${JSON.stringify(chunk(requestId, model, created, delta, finish))}\n\n`);
        }
    };

    const parser = createSSEParser((payload) => {
        if (payload === '[DONE]') {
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
            return false;
        }
        let matched = false;
        for (const item of event?.content_items || []) {
            if (item?.type === 'text.delta') {
                matched = true;
                if (item.text) {
                    emitted = true;
                    collected += item.text;
                    writeChunk({ content: item.text }, null);
                }
            } else if (item?.type === 'thinking.delta' || item?.type === 'reasoning.delta') {
                matched = true;
                const thinking = item.thinking || item.text;
                if (thinking) {
                    writeChunk({ reasoning_content: thinking }, null);
                }
            } else if (item?.type === 'text.done') {
                matched = true;
                doneText += item.text || '';
            }
        }
        if (!matched) {
            const guess = looseText(event);
            if (guess) {
                emitted = true;
                collected += guess;
                writeChunk({ content: guess }, null);
            }
        }
        return true;
    });

    const decoder = new TextDecoder();
    try {
        for await (const part of upstream.body) {
            const text = decoder.decode(part, { stream: true });
            if (DEBUG) {
                console.log('--- 上游原始片段 ---');
                console.log(text);
            }
            if (rawSample.length < 2000) {
                rawSample += text;
            }
            if (!parser.feed(text)) {
                break;
            }
        }
        parser.flush();
    } catch (error) {
        log(`读取上游流失败：${error.message}`);
    }

    if (!emitted && doneText) {
        emitted = true;
        collected += doneText;
        writeChunk({ content: doneText }, null);
    }
    if (!emitted) {
        const sample = rawSample.trim() || '（MMSP 返回了空响应体）';
        log('未解析出文本，原始响应：');
        log(sample.slice(0, 1500));
        if (stream) {
            writeChunk({ content: `【MMSP 未解析出文本，原始响应如下】\n${sample.slice(0, 1500)}` }, null);
        }
    }

    if (stream) {
        writeChunk({}, finishReason);
        res.write('data: [DONE]\n\n');
        res.end();
    } else {
        sendJson(res, 200, {
            id: requestId,
            object: 'chat.completion',
            created,
            model,
            choices: [{ index: 0, message: { role: 'assistant', content: collected }, finish_reason: finishReason }],
            usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        });
    }
    log(`完成：${collected.length} 字，finish=${finishReason}`);
}

const server = http.createServer((req, res) => {
    const path = (req.url || '').split('?')[0].replace(/\/+$/, '');
    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        });
        res.end();
        return;
    }
    if (req.method === 'GET' && (path === '/health' || path === '')) {
        sendJson(res, 200, { ok: true, target: MSSP_BASE });
        return;
    }
    if (req.method === 'GET' && (path === '/v1/models' || path === '/models')) {
        void handleModels(req, res);
        return;
    }
    if (req.method === 'POST' && (path === '/v1/chat/completions' || path === '/chat/completions')) {
        void handleChat(req, res);
        return;
    }
    sendJson(res, 404, { error: { message: `未知路径 ${path}` } });
});

server.listen(PORT, '0.0.0.0', () => {
    const addresses = Object.values(os.networkInterfaces())
        .flat()
        .filter((item) => item && item.family === 'IPv4' && !item.internal)
        .map((item) => item.address);

    console.log('MSSP 中转已启动');
    console.log(`  目标接口：${MSSP_BASE}`);
    console.log(`  默认密钥：${DEFAULT_KEY ? '已设置' : '未设置（需在客户端填 Key）'}`);
    console.log(`  本机地址：http://127.0.0.1:${PORT}/v1`);
    for (const address of addresses) {
        console.log(`  局域网：  http://${address}:${PORT}/v1`);
    }
    console.log('');
    console.log('在 SillyTavern / TauriTavern 里：');
    console.log('  来源：Custom (OpenAI-compatible)');
    console.log(`  地址：http://<上面的局域网IP>:${PORT}/v1`);
    console.log('  Key：填你的 MSSP Key（或启动时设置 MSSP_KEY 环境变量）');
    console.log('  模型：手动填写，例如 gemini-4-hydrogen');
    console.log('');
    console.log('排查用：设 MSSP_DEBUG=1 可在控制台看到上游原始流。');
});