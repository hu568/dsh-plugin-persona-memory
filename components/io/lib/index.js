/**
 * dsh-persona-memory/io — 宿主半（HOST PLANE）。
 *
 * 角色卡导入导出（`dsh-persona-memory` 的附属插件）：
 *   导出  角色库里的角色 → persona-select 兼容的 JSON / PNG 角色卡（PNG 封面像素零改动，数据走 iTXt）
 *   导入  .json / .png 角色卡 → **新角色**（绝不覆盖，同名自动加 -2 后缀）
 *
 * 三个入口共用同一套实现（lib/io.js）：
 *   1. 模型工具 `persona_io`（对话里直接说"把这个角色导出成角色卡"）
 *   2. 设置页「记忆 → 角色卡」面板（客户端半走 /persona-memory-io 的 HTTP 路由）
 *   3. （测试直接调 lib/io.js）
 *
 * 与主插件的关系：只共享磁盘约定 `$DSH_HOME/personas/<id>/{persona.yml, SOUL.md, USER.md}`，
 * 不 import 主插件的私有模块。所以主插件缺席时本插件照常可用；主插件在场时两边的
 * 角色列表天然是同一份。导入带进来的历史对话落在角色目录的侧车里（主插件不注入），
 * 再导出时原样带回，保证「角色卡 ↔ 角色库」往返不丢数据。
 */
import { exportCardToFile, importCardFromFile, CardError } from './io.js';
import { cardsDir, personasDir, scanPersonas } from './personas.js';
import { exportJsonCard, exportPngCard, importCardFile, personasState } from './http.js';

/** Cordis 插件名。 */
export const name = 'dsh-persona-memory/io';
/** 面板 HTTP 前缀（客户端半写死同一个值）。 */
export const ROUTE_PREFIX = '/persona-memory-io';

/* ────────────────────────────── 工具 ────────────────────────────── */
const TEXT_OUTPUT = {
    schema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
    },
    render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
};
function textTool(spec) {
    return {
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        output: TEXT_OUTPUT,
        async execute(args) {
            return { text: await spec.run(args ?? {}) };
        },
    };
}
function formatBytes(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}

export function personaIoTool() {
    return textTool({
        name: 'persona_io',
        description: [
            '角色卡导入导出（与 persona-select 格式双向兼容：JSON 或 PNG 封面角色卡）。',
            'action=export：把角色导出成角色卡。id 省略 = 当前角色；all=true = 角色库全部角色打成一个包；format=json（默认）或 png；png 必须给 cover（封面 PNG 路径，像素数据不改）；path 省略时落到 $DSH_HOME/persona-cards/。',
            'action=import：把 .json / .png 角色卡导入为**新角色**（绝不覆盖已有角色；同名自动加 -2 后缀）。卡片里的历史对话会存进角色目录侧车文件（主插件不注入，仅再导出时带回）。',
            '角色库目录：$DSH_HOME/personas/<id>/{persona.yml, SOUL.md, USER.md}。',
        ].join('\n'),
        parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
                action: { type: 'string', enum: ['export', 'import'], description: '要执行的动作。' },
                id: { type: 'string', description: 'export：要导出的角色 id（省略 = 当前角色）。' },
                all: { type: 'boolean', description: 'export：true = 导出角色库里的全部角色。' },
                format: { type: 'string', enum: ['json', 'png'], description: 'export：角色卡格式（默认 json）。' },
                path: { type: 'string', description: 'export：输出文件或目录；import：要导入的角色卡路径。' },
                cover: { type: 'string', description: 'export format=png：封面 PNG 路径。' },
            },
            required: ['action'],
        },
        run: (args) => {
            const action = String(args.action ?? '');
            if (action === 'export') {
                const result = exportCardToFile({
                    id: typeof args.id === 'string' ? args.id : undefined,
                    all: args.all === true,
                    format: typeof args.format === 'string' ? args.format : 'json',
                    outPath: typeof args.path === 'string' ? args.path : undefined,
                    coverPath: typeof args.cover === 'string' ? args.cover : undefined,
                });
                const lines = [
                    '已导出 ' + result.names.length + ' 个角色 → ' + result.path + '（' + formatBytes(result.bytes) + '，' + result.format + '）',
                    ...result.names.map((name) => '- ' + name),
                ];
                if (result.skipped.length > 0) {
                    lines.push('跳过 ' + result.skipped.length + ' 个：' + result.skipped.map((entry) => entry.name + '（' + entry.code + '）').join('、'));
                }
                lines.push(result.format === 'png'
                    ? '这是一张 PNG 角色卡：封面像素数据未改动，角色卡数据在 iTXt 块里；persona-select 可直接导入。'
                    : '这是 persona-select 可导入的 JSON 角色卡。');
                return lines.join('\n');
            }
            if (action === 'import') {
                const path = typeof args.path === 'string' ? args.path.trim() : '';
                if (path === '') throw new Error('import 需要 path（要导入的 .json / .png 角色卡路径）');
                const result = importCardFromFile(path);
                const lines = ['已从 ' + result.path + ' 导入 ' + result.imported.length + ' 个角色（共 ' + result.total + ' 条）：'];
                if (result.imported.length === 0) lines.push('- （没有可导入的条目）');
                for (const entry of result.imported) {
                    lines.push('- + ' + entry.id + ' — ' + entry.name + (entry.hasHistory ? '（带历史对话，已存侧车文件）' : ''));
                }
                if (result.skipped.length > 0) {
                    lines.push('跳过 ' + result.skipped.length + ' 条：' + result.skipped.map((entry) => '第 ' + (entry.index + 1) + ' 条（' + entry.code + '）').join('、'));
                }
                lines.push('新角色默认不被设为当前角色；用 persona action=use 或设置页切换。角色改动对新会话生效。');
                return lines.join('\n');
            }
            throw new Error('未知 action: ' + action + '（可选 export / import）');
        },
    });
}

