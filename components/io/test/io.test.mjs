/**
 * 回归测试：导出/导入编排（lib/io.js）。
 *
 * 钉住三件事：
 *   1. 导出：json / png 两种形态、默认落 $DSH_HOME/persona-cards、outPath 是目录时拼默认名、
 *      封面缺失/不是 PNG/结构不全分别报 COVER_REQUIRED / COVER_NOT_PNG / COVER_BROKEN、
 *      空正文角色 EMPTY_SOUL；
 *   2. 导入：persona-select 风格包（含 history 与扩展字段）逐条落盘、坏条目逐条 skipped、
 *      导入永远是**新角色**（绝不覆盖同名角色）；
 *   3. 往返：导出 → 导入 → 再导出，description / user / history 一个字段都不丢。
 *
 * 跑法：node test/io.test.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    BASE64_1X1_PNG,
    cleanup,
    findChunk,
    makeChecker,
    makePng,
    makeTempHome,
    pngChunk,
    PNG_SIG,
    seedPersona,
    tamper,
} from './_helpers.mjs';

const home = makeTempHome('io');
const io = await import('../lib/io.js');
const packLib = await import('../lib/pack.js');
const personasLib = await import('../lib/personas.js');
const { check, finish } = makeChecker();

const personasDir = join(home, 'personas');
const cardsDir = join(home, 'persona-cards');
const work = join(home, 'work');
mkdirSync(work, { recursive: true });

/* ── 夹具：三个角色（一个有历史与扩展字段，一个普通，一个空正文） ── */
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
writeFileSync(join(personasDir, '.active'), 'alice\n', 'utf8');

/** 断言抛的是带指定 code 的 CardError。 */
const cardError = (code) => (error) => {
    assert.equal(error?.name, 'CardError', ' 应是 CardError，实际：' + (error?.name ?? typeof error));
    assert.equal(error?.code, code, '错误码应是 ' + code + '，实际 ' + JSON.stringify(error?.code) + '（' + error?.message + '）');
    return true;
};

/* ────────────────────────────── 导出：JSON ────────────────────────────── */

await check('exportCardToFile(json)：默认落到 $DSH_HOME/persona-cards，扩展字段与历史齐全', () => {
    const out = io.exportCardToFile({ id: 'alice' });
    assert.equal(out.format, 'json');
    assert.equal(out.filename, 'Alice.persona.json');
    assert.deepEqual(out.names, ['Alice']);
    assert.deepEqual(out.skipped, []);
    assert.ok(out.path.startsWith(cardsDir), '默认导出目录应在 ' + cardsDir + '，实际 ' + out.path);
    assert.equal(statSync(out.path).size, out.bytes);
    const parsed = JSON.parse(readFileSync(out.path, 'utf8'));
    assert.equal(parsed.format, 'dsh-persona-select/personas');
    assert.equal(parsed.version, 1);
    assert.equal(parsed.count, 1);
    assert.deepEqual(parsed.personas[0], {
        name: 'Alice',
        text: '你是 Alice。',
        sectionOrder: 'follow',
        history: { text: '旧对话', lockedAt: 1700000000123 },
        description: '简介',
        user: '用户档案',
    });
});

await check('exportCardToFile(json)：id 省略 = 当前角色（.active）', () => {
    const out = io.exportCardToFile({});
    assert.deepEqual(out.names, ['Alice']);
    assert.equal(out.filename, 'Alice.persona.json');
});

await check('exportCardToFile(all=true)：导出全部有正文的角色，空正文逐条 skipped', () => {
    const out = io.exportCardToFile({ all: true });
    assert.deepEqual(out.names, ['Alice', 'Bob']);
    assert.equal(out.filename, 'persona-pack.persona.json');
    assert.deepEqual(out.skipped, [{ id: 'blank', name: 'Blank Soul', code: 'empty-soul' }]);
    const parsed = JSON.parse(readFileSync(out.path, 'utf8'));
    assert.equal(parsed.count, 2);
    assert.deepEqual(parsed.personas.map((card) => card.name), ['Alice', 'Bob']);
});

