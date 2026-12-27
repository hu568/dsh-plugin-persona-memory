/**
 * 回归测试：persona_io 工具（lib/index.js 的工具壳）。
 *
 * 工具是模型唯一的入口：它的文本输出就是模型「看到的真相」。这里钉住
 * 输出里的路径、角色名、跳过原因与「新角色不会被设为当前角色」的提示，
 * 以及 action 校验失败时的报错文本。
 *
 * 跑法：node test/tool.test.mjs
 */
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BASE64_1X1_PNG, cleanup, makeChecker, makeTempHome, seedPersona } from './_helpers.mjs';

const home = makeTempHome('tool');
const { personaIoTool } = await import('../lib/index.js');
const { check, finish } = makeChecker();

const work = join(home, 'work');
mkdirSync(work, { recursive: true });
seedPersona(home, 'alice', {
    name: 'Alice',
    description: '简介',
    soul: '你是 Alice。\n',
    user: '用户档案',
    cardMeta: { sectionOrder: 'follow', historyLockedAt: 1700000000123 },
    historyText: '旧对话\n',
});
seedPersona(home, 'bob', { name: 'Bob', soul: 'Bob 的正文。\n' });
seedPersona(home, 'blank', { name: 'Blank Soul', soul: '   \n' });
writeFileSync(join(home, 'personas', '.active'), 'alice\n', 'utf8');

await check('persona_io：名字 / 参数表 / 输出 schema 与契约一致', () => {
    const tool = personaIoTool();
    assert.equal(tool.name, 'persona_io');
    assert.match(tool.description, /action=export/);
    assert.match(tool.description, /action=import/);
    assert.deepEqual(tool.parameters.required, ['action']);
    assert.deepEqual(tool.parameters.properties.action.enum, ['export', 'import']);
    assert.deepEqual(tool.parameters.properties.format.enum, ['json', 'png']);
    assert.equal(tool.parameters.additionalProperties, false);
    assert.deepEqual(tool.output.schema.required, ['text']);
    assert.deepEqual(tool.output.render({}, { text: '嗨' }), [{ type: 'text', text: '嗨' }]);
    assert.deepEqual(tool.output.render({}, {}), [{ type: 'text', text: '' }], '缺 text 时渲染空串而不是崩');
});

await check('execute(export)：文本含输出路径、角色名与格式说明', async () => {
    const tool = personaIoTool();
    const result = await tool.execute({ action: 'export', id: 'alice' });
    assert.equal(typeof result.text, 'string');
    const lines = result.text.split('\n');
    assert.match(lines[0], /^已导出 1 个角色 → .*Alice\.persona\.json（.+，json）$/);
    assert.ok(lines[0].includes(join(home, 'persona-cards')), '默认落 $DSH_HOME/persona-cards：' + lines[0]);
    assert.equal(lines[1], '- Alice');
    assert.equal(lines.at(-1), '这是 persona-select 可导入的 JSON 角色卡。');
});

await check('execute(export)：all=true 导出全部并打印跳过原因', async () => {
    const tool = personaIoTool();
    const result = await tool.execute({ action: 'export', all: true, path: join(work, 'pack.json') });
    assert.match(result.text, /^已导出 2 个角色 → .*pack\.json/);
    assert.match(result.text, /- Alice\n- Bob/);
    assert.match(result.text, /跳过 1 个：Blank Soul（empty-soul）/);
});

await check('execute(export, format=png)：文本提示 PNG 卡片的像素不变', async () => {
    const tool = personaIoTool();
    const coverPath = join(work, 'cover.png');
    writeFileSync(coverPath, Buffer.from(BASE64_1X1_PNG, 'base64'));
    const result = await tool.execute({ action: 'export', id: 'bob', format: 'png', cover: coverPath, path: work });
    assert.match(result.text, /Bob\.persona\.png/, 'outPath 是目录时应拼默认文件名');
    assert.match(result.text, /，png）/);
    assert.match(result.text, /封面像素数据未改动，角色卡数据在 iTXt 块里；persona-select 可直接导入/);
});

await check('execute(export)：错误直传（角色不存在 / 空正文 / PNG 缺封面）', async () => {
    const tool = personaIoTool();
    await assert.rejects(() => tool.execute({ action: 'export', id: 'ghost' }), /角色不存在/);
    await assert.rejects(() => tool.execute({ action: 'export', id: 'blank' }), /没有可导出的角色正文/);
    await assert.rejects(() => tool.execute({ action: 'export', id: 'bob', format: 'png' }), /封面/);
});

await check('execute(import)：文本含来源路径、导入条目与后续提示', async () => {
    const tool = personaIoTool();
    const exported = await tool.execute({ action: 'export', id: 'bob', path: join(work, 'bob.json') });
    const exportedPath = /→ (.+?)（/.exec(exported.text)[1];
    const result = await tool.execute({ action: 'import', path: exportedPath });
    const lines = result.text.split('\n');
    assert.match(lines[0], /^已从 .*bob\.json 导入 1 个角色（共 1 条）：$/);
    assert.match(lines[1], /^- \+ bob-2 — Bob$/, '同名角色应加 -2 且正文没历史就不带提示：' + lines[1]);
    assert.equal(lines.at(-1), '新角色默认不被设为当前角色；用 persona action=use 或设置页切换。角色改动对新会话生效。');
});

await check('execute(import)：带历史对话的卡片在输出里标注', async () => {
    const tool = personaIoTool();
    const exported = await tool.execute({ action: 'export', id: 'alice', path: join(work, 'alice.json') });
    const exportedPath = /→ (.+?)（/.exec(exported.text)[1];
    const result = await tool.execute({ action: 'import', path: exportedPath });
    assert.match(result.text, /\+ alice-2 — Alice（带历史对话，已存侧车文件）/);
});

await check('execute(import)：坏条目在输出里逐个列序号与原因', async () => {
    const tool = personaIoTool();
    const badPath = join(work, 'mixed.json');
    writeFileSync(badPath, JSON.stringify([
        { name: '', text: 'x' },
        { name: 'Good', text: '正文' },
        { name: 'NoText', text: '' },
    ]), 'utf8');
    const result = await tool.execute({ action: 'import', path: badPath });
    assert.match(result.text, /导入 1 个角色（共 3 条）/);
    assert.match(result.text, /跳过 2 条：第 1 条（empty-name）、第 3 条（empty-text）/);
});

await check('execute：未知 action / 缺 path 的报错文本可读', async () => {
    const tool = personaIoTool();
    await assert.rejects(() => tool.execute({ action: 'bogus' }), /未知 action: bogus（可选 export \/ import）/);
    await assert.rejects(() => tool.execute({}), /未知 action: /, '空 action 也走未知分支');
    await assert.rejects(() => tool.execute({ action: 'import' }), /import 需要 path/);
    await assert.rejects(() => tool.execute({ action: 'import', path: '   ' }), /import 需要 path/);
    await assert.rejects(() => tool.execute({ action: 'import', path: join(work, 'missing.json') }), /导入文件不存在/);
});

await check('execute：args 为空（undefined）也不崩，走未知 action', async () => {
    const tool = personaIoTool();
    await assert.rejects(() => tool.execute(undefined), /未知 action/);
});

cleanup(home);
finish('tool');
