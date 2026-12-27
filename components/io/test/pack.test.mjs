/**
 * 回归测试：角色卡编解码（lib/pack.js）。
 *
 * 钉住 persona-select 兼容口径与 PNG 容器的不变量：
 *   1. buildPack 的容器字段 / 扩展字段 description·user 的「非空才写」；
 *   2. personasOfPack 的三种宽容输入，normalizePersonaRecord 的 sectionOrder / history 归一；
 *   3. packPng 真的只插一个 iTXt（紧跟 IHDR）：像素块逐字节不变、重复打包不累积、
 *      非 PNG 或缺 IHDR 的封面返回 null；
 *   4. decodePayload 的四类失败码：png-no-data / png-bad-crc / bad-json，以及非 PNG 的 JSON 回退。
 *
 * 跑法：node test/pack.test.mjs
 */
import assert from 'node:assert/strict';
import {
    BASE64_1X1_PNG,
    PNG_SIG,
    chunkBytes,
    chunksOf,
    cleanup,
    findChunk,
    makeChecker,
    makePng,
    makeTempHome,
    pngChunk,
    tamper,
} from './_helpers.mjs';

const home = makeTempHome('pack');
const pack = await import('../lib/pack.js');
const { check, finish } = makeChecker();

/* ────────────────────────────── buildPack ────────────────────────────── */

await check('buildPack：容器字段 format/version/count/plugin/exportedAt 齐全', () => {
    const text = pack.buildPack([
        { name: 'A', text: '正文 A' },
        { name: 'B', text: '正文 B', sectionOrder: 'follow', history: { text: '旧对话', lockedAt: 1700000000123 } },
    ]);
    const out = JSON.parse(text);
    assert.equal(out.format, 'dsh-persona-select/personas');
    assert.equal(out.format, pack.EXPORT_FORMAT);
    assert.equal(out.version, 1);
    assert.equal(out.version, pack.EXPORT_VERSION);
    assert.equal(out.plugin, 'dsh-persona-memory-io');
    assert.equal(out.count, 2);
    assert.ok(Number.isFinite(Date.parse(out.exportedAt)), 'exportedAt 应是可解析的 ISO 时间');
    assert.equal(out.personas.length, 2);
    assert.equal(out.personas[0].name, 'A');
    assert.equal(out.personas[0].text, '正文 A');
    assert.equal(out.personas[0].sectionOrder, null, '缺省段序要显式写 null（persona-select 口径）');
    assert.equal(out.personas[0].history, null);
    assert.equal(out.personas[1].sectionOrder, 'follow');
    assert.deepEqual(out.personas[1].history, { text: '旧对话', lockedAt: 1700000000123 });
});

await check('buildPack：扩展字段 description/user 只在非空时写（空串不占位）', () => {
    const out = JSON.parse(pack.buildPack([
        { name: 'With', text: 't', description: '简介', user: '用户档案' },
        { name: 'Without', text: 't' },
        { name: 'Empty', text: 't', description: '', user: '' },
        { name: 'NonString', text: 't', description: 42, user: null },
    ]));
    assert.equal(out.personas[0].description, '简介');
    assert.equal(out.personas[0].user, '用户档案');
    assert.ok(!('description' in out.personas[1]), '没有 description 就不该出现这个键');
    assert.ok(!('user' in out.personas[1]));
    assert.ok(!('description' in out.personas[2]));
    assert.ok(!('user' in out.personas[2]));
    assert.ok(!('description' in out.personas[3]), '非字符串的扩展字段也不能写进去');
    assert.ok(!('user' in out.personas[3]));
});

await check('buildPack：空包 count=0、personas 是空数组', () => {
    const out = JSON.parse(pack.buildPack([]));
    assert.equal(out.count, 0);
    assert.deepEqual(out.personas, []);
});

/* ────────────────────────────── personasOfPack ────────────────────────────── */

