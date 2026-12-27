/**
 * 决定性验证：真实插件 + 真实宿主渲染器 + **用户真实的记忆/角色文件**。
 *
 * 前面的测试都用临时 DSH_HOME 造假数据。这个脚本直接读用户真实的
 * $DSH_HOME/memory/JOURNAL.jsonl（含真出问题的 `{{变量}}`）、FACT.md、personas/，
 * 走真实的 cordis + 真实的 @deepseek-ai/dsh-system-prompt 全会话组装链。
 *
 * 这是「修复到底有没有效」的最终判据 —— 因为它用的就是让用户崩溃的那份数据。
 *
 * 跑法：
 *   ELECTRON_RUN_AS_NODE=1 "<Harness.exe>" test/real-data.test.mjs
 */
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveHostModules, resolveRealHome } from './_host-paths.mjs';

/** 仓库源码入口：从本测试文件自身位置推导，别写死绝对路径（插件搬过家）。 */
const REPO_ENTRY = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'index.js')).href;

// 宿主包目录跨平台探测；asar 与裸盘符路径统一走 pathToFileURL。
const HOST = resolveHostModules();

/* 用真实数据的**副本**跑，但写操作落在临时 DSH_HOME。
 *
 * 早先这里直接指向真实的 `$DSH_HOME`，结果插件把快照写进了真实的
 * `memory/snapshots/`（`real-root.json` 等）—— 测试不该污染用户数据目录。
 * 现在把真实记忆/角色**拷进临时 home**：既保留「用真实数据验证」的价值，
 * 又保证零写入真实目录。 */
const REAL_HOME = resolveRealHome();
const home = mkdtempSync(join(tmpdir(), 'persona-memory-real-'));
process.env.DSH_HOME = home;

for (const rel of ['memory', 'personas']) {
    const src = join(REAL_HOME, rel);
    if (existsSync(src)) cpSync(src, join(home, rel), { recursive: true });
}
mkdirSync(join(home, 'memory'), { recursive: true });

const journalPath = join(home, 'memory', 'JOURNAL.jsonl');
const factPath = join(home, 'memory', 'FACT.md');

/* 先确认（拷贝来的）真实数据规模 —— 0.2.0 起日志不再注入，这里主要看日志确实存在。 */
const journalRaw = existsSync(journalPath) ? readFileSync(journalPath, 'utf8') : '';
console.log(`  · 真实 journal：${journalRaw.split(/\r?\n/).filter((l) => l.trim()).length} 条（0.2.0 起正文不注入，只在契约里留指针）`);
if (existsSync(factPath)) {
    console.log(`  · 真实 FACT.md 含 {{…}}：${readFileSync(factPath, 'utf8').includes('{{') ? '是' : '否'}`);
}

const { Context } = await import(pathToFileURL(join(HOST, 'cordis', 'lib', 'index.js')).href);
const SystemPrompt = (await import(pathToFileURL(join(HOST, 'dsh-system-prompt', 'lib', 'index.js')).href)).default;
const { renderPrompt, renderContextSnapshot } = await import(pathToFileURL(join(HOST, 'dsh-system-prompt', 'lib', 'index.js')).href);

const entry = process.env.PERSONA_MEMORY_ENTRY ?? REPO_ENTRY;
const personaMemory = await import(entry);
console.log(`  · 被测插件：${entry}`);

const ctx = new Context();
ctx.provide('tools', { register() { return () => { }; } });
/* DSH 0.4.0-rc.1 起 SystemPrompt 依赖 sessionProjections；给最小替身，assemble 仍走真实路径。 */
ctx.provide('sessionProjections', {
    register(definition) {
        const initial = typeof definition.init === 'function' ? definition.init() : {};
        return { stateOf: () => initial };
    },
});
const pf = ctx.plugin(SystemPrompt, {
    personaPrefix: 'You are a coding agent powered by the {{model}} model.',
    personaSuffix: 'Your working directory is {{cwd}}.',
});
await pf.await();
const systemPrompt = ctx.get('systemPrompt');
systemPrompt.variable('cwd', () => 'D:\\test1');
systemPrompt.variable('model', () => 'deepseek-v4.1-flash');

