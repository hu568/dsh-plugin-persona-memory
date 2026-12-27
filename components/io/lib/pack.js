/**
 * dsh-persona-memory/io — 角色卡编解码（与 persona-select 双向兼容）。
 *
 * 角色卡有两种落盘形态，承载同一份 JSON（format = `dsh-persona-select/personas`，version = 1）：
 *   - `.json`：裸 JSON 文本；
 *   - `.png` ：把同一份 JSON 压进一张 PNG 封面的 iTXt 块（keyword = `dsh-persona-select`），
 *              图片本身的像素数据一个字节都不改，任何看图软件照常显示。
 *
 * 兼容口径以 persona-select 0.4.1 的实现为准：
 *   - 导出容器：{ format, version, exportedAt, plugin, count, personas[] }；
 *   - 每条人设：{ name, text, sectionOrder, history }，历史为 { text, lockedAt } 或 null；
 *   - 导入时也接受裸数组、单条人设对象、以及带 personas 数组的对象。
 * 本插件额外写两个**扩展字段**（persona-select 会忽略）：description / user ——
 * 它们让「记忆插件角色 ↔ 角色卡」往返不丢简介与用户档案。
 */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
export const PNG_KEYWORD = 'dsh-persona-select';
export const EXPORT_FORMAT = 'dsh-persona-select/personas';
export const EXPORT_VERSION = 1;
/** 单张角色卡上限（与 persona-select 相同）。 */
export const EXPORT_MAX_BYTES = 32 * 1024 * 1024;

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false });

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
        let value = index;
        for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
        table[index] = value >>> 0;
    }
    return table;
})();

