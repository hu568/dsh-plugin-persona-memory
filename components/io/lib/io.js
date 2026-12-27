/**
 * dsh-persona-memory/io — 导出/导入编排（文件与字节两条入口共用）。
 *
 * 导出：角色库 → 角色卡（json / png）。导入：角色卡 → **新角色**（绝不覆盖，id 冲突自动加后缀）。
 * 纯逻辑集中在这里，工具（lib/index.js）与设置页面板（lib/http.js）都只是薄壳。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
    buildPack,
    cardFileName,
    decodePayload,
    EXPORT_MAX_BYTES,
    isPng,
    normalizePersonaRecord,
    packPng,
    personasOfPack,
} from './pack.js';
import {
    activePersonaId,
    cardsDir,
    createPersonaFromCard,
    readPersonaCard,
    scanPersonas,
} from './personas.js';

/** 带错误码的角色卡错误（工具与 HTTP 都能据此给人话）。 */
export class CardError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'CardError';
        this.code = code;
    }
}

function readBytes(file) {
    try {
        return readFileSync(file);
    }
    catch (error) {
        throw new CardError('读不到文件：' + file + '（' + (error?.message ?? String(error)) + '）', 'READ_FAILED');
    }
}

function toPackCard(card) {
    return {
        name: card.name,
        text: card.soul,
        sectionOrder: card.sectionOrder,
        history: card.history,
        description: card.description,
        user: card.user,
    };
}

/** 决定要导出哪些角色：all = 全部；id = 指定；都没有 = 当前角色。 */
export function resolveExportIds({ id, all } = {}) {
    if (all === true) {
        const ids = scanPersonas().map((persona) => persona.id);
        if (ids.length === 0) throw new CardError('角色库为空，没有可导出的角色。', 'EMPTY_LIBRARY');
        return ids;
    }
    const wanted = typeof id === 'string' && id.trim() !== '' ? id.trim() : activePersonaId();
    if (wanted === '') throw new CardError('角色库为空，也没有当前角色可导出。', 'EMPTY_LIBRARY');
    if (readPersonaCard(wanted) === null) throw new CardError('角色不存在：' + wanted, 'PERSONA_NOT_FOUND');
    return [wanted];
}

/**
 * 生成角色卡字节（不落盘）。
 * @param {{id?: string, all?: boolean, format?: string, coverBytes?: (Uint8Array|Buffer)}} options
 * @returns {{filename: string, bytes: Buffer, ids: string[], names: string[], skipped: {id: string, name: string, code: string}[], format: 'json'|'png'}}
 */
export function buildCardBytes(options = {}) {
    const ids = resolveExportIds(options);
    const format = options.format === 'png' ? 'png' : 'json';
    const cards = [];
    const skipped = [];
    for (const id of ids) {
        const card = readPersonaCard(id);
        if (card === null) {
            skipped.push({ id, name: id, code: 'not-found' });
            continue;
        }
        if (card.soul.trim() === '') {
            skipped.push({ id, name: card.name, code: 'empty-soul' });
            continue;
        }
        cards.push(card);
    }
    if (cards.length === 0) {
        const codes = [...new Set(skipped.map((entry) => entry.code))].join(', ');
        throw new CardError('没有可导出的角色正文（' + (codes || '空角色库') + '）。角色正文是 SOUL.md，空正文的卡片导入方会直接跳过。', 'EMPTY_SOUL');
    }
    const packText = buildPack(cards.map(toPackCard));
    const displayName = cards.length === 1 ? cards[0].name : 'persona-pack';
    const filename = cardFileName(displayName, format);
    let bytes;
    if (format === 'png') {
        const cover = options.coverBytes;
        if (cover === undefined || cover === null) {
            throw new CardError('PNG 角色卡需要一张封面图：请提供一张 PNG 的路径（导出时以它为封面，像素数据一个字节不改）。', 'COVER_REQUIRED');
        }
        if (!isPng(cover)) {
            throw new CardError('封面不是合法的 PNG（读不到 PNG 签名）。', 'COVER_NOT_PNG');
        }
        const packed = packPng(cover, packText);
        if (packed === null) {
            throw new CardError('封面 PNG 结构不完整（读不到 IHDR），无法把角色卡数据嵌进去。', 'COVER_BROKEN');
        }
        bytes = Buffer.from(packed);
    }
    else {
        bytes = Buffer.from(packText, 'utf8');
    }
    if (bytes.length > EXPORT_MAX_BYTES) {
        throw new CardError('角色卡超过 32 MB 上限（' + bytes.length + ' 字节）。历史对话太长时请先删减，或只导出 JSON。', 'TOO_BIG');
    }
    return { filename, bytes, ids, names: cards.map((card) => card.name), skipped, format };
}