await check('personasOfPack：裸数组 / {personas:[]} / 单对象 都接受', () => {
    assert.deepEqual(pack.personasOfPack([{ name: 'a' }, { name: 'b' }]), [{ name: 'a' }, { name: 'b' }]);
    assert.deepEqual(pack.personasOfPack({ format: 'x', personas: [{ name: 'c' }] }), [{ name: 'c' }]);
    assert.deepEqual(pack.personasOfPack({ name: 'd', text: 't' }), [{ name: 'd', text: 't' }]);
    assert.deepEqual(pack.personasOfPack([]), []);
    assert.deepEqual(pack.personasOfPack({ personas: [] }), []);
    // personas 存在但不是数组：按单对象兜底（不能悄悄吞掉整份卡）
    assert.deepEqual(pack.personasOfPack({ personas: 'nope', name: 'e' }), [{ personas: 'nope', name: 'e' }]);
});

await check('personasOfPack：非对象输入一律得到空数组', () => {
    for (const bad of [null, undefined, 42, 0, 'x', '', true, false]) {
        assert.deepEqual(pack.personasOfPack(bad), [], '输入 ' + String(bad));
    }
});

/* ────────────────────────────── normalizePersonaRecord ────────────────────────────── */

await check('normalizePersonaRecord：sectionOrder 归一（follow / 有限数字，其余 null）', () => {
    const order = (value) => pack.normalizePersonaRecord({ name: 'a', text: 't', sectionOrder: value }).sectionOrder;
    assert.equal(order('follow'), 'follow');
    assert.equal(order(3), 3);
    assert.equal(order(0), 0, '0 是合法段序，不能被当成空值');
    for (const bad of ['FOLLOW', 'last', '', null, undefined, NaN, Infinity, -Infinity, true, [], {}, '3']) {
        assert.equal(order(bad), null, 'sectionOrder=' + JSON.stringify(bad));
    }
});

await check('normalizePersonaRecord：history 归一（空 text 丢弃、lockedAt 非有限数字→null）', () => {
    const history = (value) => pack.normalizePersonaRecord({ name: 'a', text: 't', history: value }).history;
    assert.deepEqual(history({ text: '  旧对话  ', lockedAt: 1700000000123 }), { text: '旧对话', lockedAt: 1700000000123 });
    assert.deepEqual(history({ text: '旧对话' }), { text: '旧对话', lockedAt: null });
    assert.deepEqual(history({ text: '旧对话', lockedAt: 'x' }), { text: '旧对话', lockedAt: null });
    assert.deepEqual(history({ text: '旧对话', lockedAt: NaN }), { text: '旧对话', lockedAt: null });
    for (const bad of [null, undefined, {}, { text: '' }, { text: '   ' }, { text: 42 }, { text: null }, 'history', 7, []]) {
        assert.equal(history(bad), null, 'history=' + JSON.stringify(bad));
    }
});

await check('normalizePersonaRecord：CRLF 归一、字段 trim、坏形状 → null', () => {
    const record = pack.normalizePersonaRecord({
        name: '  姓名  ',
        text: 'a\r\nb\r\n',
        user: 'u\r\nv',
        description: '  简介  ',
        history: { text: 'h\r\nk' },
    });
    assert.equal(record.name, '姓名');
    assert.equal(record.text, 'a\nb');
    assert.equal(record.user, 'u\nv');
    assert.equal(record.description, '简介');
    assert.equal(record.history.text, 'h\nk');
    for (const bad of [null, undefined, [], 'x', 12, true]) {
        assert.equal(pack.normalizePersonaRecord(bad), null, '输入 ' + JSON.stringify(bad));
    }
});

/* ────────────────────────────── packPng ────────────────────────────── */