await check('exportCardToFile：指定角色不存在 → PERSONA_NOT_FOUND', () => {
    assert.throws(() => io.exportCardToFile({ id: 'ghost' }), cardError('PERSONA_NOT_FOUND'));
});

await check('exportCardToFile：只有一个空正文角色（含 all）→ EMPTY_SOUL', () => {
    assert.throws(() => io.exportCardToFile({ id: 'blank' }), cardError('EMPTY_SOUL'));
    const previous = process.env.DSH_HOME;
    const onlyBlank = makeTempHome('io-blank');
    try {
        seedPersona(onlyBlank, 'blank', { name: 'Blank', soul: ' \n' });
        assert.throws(() => io.exportCardToFile({ all: true }), cardError('EMPTY_SOUL'));
    }
    finally {
        process.env.DSH_HOME = previous;
        cleanup(onlyBlank);
    }
});

await check('exportCardToFile：空角色库 → EMPTY_LIBRARY', () => {
    const previous = process.env.DSH_HOME;
    const emptyHome = makeTempHome('io-empty');
    try {
        assert.throws(() => io.exportCardToFile({}), cardError('EMPTY_LIBRARY'));
        assert.throws(() => io.exportCardToFile({ all: true }), cardError('EMPTY_LIBRARY'));
    }
    finally {
        process.env.DSH_HOME = previous;
        cleanup(emptyHome);
    }
});

/* ────────────────────────────── 导出：PNG ────────────────────────────── */

await check('exportCardToFile(png)：用真实 1x1 PNG 当封面，像素块不变、能读回', () => {
    const coverPath = join(work, 'cover.png');
    const cover = Buffer.from(BASE64_1X1_PNG, 'base64');
    writeFileSync(coverPath, cover);
    const out = io.exportCardToFile({ id: 'alice', format: 'png', coverPath });
    assert.equal(out.format, 'png');
    assert.equal(out.filename, 'Alice.persona.png');
    const bytes = readFileSync(out.path);
    const decoded = packLib.decodePayload(bytes);
    assert.equal(decoded.ok, true, '导出实物应能被 decodePayload 读回：' + JSON.stringify(decoded));
    assert.equal(decoded.value.personas[0].name, 'Alice');
    assert.equal(decoded.value.personas[0].description, '简介');
    // 封面像素块逐字节不变
    for (const type of ['IHDR', 'IDAT', 'IEND']) {
        const packedChunk = findChunk(bytes, type);
        const coverChunk = findChunk(cover, type);
        assert.deepEqual(
            Buffer.from(bytes.subarray(packedChunk.at, packedChunk.end)),
            Buffer.from(cover.subarray(coverChunk.at, coverChunk.end)),
            type + ' 必须与封面逐字节相同',
        );
    }
    assert.equal(findChunk(bytes, 'iTXt').keyword, 'dsh-persona-select');
});

await check('exportCardToFile(png)：缺封面 COVER_REQUIRED，非 PNG COVER_NOT_PNG，缺 IHDR COVER_BROKEN', () => {
    assert.throws(() => io.exportCardToFile({ id: 'alice', format: 'png' }), cardError('COVER_REQUIRED'));
    assert.throws(() => io.exportCardToFile({ id: 'alice', format: 'png', coverPath: '   ' }), cardError('COVER_REQUIRED'));
    const textPath = join(work, 'not-a-png.txt');
    writeFileSync(textPath, '这是文本不是 PNG', 'utf8');
    assert.throws(() => io.exportCardToFile({ id: 'alice', format: 'png', coverPath: textPath }), cardError('COVER_NOT_PNG'));
    const noIhdrPath = join(work, 'no-ihdr.png');
    writeFileSync(noIhdrPath, Buffer.concat([PNG_SIG, pngChunk('IDAT', Buffer.from([1, 2, 3])), pngChunk('IEND', Buffer.alloc(0))]));
    assert.throws(() => io.exportCardToFile({ id: 'alice', format: 'png', coverPath: noIhdrPath }), cardError('COVER_BROKEN'));
    assert.throws(() => io.exportCardToFile({ id: 'alice', format: 'png', coverPath: join(work, 'missing.png') }), cardError('READ_FAILED'));
});

/* ────────────────────────────── 落盘路径 ────────────────────────────── */