/** 把导出字节写到目标路径：目录 → 目录 + 默认文件名；省略 → $DSH_HOME/persona-cards/。 */
export function writeCardBytes({ bytes, filename, outPath }) {
    let target;
    if (typeof outPath === 'string' && outPath.trim() !== '') {
        const raw = outPath.trim();
        const resolved = resolve(raw);
        const looksLikeDir = /[\\/]$/.test(raw);
        if (looksLikeDir || (existsSync(resolved) && statSync(resolved).isDirectory())) target = join(resolved, filename);
        else target = resolved;
    }
    else {
        target = join(cardsDir(), filename);
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    return target;
}

/**
 * 导出到文件。
 * @param {{id?: string, all?: boolean, format?: string, outPath?: string, coverPath?: string}} options
 * @returns {{path: string, filename: string, bytes: number, format: string, names: string[], skipped: object[]}}
 */
export function exportCardToFile(options = {}) {
    const coverPath = typeof options.coverPath === 'string' && options.coverPath.trim() !== '' ? resolve(options.coverPath.trim()) : '';
    const coverBytes = coverPath === '' ? undefined : readBytes(coverPath);
    const built = buildCardBytes({ ...options, coverBytes });
    const path = writeCardBytes({ bytes: built.bytes, filename: built.filename, outPath: options.outPath });
    return {
        path,
        filename: built.filename,
        bytes: built.bytes.length,
        format: built.format,
        names: built.names,
        skipped: built.skipped,
    };
}

function friendlyDecodeError(decoded) {
    if (decoded.code === 'png-no-data') {
        return new CardError('这张 PNG 里没有角色卡数据（没有 dsh-persona-select 的 iTXt 块）。它可能只是一张普通图片。', 'PNG_NO_DATA');
    }
    if (decoded.code === 'png-bad-crc') {
        return new CardError('这张 PNG 的角色卡数据块 CRC 校验失败，文件可能被截断或篡改。', 'PNG_BAD_CRC');
    }
    return new CardError('不是合法的角色卡 JSON（' + (decoded.detail ?? decoded.code) + '）。', 'BAD_JSON');
}

/**
 * 从字节导入：逐条校验后各建一个新角色；坏条目跳过而不中止整次导入。
 * @param {{fileName?: string, bytes: (Uint8Array|Buffer)}} input
 * @returns {{imported: {id: string, name: string, hasHistory: boolean}[], skipped: {index: number, name: string, code: string, detail?: string}[], total: number, format: string | null, version: number | null}}
 */
export function importCardBytes(input) {
    const bytes = input.bytes;
    if (bytes === undefined || bytes === null || bytes.length === 0) {
        throw new CardError('导入文件是空的。', 'EMPTY_FILE');
    }
    const decoded = decodePayload(bytes);
    if (decoded.ok !== true) throw friendlyDecodeError(decoded);
    const value = decoded.value;
    const entries = personasOfPack(value);
    if (entries.length === 0) {
        throw new CardError('角色卡里没有任何人设（需要 personas 数组，或单条人设对象）。', 'NO_PERSONAS');
    }
    const source = typeof input.fileName === 'string' && input.fileName !== '' ? 'card:' + input.fileName : 'persona-card';
    const imported = [];
    const skipped = [];
    entries.forEach((raw, index) => {
        const record = normalizePersonaRecord(raw);
        if (record === null) {
            skipped.push({ index, name: '', code: 'bad-shape' });
            return;
        }
        if (record.name === '') {
            skipped.push({ index, name: '', code: 'empty-name' });
            return;
        }
        if (record.text === '') {
            skipped.push({ index, name: record.name, code: 'empty-text' });
            return;
        }
        try {
            const created = createPersonaFromCard({ ...record, source });
            imported.push(created);
        }
        catch (error) {
            skipped.push({ index, name: record.name, code: 'write-failed', detail: error?.message ?? String(error) });
        }
    });
    return {
        imported,
        skipped,
        total: entries.length,
        format: value !== null && typeof value === 'object' && typeof value.format === 'string' ? value.format : null,
        version: value !== null && typeof value === 'object' && typeof value.version === 'number' ? value.version : null,
    };
}

/** 从文件导入。 */
export function importCardFromFile(filePath) {
    const raw = String(filePath ?? '').trim();
    if (raw === '') throw new CardError('import 需要一个角色卡路径（.json / .png）。', 'FILE_NOT_FOUND');
    const path = resolve(raw);
    if (!existsSync(path)) throw new CardError('导入文件不存在：' + path, 'FILE_NOT_FOUND');
    const bytes = readBytes(path);
    const fileName = path.split(/[\\/]/).pop() ?? '';
    return { ...importCardBytes({ fileName, bytes }), path };
}