const mf = ctx.plugin(personaMemory, {});
await mf.await();
assert.equal(mf.state, 2, '插件 fiber 应 ACTIVE');

/* ── 用真实 cwd 组装（D:\test1 是用户真实工作目录） ── */
const renderFor = async (agent) => {
    const assembly = await systemPrompt.assemble({ agent });
    return { prompt: renderPrompt(assembly), context: renderContextSnapshot(assembly) };
};
const rootAgent = { id: 'real-root', session: { header: { cwd: 'D:\\test1' }, events: [{ type: 'user/message' }] } };
const childAgent = { id: 'real-child', session: { header: { cwd: 'D:\\test1', origin: 'subagent' }, events: [{ type: 'user/message' }] } };

let root;
await assert.doesNotReject(async () => { root = await renderFor(rootAgent); },
    '★ 用真实记忆数据 + 真实宿主渲染器，主会话组装必须不抛错（这就是用户崩溃的那条路径）');
/* 0.12.0：角色与记忆走 runtime-context，system prompt 里不该再有它们。 */
const rootText = root.context;
assert.ok(!root.prompt.includes('<soul '), '角色不应再进 system prompt（0.12.0 改走运行时上下文）');
assert.ok(!root.prompt.includes('### 全局记忆'), '记忆不应再进 system prompt');

console.log('  · 主会话渲染成功：system=%d，上下文快照=%d', root.prompt.length, rootText.length);
/* ★ 0.2.0 核心断言：真实的几十条日志**一条都不该进**提示词。 */
assert.ok(!rootText.includes('<journal '), '不应再有 <journal> 段落');
const firstEntry = journalRaw.split(/\r?\n/).filter((l) => l.trim()).pop();
if (firstEntry !== undefined) {
    try {
        const parsed = JSON.parse(firstEntry);
        const probe = String(parsed.text ?? '').slice(0, 24);
        assert.ok(!rootText.includes(probe), `日志正文不应进入提示词（探测串：${probe}）`);
    } catch {
        /* 最后一行是坏数据，跳过探测 */
    }
}
/* 契约指针随真实日志条数变化：有日志说「正文未注入」，空日志说「目前为空」。 */
const journalCount = journalRaw.split(/\r?\n/).filter((l) => l.trim()).length;
assert.match(
    rootText,
    journalCount > 0 ? /正文未注入/ : /目前为空/,
    journalCount > 0
        ? '契约里应有「日志正文未注入 + 主动 search」的指针'
        : '空日志时契约应说明「目前为空」并引导 append',
);
/* 仍要验证 {{…}} 不会被插值炸掉：真实 FACT.md / SOUL.md 里有就断言。 */
const factRaw = existsSync(factPath) ? readFileSync(factPath, 'utf8') : '';
if (factRaw.includes('{{')) {
    assert.ok(rootText.includes('{{'), '真实 FACT.md 里的 {{…}} 应原样保留，而不是被插值/炸掉');
}

/* ── 子代理：只注入项目记忆 ── */
const child = await renderFor(childAgent);
const childText = child.context;
assert.ok(!childText.includes('<soul '), '子代理不应注入角色 SOUL');
assert.ok(!childText.includes('<user '), '子代理不应注入角色 USER');
assert.ok(!childText.includes('<journal '), '不应有 <journal> 段落');
assert.ok(!childText.includes('### 全局记忆'), '子代理不应注入全局记忆');
console.log('  · 子代理渲染成功，长度=%d（无角色/全局/日志）', childText.length);

await mf.dispose();
await pf.dispose();

/* 反向自检：真实快照目录里**不应**出现本测试的 id —— 证明隔离确实生效。 */
const realSnapshots = join(REAL_HOME, 'memory', 'snapshots');
for (const id of ['real-root', 'real-child']) {
    assert.ok(!existsSync(join(realSnapshots, `${id}.json`)),
        `测试污染了真实快照目录：${join(realSnapshots, `${id}.json`)} 不应存在`);
}
console.log('  · 真实 snapshots 目录未被写入（隔离生效）');

rmSync(home, { recursive: true, force: true });
console.log('✓ real-data.test.mjs 全部通过（真实记忆数据 + 真实宿主，无崩溃）');
