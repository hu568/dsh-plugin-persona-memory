/**
 * 回归测试：插件装配与面板 HTTP 路由（lib/index.js 的 registerRoutes / apply）。
 *
 * 用假 ctx + 假 webServer 把注册的路由原样收下来，再用假 req/res 真走一遍：
 * 注册清单跑偏（路径、method）或信封跑偏（ok/error/code）时，面板是静默白屏，
 * 所以这里连 Content-Type / 405 / 错误码一起钉住。
 *
 * 跑法：node test/routes.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BASE64_1X1_PNG, cleanup, makeChecker, makeTempHome, seedPersona } from './_helpers.mjs';

const home = makeTempHome('routes');
const plugin = await import('../lib/index.js');
const packLib = await import('../lib/pack.js');
const { check, finish } = makeChecker();

const personasDir = join(home, 'personas');
seedPersona(home, 'alice', {
    name: 'Alice',
    description: '简介',
    soul: '你是 Alice。\n',
    user: '用户档案',
    cardMeta: { sectionOrder: 'follow', historyLockedAt: 1700000000123 },
    historyText: '旧对话\n',
});
seedPersona(home, 'blank', { name: 'Blank Soul', soul: '   \n' });
writeFileSync(join(personasDir, '.active'), 'alice\n', 'utf8');

const ROUTE_PREFIX = plugin.ROUTE_PREFIX;

/** 假 ctx / 假 webServer：把 register() 的 spec 收进 Map。 */
function makeHarness({ withWebServer = true } = {}) {
    const routes = new Map();
    const tools = [];
    const logs = [];
    const injections = [];
    const effects = [];
    const webServer = {
        register(spec) {
            routes.set(spec.path, spec);
            return () => routes.delete(spec.path);
        },
    };
    const ctx = {
        get(name) {
            if (name === 'tools') return { register(tool) { tools.push(tool); return () => { }; } };
            if (name === 'webServer') return withWebServer ? webServer : undefined;
            return undefined;
        },
        effect(fn) {
            const dispose = fn();
            effects.push(dispose);
            return typeof dispose === 'function' ? dispose : () => { };
        },
        inject(names, fn) {
            injections.push({ names, fn });
            return () => { };
        },
        logger: { info(message) { logs.push(String(message)); } },
    };
    return { ctx, routes, tools, logs, injections, effects, webServer };
}

/** 按 HTTP 形状调用一条已注册路由；res 收集 writeHead / end。 */
function invoke(routes, path, { method = 'GET', url = path, body = undefined } = {}) {
    const spec = routes.get(path);
    if (spec === undefined) return Promise.reject(new Error('路由未注册：' + path));
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('handler 没有结束响应：' + path)), 5000);
        const req = {
            method,
            url,
            async *[Symbol.asyncIterator]() {
                if (body !== undefined) yield Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), 'utf8');
            },
        };
        const res = {
            status: 0,
            headers: {},
            body: undefined,
            writeHead(status, headers) {
                this.status = status;
                this.headers = headers ?? {};
                return this;
            },
            end(chunk) {
                this.body = chunk;
                clearTimeout(timer);
                let json;
                if (typeof chunk === 'string' || Buffer.isBuffer(chunk)) {
                    try {
                        json = JSON.parse(String(chunk));
                    }
                    catch {
                        json = undefined;
                    }
                }
                resolve({ status: this.status, headers: this.headers, body: chunk, json });
            },
        };
        spec.handler(req, res);
    });
}

/* ────────────────────────────── 装配 ────────────────────────────── */

await check('apply(ctx)：注册 persona_io 工具与四条面板路由（kind=exact、前缀一致）', () => {
    const harness = makeHarness();
    plugin.apply(harness.ctx);
    assert.equal(ROUTE_PREFIX, '/persona-memory-io');
    assert.equal(harness.tools.length, 1);
    assert.equal(harness.tools[0].name, 'persona_io');
    assert.deepEqual([...harness.routes.keys()].sort(), [
        ROUTE_PREFIX + '/api/export',
        ROUTE_PREFIX + '/api/export/png',
        ROUTE_PREFIX + '/api/import',
        ROUTE_PREFIX + '/api/state',
    ]);
    for (const [path, spec] of harness.routes) {
        assert.equal(spec.kind, 'exact', path + ' 必须是精确匹配路由');
        assert.equal(typeof spec.handler, 'function');
    }
    assert.equal(harness.logs.length, 1);
    assert.match(harness.logs[0], /^\[dsh-persona-memory-io\] 就绪：角色库 .*personas，默认导出目录 .*persona-cards（2 个角色）$/);
});