await check('packPng：iTXt 紧跟 IHDR，IHDR/IDAT/IEND 逐字节不变', () => {
    const cover = Buffer.from(BASE64_1X1_PNG, 'base64');
    const text = JSON.stringify({ format: 'dsh-persona-select/personas', personas: [{ name: '张三', text: '正文' }] });
    const packed = pack.packPng(cover, text);
    assert.ok(packed instanceof Uint8Array, 'packPng 应返回字节');
    const packedChunks = chunksOf(packed);
    assert.deepEqual(packedChunks.map((info) => info.type), ['IHDR', 'iTXt', 'IDAT', 'IEND']);
    const coverChunks = chunksOf(cover);
    for (const type of ['IHDR', 'IDAT', 'IEND']) {
        assert.deepEqual(chunkBytes(packed, findChunk(packed, type)), chunkBytes(cover, findChunk(cover, type)), type + ' 必须逐字节不变');
    }
    assert.equal(findChunk(packed, 'iTXt').keyword, 'dsh-persona-select');
    assert.deepEqual(pack.decodePayload(packed), {
        ok: true,
        value: { format: 'dsh-persona-select/personas', personas: [{ name: '张三', text: '正文' }] },
    });
});

await check('packPng：总长 = 封面 + iTXt 块长，PNG 签名不变', () => {
    const cover = makePng();
    const packed = pack.packPng(cover, '{"ok":true}');
    const itxt = findChunk(packed, 'iTXt');
    assert.equal(packed.length, cover.length + (itxt.end - itxt.at));
    assert.deepEqual(Buffer.from(packed.subarray(0, 8)), PNG_SIG);
});

await check('packPng：重复打包丢弃旧 iTXt，不累积块', () => {
    const cover = makePng();
    const once = pack.packPng(cover, JSON.stringify({ v: 1 }));
    const twice = pack.packPng(once, JSON.stringify({ v: 2 }));
    assert.equal(chunksOf(twice).filter((info) => info.type === 'iTXt').length, 1, '同名 iTXt 只该留一块');
    assert.deepEqual(pack.decodePayload(twice), { ok: true, value: { v: 2 } });
    assert.equal(twice.length, once.length, '等长正文重复打包不该越长越大');
    // 封面本身的像素块仍然原样
    for (const type of ['IHDR', 'IDAT', 'IEND']) {
        assert.deepEqual(chunkBytes(twice, findChunk(twice, type)), chunkBytes(cover, findChunk(cover, type)));
    }
});

await check('packPng：非 PNG / 空字节 / 缺 IHDR 的封面返回 null', () => {
    assert.equal(pack.packPng(Buffer.from('不是 PNG'), '{}'), null);
    assert.equal(pack.packPng(Buffer.alloc(0), '{}'), null);
    assert.equal(pack.packPng(null, '{}'), null);
    const noIhdr = Buffer.concat([PNG_SIG, pngChunk('IDAT', Buffer.from([1, 2, 3])), pngChunk('IEND', Buffer.alloc(0))]);
    assert.equal(pack.isPng(noIhdr), true, '前置条件：签名对得上，isPng 应认');
    assert.equal(pack.packPng(noIhdr, '{}'), null, '读不到 IHDR 就没法定位插入点');
});

await check('isPng：短字节 / 签名不符一律 false', () => {
    assert.equal(pack.isPng(Buffer.from([0x89, 0x50, 0x4e, 0x47])), false);
    assert.equal(pack.isPng(Buffer.alloc(0)), false);
    assert.equal(pack.isPng(null), false);
    const wrong = tamper(makePng(), 1);
    assert.equal(pack.isPng(wrong), false);
    assert.equal(pack.isPng(makePng()), true);
});

/* ────────────────────────────── decodePayload ────────────────────────────── */

await check('decodePayload：普通 PNG → png-no-data；其它 keyword 也不算', () => {
    assert.deepEqual(pack.decodePayload(makePng()), { ok: false, code: 'png-no-data' });
    const otherKeyword = pngEmbedWith(makePng(), 'persona-select', JSON.stringify({ name: 'x' }));
    assert.deepEqual(pack.decodePayload(otherKeyword), { ok: false, code: 'png-no-data' }, 'keyword 必须精确等于 dsh-persona-select');
});

