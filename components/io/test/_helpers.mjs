/**
 * 共享测试工具：临时 DSH_HOME、真实 PNG 构造、PNG 块遍历、断言汇总。
 *
 * 只依赖 node 内置模块（zlib 用来生成合法 IDAT）。PNG 的字节全部在这里现造，
 * 测试因此不依赖任何外部素材，也不会因为某个夹具文件被改而悄悄失效。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';

export const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 标准 1x1 透明 PNG（base64）；用于「真实素材」口径的用例。 */
export const BASE64_1X1_PNG =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
        let value = index;
        for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
        table[index] = value >>> 0;
    }
    return table;
})();

/** 独立实现的 CRC-32（不复用 lib/pack.js，避免「自己验自己」）。 */
export function crc32(bytes) {
    let crc = 0xffffffff;
    for (let index = 0; index < bytes.length; index += 1) crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}

/** 造一个 PNG 块：长度 + 类型 + 数据 + CRC。 */
export function pngChunk(type, data) {
    const typeBytes = Buffer.from(type, 'latin1');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
    return Buffer.concat([length, typeBytes, data, crc]);
}

/** 造一张合法的 1x1 RGBA PNG（真的能被看图软件打开的那种）。 */
export function makePng(rgba = [255, 0, 0, 255]) {
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(1, 0); // width
    ihdr.writeUInt32BE(1, 4); // height
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // color type RGBA
    ihdr[10] = 0; // compression
    ihdr[11] = 0; // filter
    ihdr[12] = 0; // interlace
    const raw = Buffer.from([0, ...rgba]); // 每行首字节是 filter 类型
    return Buffer.concat([PNG_SIG, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}

/** 造一个 iTXt 块（keyword + 空语言标签、非压缩，正文 UTF-8）。 */
export function itxtChunk(keyword, text) {
    const data = Buffer.concat([
        Buffer.from(keyword, 'latin1'),
        Buffer.from([0, 0, 0, 0, 0]), // 结束符 + 压缩标志 + 压缩方法 + 空语言标签 + 空翻译关键词
        Buffer.from(text, 'utf8'),
    ]);
    return pngChunk('iTXt', data);
}

/** 把一个 iTXt 块插到 IHDR 之后（不改动任何已有块）。 */
export function pngEmbed(png, keyword, text) {
    const chunk = itxtChunk(keyword, text);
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

function readCString(bytes, at, limit) {
    let text = '';
    for (let index = at; index < at + limit; index += 1) {
        const byte = bytes[index];
        if (byte === 0 || byte === undefined) break;
        text += String.fromCharCode(byte);
    }
    return text;
}

/** 遍历 PNG 块（独立的解析，用于断言 lib 的块布局）。 */
export function chunksOf(bytes) {
    const out = [];
    let at = 8;
    while (at + 12 <= bytes.length) {
        const length = ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
        const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
        const dataAt = at + 8;
        const end = dataAt + length + 4;
        if (end > bytes.length) break;
        out.push({ type, at, dataAt, length, end, keyword: type === 'iTXt' ? readCString(bytes, dataAt, 79) : undefined });
        if (type === 'IEND') break;
        at = end;
    }
    return out;
}

/** 取一个块的完整字节（含长度与 CRC）。 */
export function chunkBytes(bytes, info) {
    return Buffer.from(bytes.subarray(info.at, info.end));
}

/** 找到第一个指定类型的块。 */
export function findChunk(bytes, type) {
    return chunksOf(bytes).find((info) => info.type === type);
}

/** 复制一份并把指定字节异或掉（用于篡改 CRC/正文的用例）。 */
export function tamper(bytes, index, mask = 0xff) {
    const copy = Buffer.from(bytes);
    copy[index] ^= mask;
    return copy;
}

/** 建一个隔离的 DSH_HOME 临时目录并设为当前环境（必须在使用 lib 之前调用）。 */
export function makeTempHome(tag) {
    const home = mkdtempSync(join(tmpdir(), 'persona-memory-io-' + tag + '-'));
    process.env.DSH_HOME = home;
    return home;
}

/** 清理临时目录。 */
export function cleanup(home) {
    if (typeof home === 'string' && home !== '') rmSync(home, { recursive: true, force: true });
}

/**
 * 在临时 DSH_HOME 里铺一个角色目录（直接按磁盘契约写，绕开 lib 的写入逻辑）。
 * @param {string} home
 * @param {string} id
 * @param {{name?: string, description?: string, soul?: string, user?: string,
 *          cardMeta?: object|null, historyText?: string, historyLockedAt?: number}} options
 */
export function seedPersona(home, id, options = {}) {
    const dir = join(home, 'personas', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'persona.yml'), 'name: ' + (options.name ?? id) + '\ndescription: ' + (options.description ?? '') + '\n', 'utf8');
    writeFileSync(join(dir, 'SOUL.md'), options.soul ?? '# SOUL — ' + (options.name ?? id) + '\n', 'utf8');
    writeFileSync(join(dir, 'USER.md'), options.user ?? '', 'utf8');
    if (options.cardMeta !== null && options.cardMeta !== undefined) {
        writeFileSync(join(dir, '.persona-card.json'), JSON.stringify(options.cardMeta, null, 2) + '\n', 'utf8');
    }
    if (typeof options.historyText === 'string' && options.historyText !== '') {
        writeFileSync(join(dir, '.persona-history.txt'), options.historyText, 'utf8');
    }
    return dir;
}

/** 极简 check() 收集器：逐条 PASS/FAIL，最后统一 exit 1。 */
export function makeChecker() {
    const failures = [];
    let checks = 0;
    const check = async (label, fn) => {
        checks += 1;
        try {
            await fn();
            console.log('PASS ' + label);
        }
        catch (error) {
            failures.push(label);
            console.log('FAIL ' + label + '\n      ' + String(error?.message ?? error).split('\n').join('\n      '));
        }
    };
    const finish = (label) => {
        if (failures.length > 0) {
            console.log('\n✗ ' + label + '：' + failures.length + ' 项失败 / 共 ' + checks + ' 项：' + failures.join('、'));
            process.exit(1);
        }
        console.log('\n✓ ' + label + '：' + checks + ' 项全部通过');
    };
    return { check, finish, failures };
}