await check('apply(ctx)：webServer 未就绪时走 inject，正式 attach 后路由才出现', () => {
    const harness = makeHarness({ withWebServer: false });
    plugin.apply(harness.ctx);
    assert.deepEqual(harness.routes.size, 0, 'webServer 没就绪时不该假装注册');
    assert.equal(harness.tools.length, 1, '工具注册不依赖 webServer');
    // 没有 personaMemory 服务时，除了等 webServer 还要作用域 inject 等主插件服务；
    // 路由只归 webServer 那一项，角色卡页签登记归 personaMemory 那一项。
    const webServerInjection = harness.injections.find((entry) => entry.names.includes('webServer'));
    const cardPageInjection = harness.injections.find((entry) => entry.names.includes('personaMemory'));
    assert.ok(webServerInjection, '应作用域 inject 等 webServer');
    assert.ok(cardPageInjection, '主插件服务未就绪时应作用域 inject 等 personaMemory');
    // 宿主后来就绪：作用域 inject 回调里能拿到 webServer
    const lateWebServer = {
        register(spec) {
            harness.routes.set(spec.path, spec);
            return () => { };
        },
    };
    webServerInjection.fn({
        get: (name) => (name === 'webServer' ? lateWebServer : undefined),
        effect: (fn) => fn(),
    });
    assert.equal(harness.routes.size, 4);
});

await check('apply(ctx)：角色卡页签随 personaMemory 服务登记，并在作用域销毁时回收', () => {
    let pageRegistered = 0;
    let disposed = 0;
    const service = {
        registerCardPage() {
            pageRegistered += 1;
            return () => { disposed += 1; };
        },
    };
    const harness = makeHarness();
    harness.ctx.get = (name) => {
        if (name === 'tools') return { register() { return () => { }; } };
        if (name === 'webServer') return harness.webServer;
        if (name === 'personaMemory') return service;
        return undefined;
    };
    plugin.apply(harness.ctx);
    assert.equal(pageRegistered, 1, 'IO 组件加载后应登记角色卡页签');
    const disposer = harness.effects.find((fn) => typeof fn === 'function' && /card page/.test(String(fn)));
    // effect 回调返回的是服务给的清理函数；直接回收所有 effect 来模拟组件卸载。
    for (const dispose of harness.effects) { if (typeof dispose === 'function') dispose(); }
    assert.equal(disposed, 1, 'IO 组件卸载时应释放角色卡页签登记');
});

/* ────────────────────────────── GET /api/state ────────────────────────────── */

await check('GET /api/state：200 + JSON 信封 ok/state（含 active）', async () => {
    const { ctx, routes } = makeHarness();
    plugin.apply(ctx);
    const res = await invoke(routes, ROUTE_PREFIX + '/api/state');
    assert.equal(res.status, 200);
    assert.equal(res.headers['Content-Type'], 'application/json; charset=utf-8');
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.ok(Number.isInteger(res.headers['Content-Length']));
    assert.equal(res.json.ok, true);
    assert.equal(res.json.state.active, 'alice');
    assert.deepEqual(res.json.state.personas.map((persona) => [persona.id, persona.active]), [['alice', true], ['blank', false]]);
    assert.equal(res.json.state.personasDir, personasDir);
});

await check('method 不符：405 且不误执行 handler', async () => {
    const { ctx, routes } = makeHarness();
    plugin.apply(ctx);
    const res = await invoke(routes, ROUTE_PREFIX + '/api/state', { method: 'POST' });
    assert.equal(res.status, 405);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.error, '只支持 GET');
});

/* ────────────────────────────── POST /api/export ────────────────────────────── */

await check('POST /api/export：200 + filename/text/names', async () => {
    const { ctx, routes } = makeHarness();
    plugin.apply(ctx);
    const res = await invoke(routes, ROUTE_PREFIX + '/api/export', { method: 'POST', body: { id: 'alice' } });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.filename, 'Alice.persona.json');
    assert.deepEqual(res.json.names, ['Alice']);
    assert.deepEqual(res.json.skipped, []);
    const decoded = packLib.decodePayload(Buffer.from(res.json.text, 'utf8'));
    assert.equal(decoded.value.personas[0].name, 'Alice');
    assert.equal(decoded.value.personas[0].description, '简介');
});