await check('decodePayload：iTXt 正文或 CRC 被篡改 → png-bad-crc', () => {
    const packed = pack.packPng(makePng(), JSON.stringify({ a: 1 }));
    const info = findChunk(packed, 'iTXt');
    const bodyTampered = tamper(packed, info.dataAt + info.length - 2);
    assert.deepEqual(pack.decodePayload(bodyTampered), { ok: false, code: 'png-bad-crc' });
    const crcTampered = tamper(packed, info.end - 1);
    assert.deepEqual(pack.decodePayload(crcTampered), { ok: false, code: 'png-bad-crc' });
});

await check('decodePayload：非 PNG 字节按 UTF-8 JSON 解析，坏 JSON → bad-json', () => {
    const good = Buffer.from(JSON.stringify({ format: 'x', personas: [] }), 'utf8');
    assert.deepEqual(pack.decodePayload(good), { ok: true, value: { format: 'x', personas: [] } });
    assert.equal(pack.decodePayload(Buffer.from('{不是 json', 'utf8')).code, 'bad-json');
    assert.equal(pack.decodePayload(Buffer.from('{不是 json', 'utf8')).ok, false);
    // PNG 里塞的是坏 JSON → bad-json（而不是 png-no-data）
    assert.deepEqual(pack.decodePayload(pack.packPng(makePng(), '"标量"')), { ok: true, value: '标量' }, '合法 JSON 标量不该算坏');
    assert.equal(pack.decodePayload(pack.packPng(makePng(), '{broken')).code, 'bad-json');
    assert.equal(pack.decodePayload(pack.packPng(makePng(), 'not-json')).code, 'bad-json');
});

/* ────────────────────────────── cardFileName / 常量 ────────────────────────────── */

await check('cardFileName：非法字符折叠、空白折叠、空名兜底、40 字截断', () => {
    assert.equal(pack.cardFileName('张三', 'json'), '张三.persona.json');
    assert.equal(pack.cardFileName('a/b:c*?"<>|', 'png'), 'a_b_c______.persona.png');
    assert.equal(pack.cardFileName('', 'json'), 'persona.persona.json');
    assert.equal(pack.cardFileName(null, 'json'), 'persona.persona.json');
    assert.equal(pack.cardFileName('   ', 'json'), 'persona.persona.json');
    assert.equal(pack.cardFileName('a'.repeat(50), 'json'), 'a'.repeat(40) + '.persona.json');
    assert.equal(pack.cardFileName('a\nb', 'json'), 'a b.persona.json');
    assert.equal(pack.cardFileName('  spaced  ', 'json'), 'spaced.persona.json');
});

await check('常量：格式名/版本/iTXt keyword/32MB 上限', () => {
    assert.equal(pack.EXPORT_FORMAT, 'dsh-persona-select/personas');
    assert.equal(pack.EXPORT_VERSION, 1);
    assert.equal(pack.PNG_KEYWORD, 'dsh-persona-select');
    assert.equal(pack.EXPORT_MAX_BYTES, 32 * 1024 * 1024);
});

/* 局部小工具：造一张「keyword 不是本插件」的 iTXt PNG（独立于 lib 的实现）。 */
function pngEmbedWith(png, keyword, text) {
    const data = Buffer.concat([
        Buffer.from(keyword, 'latin1'),
        Buffer.from([0, 0, 0, 0, 0]),
        Buffer.from(text, 'utf8'),
    ]);
    const chunk = pngChunk('iTXt', data);
    const parts = [Buffer.from(png.subarray(0, 8))];
    let inserted = false;
    for (const info of chunksOf(png)) {
        parts.push(Buffer.from(png.subarray(info.at, info.end)));
        if (info.type === 'IHDR' && !inserted) {
            parts.push(chunk);
            inserted = true;
        }
    }
    return Buffer.concat(parts);
}

cleanup(home);
finish('pack');