await check('exportCardToFile：outPath 是已存在的目录 → 拼默认文件名', () => {
    const out = io.exportCardToFile({ id: 'bob', outPath: work });
    assert.equal(out.path, join(work, 'Bob.persona.json'));
    assert.ok(existsSync(out.path));
});

await check('exportCardToFile：outPath 是文件路径（父目录不存在）→ 原样使用并建目录', () => {
    const target = join(work, 'deep', 'nested', 'my-card.json');
    const out = io.exportCardToFile({ id: 'bob', outPath: target });
    assert.equal(out.path, target);
    assert.ok(existsSync(target));
    assert.equal(JSON.parse(readFileSync(target, 'utf8')).count, 1);
});

await check('exportCardToFile：文件名里的非法字符被折叠（不炸路径）', () => {
    seedPersona(home, 'slashy', { name: 'A/B:C', soul: 'S\n' });
    const out = io.exportCardToFile({ id: 'slashy', outPath: work });
    assert.equal(out.filename, 'A_B_C.persona.json');
    assert.ok(existsSync(out.path));
});

/* ────────────────────────────── 导入 ────────────────────────────── */

await check('importCardBytes：persona-select 风格包（history + 扩展字段）逐条建新角色', () => {
    const before = personasLib.scanPersonas().length;
    const external = {
        format: 'dsh-persona-select/personas',
        version: 1,
        exportedAt: new Date().toISOString(),
        personas: [
            {
                name: 'Carl',
                text: 'Carl 的正文',
                sectionOrder: 'follow',
                history: { text: 'Carl 旧对话', lockedAt: 1700000001000 },
                description: '外部简介',
                user: '外部用户档案',
            },
        ],
    };
    const result = io.importCardBytes({ fileName: 'external.json', bytes: Buffer.from(JSON.stringify(external), 'utf8') });
    assert.equal(result.total, 1);
    assert.deepEqual(result.imported, [{ id: 'carl', name: 'Carl', hasHistory: true }]);
    assert.deepEqual(result.skipped, []);
    assert.equal(result.format, 'dsh-persona-select/personas');
    assert.equal(result.version, 1);
    assert.equal(personasLib.scanPersonas().length, before + 1, '角色数应 +1');
    assert.deepEqual(personasLib.readPersonaCard('carl'), {
        id: 'carl',
        name: 'Carl',
        description: '外部简介',
        soul: 'Carl 的正文',
        user: '外部用户档案',
        sectionOrder: 'follow',
        history: { text: 'Carl 旧对话', lockedAt: 1700000001000 },
    });
    // 来源标记落到侧车
    const meta = JSON.parse(readFileSync(join(personasDir, 'carl', '.persona-card.json'), 'utf8'));
    assert.equal(meta.source, 'card:external.json');
});

await check('importCardBytes：空 name / 空 text 逐条 skipped，好条目照常导入', () => {
    const result = io.importCardBytes({
        bytes: Buffer.from(JSON.stringify([
            { name: '', text: '有正文但没名' },
            { name: 'NoText', text: '   ' },
            { name: '  ', text: '  ' },
            { name: 'Good', text: '好条目正文' },
        ]), 'utf8'),
    });
    assert.equal(result.total, 4);
    assert.deepEqual(result.skipped, [
        { index: 0, name: '', code: 'empty-name' },
        { index: 1, name: 'NoText', code: 'empty-text' },
        { index: 2, name: '', code: 'empty-name' },
    ]);
    assert.deepEqual(result.imported.map((entry) => entry.id), ['good']);
    assert.equal(result.format, null, '裸数组没有 format');
    assert.equal(result.version, null);
});

await check('importCardBytes：裸数组 / 单条对象 都能导入', () => {
    const array = io.importCardBytes({ bytes: Buffer.from(JSON.stringify([{ name: 'Arr', text: '数组正文' }]), 'utf8') });
    assert.deepEqual(array.imported.map((entry) => entry.name), ['Arr']);
    const single = io.importCardBytes({ bytes: Buffer.from(JSON.stringify({ name: 'Solo', text: '单条正文' }), 'utf8') });
    assert.deepEqual(single.total, 1);
    assert.deepEqual(single.imported.map((entry) => entry.name), ['Solo']);
});