function crc32(bytes) {
    let crc = 0xffffffff;
    for (let index = 0; index < bytes.length; index += 1) {
        crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function readU32(bytes, at) {
    return ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
}

function writeU32(value) {
    return new Uint8Array([(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]);
}

function concatBytes(parts) {
    let total = 0;
    for (const part of parts) total += part.length;
    const out = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
}

export function isPng(bytes) {
    if (bytes === null || bytes === undefined || bytes.length < PNG_SIGNATURE.length + 12) return false;
    for (let index = 0; index < PNG_SIGNATURE.length; index += 1) {
        if (bytes[index] !== PNG_SIGNATURE[index]) return false;
    }
    return true;
}

/** 逐块遍历 PNG；visitor 返回 false 时停止并把当次块的结束位置作为返回值。 */
function eachChunk(bytes, visit) {
    let at = PNG_SIGNATURE.length;
    while (at + 12 <= bytes.length) {
        const length = readU32(bytes, at);
        const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
        const dataAt = at + 8;
        const end = dataAt + length + 4;
        if (end > bytes.length) return at;
        if (visit({ type, at, dataAt, length, end }) === false) return end;
        at = end;
        if (type === 'IEND') return at;
    }
    return at;
}

function itxtKeywordOf(bytes, info) {
    const limit = Math.min(info.length, 79);
    let keyword = '';
    for (let offset = 0; offset < limit; offset += 1) {
        const byte = bytes[info.dataAt + offset];
        if (byte === 0) break;
        keyword += String.fromCharCode(byte);
    }
    return keyword;
}

function itxtTextOf(bytes, info) {
    const end = info.dataAt + info.length;
    let at = info.dataAt;
    while (at < end && bytes[at] !== 0) at += 1;
    if (at >= end) return null;
    at += 1;
    const flag = bytes[at] ?? 0;
    at += 2;
    while (at < end && bytes[at] !== 0) at += 1;
    at += 1;
    while (at < end && bytes[at] !== 0) at += 1;
    at += 1;
    if (at > end) return null;
    return flag === 1 ? null : TEXT_DECODER.decode(bytes.subarray(at, end));
}

function itxtChunk(text) {
    const keyword = TEXT_ENCODER.encode(PNG_KEYWORD);
    const body = TEXT_ENCODER.encode(text);
    const data = new Uint8Array(keyword.length + 5 + body.length);
    data.set(keyword, 0);
    data.set(body, keyword.length + 5);
    const type = TEXT_ENCODER.encode('iTXt');
    const out = new Uint8Array(12 + data.length);
    out.set(writeU32(data.length), 0);
    out.set(type, 4);
    out.set(data, 8);
    out.set(writeU32(crc32(concatBytes([type, data]))), 8 + data.length);
    return out;
}

/**
 * 把角色卡 JSON 塞进一张 PNG 封面（iTXt，紧跟在 IHDR 之后）。
 * 已有同名 iTXt 会被丢弃后重写；封面不是合法 PNG 或读不到 IHDR 时返回 null。
 */
export function packPng(cover, packText) {
    if (!isPng(cover)) return null;
    const chunk = itxtChunk(packText);
    const parts = [cover.slice(0, PNG_SIGNATURE.length)];
    let inserted = false;
    const stopAt = eachChunk(cover, (info) => {
        if (info.type === 'iTXt' && itxtKeywordOf(cover, info) === PNG_KEYWORD) return true;
        parts.push(cover.slice(info.at, info.end));
        if (info.type === 'IHDR') {
            parts.push(chunk);
            inserted = true;
        }
        return true;
    });
    if (!inserted) return null;
    if (stopAt < cover.length) parts.push(cover.slice(stopAt));
    return concatBytes(parts);
}

/**
 * 解码一段角色卡字节流：PNG 走 iTXt（校验 CRC），其它一律按 UTF-8 JSON 解析。
 * @returns {{ok: true, value: unknown} | {ok: false, code: string, detail?: string}}
 */
export function decodePayload(bytes) {
    if (!isPng(bytes)) {
        try {
            return { ok: true, value: JSON.parse(TEXT_DECODER.decode(bytes).replace(/^\uFEFF/, '')) };
        }
        catch (error) {
            return { ok: false, code: 'bad-json', detail: error?.message ?? String(error) };
        }
    }
    let found = null;
    let badCrc = false;
    eachChunk(bytes, (info) => {
        if (info.type !== 'iTXt') return true;
        if (itxtKeywordOf(bytes, info) !== PNG_KEYWORD) return true;
        const stored = readU32(bytes, info.end - 4);
        if (stored !== crc32(bytes.subarray(info.at + 4, info.end - 4))) {
            badCrc = true;
            return false;
        }
        const text = itxtTextOf(bytes, info);
        if (text === null) return true;
        found = text;
        return false;
    });
    if (badCrc) return { ok: false, code: 'png-bad-crc' };
    if (found === null) return { ok: false, code: 'png-no-data' };
    try {
        return { ok: true, value: JSON.parse(found) };
    }
    catch (error) {
        return { ok: false, code: 'bad-json', detail: error?.message ?? String(error) };
    }
}

/** 把导出的 JSON 值拆成人设数组：裸数组 / {personas: []} / 单条对象都接受。 */
export function personasOfPack(value) {
    if (Array.isArray(value)) return value;
    if (value !== null && typeof value === 'object') {
        if (Array.isArray(value.personas)) return value.personas;
        return [value];
    }
    return [];
}

/** 归一化一条人设（不校验 name/text 是否为空，交给导入层判定并逐条跳过）。 */
export function normalizePersonaRecord(raw) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    const text = typeof raw.text === 'string' ? raw.text.replace(/\r\n?/g, '\n').trim() : '';
    const sectionOrder = raw.sectionOrder === 'follow' || (typeof raw.sectionOrder === 'number' && Number.isFinite(raw.sectionOrder))
        ? raw.sectionOrder
        : null;
    let history = null;
    if (raw.history !== null && typeof raw.history === 'object' && typeof raw.history.text === 'string') {
        const historyText = raw.history.text.replace(/\r\n?/g, '\n').trim();
        if (historyText !== '') {
            history = {
                text: historyText,
                lockedAt: typeof raw.history.lockedAt === 'number' && Number.isFinite(raw.history.lockedAt) ? raw.history.lockedAt : null,
            };
        }
    }
    const description = typeof raw.description === 'string' ? raw.description.trim() : '';
    const user = typeof raw.user === 'string' ? raw.user.replace(/\r\n?/g, '\n').trim() : '';
    return { name, text, sectionOrder, history, description, user };
}

/** 生成角色卡容器 JSON 文本（persona-select 可直接导入）。 */
export function buildPack(cards) {
    const container = {
        format: EXPORT_FORMAT,
        version: EXPORT_VERSION,
        exportedAt: new Date().toISOString(),
        plugin: 'dsh-persona-memory-io',
        count: cards.length,
        personas: cards.map((card) => {
            const out = {
                name: card.name,
                text: card.text,
                sectionOrder: card.sectionOrder ?? null,
                history: card.history ?? null,
            };
            // 扩展字段：persona-select 的导入只读 name/text/sectionOrder/history，未知字段被忽略。
            if (typeof card.description === 'string' && card.description !== '') out.description = card.description;
            if (typeof card.user === 'string' && card.user !== '') out.user = card.user;
            return out;
        }),
    };
    return JSON.stringify(container, null, 2);
}

/** 把名字压成文件名（与 persona-select 的 exportFileName 同口径）。 */
export function cardFileName(name, ext) {
    const flat = String(name ?? '')
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/[\u0000-\u001f]/g, ' ')
        .trim()
        .slice(0, 40);
    return `${flat === '' ? 'persona' : flat}.persona.${ext}`;
}
