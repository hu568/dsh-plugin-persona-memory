/**
 * 回归测试：面板数据面（lib/http.js）。
 *
 * 这些函数是客户端半唯一的数据来源，返回的形状一旦跑偏，设置页面板就白屏；
 * 所以这里钉住字段名与「一对一错」两个分支（ok 时给什么、错时抛什么）。
 *
 * 跑法：node test/http.test.mjs
 */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BASE64_1X1_PNG, cleanup, makeChecker, makeTempHome, seedPersona } from './_helpers.mjs';

const home = makeTempHome('http');
const http = await import('../lib/http.js');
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
seedPersona(home, 'bob', { name: 'Bob', soul: 'Bob 的正文。\n' });
seedPersona(home, 'blank', { name: 'Blank Soul', soul: '   \n' });
writeFileSync(join(personasDir, '.active'), 'bob\n', 'utf8');

const cardError = (code) => (error) => {
    assert.equal(error?.name, 'CardError', '应是 CardError，实际：' + (error?.name ?? typeof error));
    assert.equal(error?.code, code, '错误码应是 ' + code + '，实际 ' + JSON.stringify(error?.code));
    return true;
};

await check('personasState：列表带 active 标记、只有一个 active，并回两个目录', () => {
    const state = http.personasState();
    assert.equal(state.active, 'bob');
    assert.equal(state.personasDir, personasDir);
    assert.equal(state.cardsDir, join(home, 'persona-cards'));
    // 没有 .personas-order 时按角色名排（Alice / Blank Soul / Bob）
    assert.deepEqual(state.personas.map((persona) => persona.id), ['alice', 'blank', 'bob']);
    assert.deepEqual(state.personas.map((persona) => persona.active), [false, false, true]);
    assert.equal(state.personas.filter((persona) => persona.active).length, 1, '只能有一个 active');
    assert.deepEqual(state.personas[0], { id: 'alice', name: 'Alice', description: '简介', active: false });
});

await check('personasState：空角色库给空列表与空 active（面板要能画空态）', () => {
    const previous = process.env.DSH_HOME;
    const emptyHome = makeTempHome('http-empty');
    try {
        const state = http.personasState();
        assert.deepEqual(state.personas, []);
        assert.equal(state.active, '');
        assert.equal(state.personasDir, join(emptyHome, 'personas'));
    }
    finally {
        process.env.DSH_HOME = previous;
        cleanup(emptyHome);
    }
});

await check('exportJsonCard：返回 filename/text/names/skipped，text 可被 decodePayload 读回', () => {
    const result = http.exportJsonCard({ id: 'alice' });
    assert.equal(result.filename, 'Alice.persona.json');
    assert.deepEqual(result.names, ['Alice']);
    assert.deepEqual(result.skipped, []);
    assert.equal(typeof result.text, 'string');
    const decoded = packLib.decodePayload(Buffer.from(result.text, 'utf8'));
    assert.equal(decoded.ok, true);
    assert.equal(decoded.value.personas[0].name, 'Alice');
    assert.equal(decoded.value.personas[0].description, '简介');
    assert.equal(decoded.value.personas[0].user, '用户档案');
});

await check('exportJsonCard：省略 id = 当前角色；all=true = 全部（空正文跳过）', () => {
    const active = http.exportJsonCard({});
    assert.deepEqual(active.names, ['Bob'], '当前角色是 bob');
    const all = http.exportJsonCard({ all: true });
    assert.deepEqual(all.names, ['Alice', 'Bob']);
    assert.equal(all.filename, 'persona-pack.persona.json');
    assert.deepEqual(all.skipped, [{ id: 'blank', name: 'Blank Soul', code: 'empty-soul' }]);
});

await check('exportJsonCard：错误与 io 层一致（PERSONA_NOT_FOUND / EMPTY_SOUL）', () => {
    assert.throws(() => http.exportJsonCard({ id: 'ghost' }), cardError('PERSONA_NOT_FOUND'));
    assert.throws(() => http.exportJsonCard({ id: 'blank' }), cardError('EMPTY_SOUL'));
});

await check('exportPngCard：返回 PNG 字节（Buffer），封面像素不变', () => {
    const cover = Buffer.from(BASE64_1X1_PNG, 'base64');
    const result = http.exportPngCard({ id: 'bob', coverBytes: cover });
    assert.equal(result.filename, 'Bob.persona.png');
    assert.ok(Buffer.isBuffer(result.bytes));
    assert.equal(result.bytes.subarray(0, 8).toString('latin1'), cover.subarray(0, 8).toString('latin1'));
    assert.deepEqual(result.names, ['Bob']);
    const decoded = packLib.decodePayload(result.bytes);
    assert.equal(decoded.ok, true);
    assert.equal(decoded.value.personas[0].name, 'Bob');
});

await check('exportPngCard：没给封面 → COVER_REQUIRED（面板要提示用户选封面）', () => {
    assert.throws(() => http.exportPngCard({ id: 'bob' }), cardError('COVER_REQUIRED'));
});

await check('importCardFile：字节进、逐条结果出，导入后 state 角色数增加', () => {
    const before = http.personasState().personas.length;
    const bytes = Buffer.from(JSON.stringify({
        format: 'dsh-persona-select/personas',
        version: 1,
        personas: [{ name: 'Dave', text: 'Dave 的正文', description: '面板导入' }],
    }), 'utf8');
    const result = http.importCardFile({ fileName: 'panel.json', bytes });
    assert.equal(result.total, 1);
    assert.deepEqual(result.imported.map((entry) => entry.name), ['Dave']);
    const after = http.personasState().personas;
    assert.equal(after.length, before + 1);
    assert.ok(after.some((persona) => persona.name === 'Dave'));
});

await check('importCardFile：空字节 → EMPTY_FILE；坏 PNG → PNG_NO_DATA', () => {
    assert.throws(() => http.importCardFile({ bytes: Buffer.alloc(0) }), cardError('EMPTY_FILE'));
    assert.throws(() => http.importCardFile({ bytes: Buffer.from([1, 2, 3]) }), cardError('BAD_JSON'));
});

cleanup(home);
finish('http');