await check('importCardBytes：同名角色绝不覆盖，原角色文件保持原样', () => {
    const aliceSoul = readFileSync(join(personasDir, 'alice', 'SOUL.md'), 'utf8');
    const result = io.importCardBytes({ bytes: Buffer.from(JSON.stringify([{ name: 'Alice', text: '覆盖尝试' }]), 'utf8') });
    assert.deepEqual(result.imported.map((entry) => entry.id), ['alice-2']);
    assert.equal(readFileSync(join(personasDir, 'alice', 'SOUL.md'), 'utf8'), aliceSoul);
    assert.equal(readFileSync(join(personasDir, 'alice-2', 'SOUL.md'), 'utf8'), '覆盖尝试\n');
});

await check('importCardBytes：空文件 / 没有人设 / 坏 JSON / 坏 PNG 的错误码', () => {
    assert.throws(() => io.importCardBytes({ bytes: Buffer.alloc(0) }), cardError('EMPTY_FILE'));
    assert.throws(() => io.importCardBytes({}), cardError('EMPTY_FILE'));
    assert.throws(() => io.importCardBytes({ bytes: Buffer.from('[]', 'utf8') }), cardError('NO_PERSONAS'));
    assert.throws(() => io.importCardBytes({ bytes: Buffer.from('42', 'utf8') }), cardError('NO_PERSONAS'));
    assert.throws(() => io.importCardBytes({ bytes: Buffer.from('{oops', 'utf8') }), cardError('BAD_JSON'));
    assert.throws(() => io.importCardBytes({ bytes: makePng() }), cardError('PNG_NO_DATA'));
    const packed = packLib.packPng(makePng(), JSON.stringify([{ name: 'Tampered', text: 'x' }]));
    const info = findChunk(packed, 'iTXt');
    assert.throws(() => io.importCardBytes({ bytes: tamper(packed, info.dataAt + info.length - 2) }), cardError('PNG_BAD_CRC'));
});

await check('importCardBytes：坏形状条目（数组/标量）算 bad-shape，不中止整次导入', () => {
    const result = io.importCardBytes({
        bytes: Buffer.from(JSON.stringify([null, 'string-entry', 42, { name: 'Ok', text: '正文' }]), 'utf8'),
    });
    assert.equal(result.total, 4);
    assert.deepEqual(result.skipped.map((entry) => entry.code), ['bad-shape', 'bad-shape', 'bad-shape']);
    assert.deepEqual(result.imported.map((entry) => entry.name), ['Ok']);
});

await check('importCardFromFile：文件不存在 FILE_NOT_FOUND；合法文件正常导入', () => {
    assert.throws(() => io.importCardFromFile(join(work, 'missing.json')), cardError('FILE_NOT_FOUND'));
    assert.throws(() => io.importCardFromFile(join(work, 'nope', 'also-missing.png')), cardError('FILE_NOT_FOUND'));
    // 空白路径会被 resolve 成 cwd（目录）→ 读失败也必须抛 CardError，而不是把异常漏出去
    assert.throws(() => io.importCardFromFile('   '), (error) => {
        assert.equal(error?.name, 'CardError');
        assert.ok(['FILE_NOT_FOUND', 'READ_FAILED'].includes(error?.code), '实际 code：' + error?.code);
        return true;
    });
    const exported = io.exportCardToFile({ id: 'bob', outPath: join(work, 'bob-card.json') });
    const result = io.importCardFromFile(exported.path);
    assert.equal(result.path, exported.path);
    assert.deepEqual(result.imported.map((entry) => entry.name), ['Bob']);
    assert.equal(result.format, 'dsh-persona-select/personas');
});

await check('importCardFromFile：PNG 角色卡也能导入（走 iTXt 解码）', () => {
    const coverPath = join(work, 'cover2.png');
    writeFileSync(coverPath, makePng([0, 0, 255, 255]));
    const exported = io.exportCardToFile({ id: 'bob', format: 'png', coverPath, outPath: join(work, 'bob-card.png') });
    const result = io.importCardFromFile(exported.path);
    assert.deepEqual(result.imported.map((entry) => entry.name), ['Bob']);
    assert.equal(personasLib.readPersonaCard(result.imported[0].id).soul, 'Bob 的正文。');
});