await check('POST /api/export：空请求体按 {} 处理（= 当前角色）；all=true 导出全部', async () => {
    const { ctx, routes } = makeHarness();
    plugin.apply(ctx);
    const empty = await invoke(routes, ROUTE_PREFIX + '/api/export', { method: 'POST', body: undefined });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json.names, ['Alice']);
    const all = await invoke(routes, ROUTE_PREFIX + '/api/export', { method: 'POST', body: { all: true } });
    assert.deepEqual(all.json.names, ['Alice']);
    assert.deepEqual(all.json.skipped, [{ id: 'blank', name: 'Blank Soul', code: 'empty-soul' }]);
});

await check('POST /api/export：失败走 400 信封 { ok:false, error, code }', async () => {
    const { ctx, routes } = makeHarness();
    plugin.apply(ctx);
    const missing = await invoke(routes, ROUTE_PREFIX + '/api/export', { method: 'POST', body: { id: 'ghost' } });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.ok, false);
    assert.equal(missing.json.code, 'PERSONA_NOT_FOUND');
    assert.match(missing.json.error, /角色不存在/);
    const badJson = await invoke(routes, ROUTE_PREFIX + '/api/export', { method: 'POST', body: Buffer.from('{oops') });
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.ok, false, '坏 JSON 请求体也必须是 400 信封而不是崩连接');
});

/* ────────────────────────────── POST /api/export/png ────────────────────────────── */

await check('POST /api/export/png：封装成 image/png 附件，字节可解码回角色卡', async () => {
    const { ctx, routes } = makeHarness();
    plugin.apply(ctx);
    const cover = Buffer.from(BASE64_1X1_PNG, 'base64');
    const res = await invoke(routes, ROUTE_PREFIX + '/api/export/png', {
        method: 'POST',
        url: ROUTE_PREFIX + '/api/export/png?id=alice',
        body: cover,
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers['Content-Type'], 'image/png');
    assert.equal(res.headers['Content-Length'], res.body.length);
    assert.equal(res.headers['Content-Disposition'], 'attachment; filename="Alice.persona.png"');
    assert.ok(Buffer.isBuffer(res.body));
    const decoded = packLib.decodePayload(res.body);
    assert.equal(decoded.ok, true);
    assert.equal(decoded.value.personas[0].name, 'Alice');
});

await check('POST /api/export/png：封面不合法 → 400 COVER_NOT_PNG', async () => {
    const { ctx, routes } = makeHarness();
    plugin.apply(ctx);
    const res = await invoke(routes, ROUTE_PREFIX + '/api/export/png', {
        method: 'POST',
        url: ROUTE_PREFIX + '/api/export/png?id=alice',
        body: Buffer.from('不是 PNG', 'utf8'),
    });
    assert.equal(res.status, 400);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.code, 'COVER_NOT_PNG');
});

/* ────────────────────────────── POST /api/import ────────────────────────────── */

await check('POST /api/import：按 filename 参数导入，返回 result 明细', async () => {
    const { ctx, routes } = makeHarness();
    plugin.apply(ctx);
    const card = {
        format: 'dsh-persona-select/personas',
        version: 1,
        personas: [{ name: 'Erin', text: 'Erin 的正文', description: '路由导入' }],
    };
    const res = await invoke(routes, ROUTE_PREFIX + '/api/import', {
        method: 'POST',
        url: ROUTE_PREFIX + '/api/import?filename=erin.json',
        body: Buffer.from(JSON.stringify(card), 'utf8'),
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.result.total, 1);
    assert.deepEqual(res.json.result.imported.map((entry) => entry.name), ['Erin']);
    assert.equal(res.json.result.format, 'dsh-persona-select/personas');
    const metaPath = join(personasDir, 'erin', '.persona-card.json');
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    assert.equal(meta.source, 'card:erin.json', 'filename 参数应成为来源标记');
});

await check('POST /api/import：坏字节 → 400 带 code（PNG_NO_DATA / BAD_JSON / EMPTY_FILE）', async () => {
    const { ctx, routes } = makeHarness();
    plugin.apply(ctx);
    const png = await invoke(routes, ROUTE_PREFIX + '/api/import', { method: 'POST', body: Buffer.from(BASE64_1X1_PNG, 'base64') });
    assert.equal(png.status, 400);
    assert.equal(png.json.code, 'PNG_NO_DATA');
    const junk = await invoke(routes, ROUTE_PREFIX + '/api/import', { method: 'POST', body: Buffer.from('{oops') });
    assert.equal(junk.status, 400);
    assert.equal(junk.json.code, 'BAD_JSON');
    const empty = await invoke(routes, ROUTE_PREFIX + '/api/import', { method: 'POST', body: undefined });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.code, 'EMPTY_FILE');
});

cleanup(home);
finish('routes');