/* ────────────────────────────── 面板 HTTP 路由 ────────────────────────────── */
function sendJson(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
}
async function readBody(req, limitBytes) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > limitBytes) throw new CardError('请求体过大（上限 ' + formatBytes(limitBytes) + '）', 'BODY_TOO_LARGE');
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}
async function readJsonBody(req, limitBytes) {
    const raw = (await readBody(req, limitBytes)).toString('utf8').trim();
    return raw === '' ? {} : JSON.parse(raw);
}

const MAX_CARD_BODY = 34 * 1024 * 1024;
const MAX_JSON_BODY = 1024 * 1024;

export function registerRoutes(webServer, ctx) {
    const route = (method, path, handler) => {
        ctx.effect(() => webServer.register({
            kind: 'exact',
            path: ROUTE_PREFIX + path,
            handler: (req, res) => {
                void (async () => {
                    try {
                        if (req.method !== method) {
                            sendJson(res, 405, { ok: false, error: '只支持 ' + method });
                            return;
                        }
                        await handler(req, res);
                    }
                    catch (error) {
                        sendJson(res, Number.isInteger(error?.status) ? error.status : 400, {
                            ok: false,
                            error: String(error?.message ?? error),
                            code: typeof error?.code === 'string' ? error.code : undefined,
                        });
                    }
                })();
            },
        }), 'persona-memory-io: route ' + method + ' ' + path);
    };

    route('GET', '/api/state', (_req, res) => {
        sendJson(res, 200, { ok: true, state: personasState() });
    });

    route('POST', '/api/export', async (req, res) => {
        const payload = await readJsonBody(req, MAX_JSON_BODY);
        const result = exportJsonCard({
            id: typeof payload.id === 'string' ? payload.id : undefined,
            all: payload.all === true,
        });
        sendJson(res, 200, { ok: true, ...result });
    });

    route('POST', '/api/export/png', async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://x');
        const id = url.searchParams.get('id') ?? '';
        const all = url.searchParams.get('all') === '1' || url.searchParams.get('all') === 'true';
        const cover = await readBody(req, MAX_CARD_BODY);
        const result = exportPngCard({ id, all, coverBytes: cover });
        res.writeHead(200, {
            'Content-Type': 'image/png',
            'Cache-Control': 'no-store',
            'Content-Length': result.bytes.length,
            'Content-Disposition': 'attachment; filename="' + encodeURIComponent(result.filename) + '"',
        });
        res.end(result.bytes);
    });

    route('POST', '/api/import', async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://x');
        const fileName = url.searchParams.get('filename') ?? '';
        const bytes = await readBody(req, MAX_CARD_BODY);
        const result = importCardFile({ fileName, bytes });
        sendJson(res, 200, { ok: true, result });
    });
}

/* ────────────────────────────── 主入口 ────────────────────────────── */
export function apply(ctx) {
    /**
     * 工具注册同样要防启动期竞态：loader 并行启动 entry，本插件可能早于
     * `tools` 服务就绪。这里先试 `ctx.get`（已就绪 / 测试里的假 ctx 走这条），
     * 拿不到再作用域 inject 等它 —— 否则工具会被静默漏注册。
     */
    const attachTools = (scope) => {
        const tools = scope.get('tools');
        if (tools === undefined) return;
        scope.effect(() => tools.register(personaIoTool()), 'persona-memory-io: persona_io tool');
    };
    if (typeof ctx.get === 'function' && ctx.get('tools') !== undefined) {
        attachTools(ctx);
    }
    else if (typeof ctx.inject === 'function') {
        ctx.inject(['tools'], attachTools);
    }
    // webServer 可能晚于本插件就绪（启动期竞态），用作用域 inject 等它。
    const attachRoutes = (scope) => {
        const webServer = scope.get('webServer');
        if (webServer === undefined) return;
        registerRoutes(webServer, scope);
    };
    if (typeof ctx.get === 'function' && ctx.get('webServer') !== undefined) {
        attachRoutes(ctx);
    }
    else if (typeof ctx.inject === 'function') {
        ctx.inject(['webServer'], attachRoutes);
    }
    // 角色卡页签的显示不依赖 webServer：只要主插件提供了 personaMemory 服务，
    // IO 组件在场就登记页签；组件卸载时由作用域 effect 回收。主插件可能晚于本组件
    // 启动，所以同样先 get，拿不到再用作用域 inject 等服务出现。
    const attachCardPage = (scope) => {
        const service = scope.get('personaMemory');
        if (typeof service?.registerCardPage !== 'function') return;
        scope.effect(() => service.registerCardPage(), 'persona-memory-io: card page');
    };
    if (typeof ctx.get === 'function' && ctx.get('personaMemory') !== undefined) {
        attachCardPage(ctx);
    }
    else if (typeof ctx.inject === 'function') {
        ctx.inject(['personaMemory'], attachCardPage);
    }
    ctx.logger?.info?.('[dsh-persona-memory-io] 就绪：角色库 ' + personasDir() + '，默认导出目录 ' + cardsDir() + '（' + scanPersonas().length + ' 个角色）');
}