/* ────────────────────────────── 往返 ────────────────────────────── */

await check('往返：导出 → 导入 → 再导出，description/user/history/sectionOrder 不丢', () => {
    const first = io.exportCardToFile({ id: 'alice', outPath: join(work, 'roundtrip-1.json') });
    const firstCard = JSON.parse(readFileSync(first.path, 'utf8')).personas[0];
    const imported = io.importCardFromFile(first.path);
    assert.equal(imported.imported.length, 1);
    const newId = imported.imported[0].id;
    assert.equal(newId, 'alice-3', 'alice 与 alice-2 已存在，这次应拿到 -3');
    const second = io.exportCardToFile({ id: newId, outPath: join(work, 'roundtrip-2.json') });
    const secondCard = JSON.parse(readFileSync(second.path, 'utf8')).personas[0];
    assert.equal(secondCard.name, firstCard.name);
    assert.equal(secondCard.text, firstCard.text);
    assert.equal(secondCard.description, firstCard.description);
    assert.equal(secondCard.user, firstCard.user);
    assert.equal(secondCard.sectionOrder, firstCard.sectionOrder);
    assert.deepEqual(secondCard.history, firstCard.history);
    assert.equal(secondCard.description, '简介');
    assert.equal(secondCard.user, '用户档案');
    assert.deepEqual(secondCard.history, { text: '旧对话', lockedAt: 1700000000123 });
});

await check('往返：PNG 角色卡 导出 → 导入 → 再导出 字段同样不丢', () => {
    const coverPath = join(work, 'cover3.png');
    writeFileSync(coverPath, makePng([0, 255, 0, 255]));
    const first = io.exportCardToFile({ id: 'alice', format: 'png', coverPath, outPath: join(work, 'rt-png-1.png') });
    const imported = io.importCardFromFile(first.path);
    const newId = imported.imported[0].id;
    const second = io.exportCardToFile({ id: newId, outPath: join(work, 'rt-png-2.json') });
    const card = JSON.parse(readFileSync(second.path, 'utf8')).personas[0];
    assert.equal(card.description, '简介');
    assert.equal(card.user, '用户档案');
    assert.deepEqual(card.history, { text: '旧对话', lockedAt: 1700000000123 });
    assert.equal(card.sectionOrder, 'follow');
});

/* ────────────────────────────── buildCardBytes ────────────────────────────── */

await check('buildCardBytes：不落盘，只给字节；json 与 png 的精灵一致', () => {
    const json = io.buildCardBytes({ id: 'bob', format: 'json' });
    assert.equal(json.format, 'json');
    assert.ok(Buffer.isBuffer(json.bytes));
    assert.equal(JSON.parse(json.bytes.toString('utf8')).count, 1);
    assert.equal(existsSync(join(cardsDir, json.filename)), false, 'buildCardBytes 不该写盘');
    const png = io.buildCardBytes({ id: 'bob', format: 'png', coverBytes: makePng() });
    assert.equal(png.format, 'png');
    assert.equal(png.bytes.subarray(0, 8).toString('latin1'), PNG_SIG.toString('latin1'));
    assert.throws(() => io.buildCardBytes({ id: 'bob', format: 'png' }), cardError('COVER_REQUIRED'));
});

await check('resolveExportIds：all 优先于 id；空白 id 视作没给', () => {
    assert.deepEqual(io.resolveExportIds({ all: true }).includes('alice'), true);
    assert.deepEqual(io.resolveExportIds({ all: true }).includes('blank'), true, 'all 列出所有角色（空正文由导出层跳过）');
    assert.deepEqual(io.resolveExportIds({ id: 'bob', all: false }), ['bob']);
    assert.deepEqual(io.resolveExportIds({ id: '   ' }), ['alice'], '空白 id 应回落到当前角色');
    assert.throws(() => io.resolveExportIds({ id: 'nope' }), cardError('PERSONA_NOT_FOUND'));
});

cleanup(home);
finish('io');
