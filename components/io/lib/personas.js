/**
 * dsh-persona-memory/io — 角色库读写（只读写磁盘，不依赖主插件内部模块）。
 *
 * 目录约定与 dsh-persona-memory 完全一致：
 *   <DSH_HOME>/personas/<id>/{persona.yml, SOUL.md, USER.md}
 * 外加两个本插件自己的侧车文件（主插件不认识、也不会碰）：
 *   .persona-card.json   导入来源、段序、历史锁定时间等往返元数据
 *   .persona-history.txt 从角色卡带进来的历史对话正文（主插件不注入，仅用于再导出时原样带回）
 *
 * 这里刻意不 import 主插件的 persona-store：它是主插件私有模块，未导出；而目录约定
 * 是稳定契约（三个文件 + 两个侧车）。这样本插件在没装主插件的 profile 里也能独立工作。
 */
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';

export const PERSONA_FILE = 'persona.yml';
export const SOUL_FILE = 'SOUL.md';
export const USER_FILE = 'USER.md';
export const ACTIVE_FILE = '.active';
export const ORDER_FILE = '.personas-order';
export const CARD_META_FILE = '.persona-card.json';
export const CARD_HISTORY_FILE = '.persona-history.txt';
/** 角色名上限（与 persona-select 的 40 字一致）。 */
export const MAX_PERSONA_NAME = 40;

export function dshHome() {
    return process.env.DSH_HOME || join(homedir(), '.dsh');
}
export function personasDir() {
    return join(dshHome(), 'personas');
}
/** 工具/面板默认导出目录：放在角色库之外，避免被当成角色目录扫描。 */
export function cardsDir() {
    return join(dshHome(), 'persona-cards');
}

/* ────────────────────────────── 文件小工具 ────────────────────────────── */
export function readText(file) {
    try {
        return readFileSync(file, 'utf8');
    }
    catch {
        return null;
    }
}
function ensureDir(dir) {
    mkdirSync(dir, { recursive: true });
}
function renameWithRetry(from, to) {
    const delays = [2, 5, 10, 20, 50];
    for (let attempt = 0; ; attempt += 1) {
        try {
            renameSync(from, to);
            return;
        }
        catch (error) {
            if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code) || attempt >= delays.length) throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt]);
        }
    }
}
/** 原子覆盖写：临时文件 + rename（Windows 上对 EPERM/EBUSY 做有限重试）。 */
export function writeAtomic(file, text) {
    ensureDir(dirname(file));
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
    writeFileSync(tmp, text, 'utf8');
    renameWithRetry(tmp, file);
}
export function ensureTrailingNewline(text) {
    return text.endsWith('\n') ? text : text + '\n';
}

/* ────────────────────────────── persona.yml ────────────────────────────── */
/** 极简 persona.yml 解析：只要顶层 name / description 两个标量（与主插件同口径）。 */
export function parsePersonaYml(raw) {
    let name = '';
    let description = '';
    for (const line of String(raw ?? '').split(/\r?\n/)) {
        const match = /^(name|description)\s*:\s*(.*)$/.exec(line);
        if (match === null) continue;
        const value = match[2].trim().replace(/^["']/, '').replace(/["']$/, '');
        if (match[1] === 'name') name = value;
        else description = value;
    }
    return { name, description };
}
export function yamlScalar(value) {
    const oneLine = String(value ?? '').replace(/\s*\r?\n\s*/g, ' ').trim();
    const plain = !/^[\s>|&*!%@`"'#-]|:\s|:\s*$/.test(oneLine);
    return plain ? oneLine : JSON.stringify(oneLine);
}
export function personaYmlText(name, description) {
    return 'name: ' + yamlScalar(name) + '\ndescription: ' + yamlScalar(description) + '\n';
}

/* ────────────────────────────── 扫描与读取 ────────────────────────────── */
export function validPersonaId(id) {
    return typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);
}
export function isPersonaDir(dir) {
    try {
        const root = resolve(personasDir());
        const full = resolve(dir);
        if (full === root || !full.startsWith(root + sep)) return false;
        return statSync(join(full, PERSONA_FILE)).isFile();
    }
    catch {
        return false;
    }
}
export function readOrder() {
    const raw = readText(join(personasDir(), ORDER_FILE));
    if (raw === null) return [];
    try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.filter((item) => typeof item === 'string');
    }
    catch {
        /* 坏文件当没有排序 */
    }
    return [];
}
/** 扫描角色库并按 .personas-order 排序（与主插件 scanPersonas 同口径）。 */
export function scanPersonas() {
    const dir = personasDir();
    let names;
    try {
        names = readdirSync(dir, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => String(entry.name));
    }
    catch {
        return [];
    }
    const found = [];
    for (const id of names) {
        const full = join(dir, id);
        if (!isPersonaDir(full)) continue;
        const meta = parsePersonaYml(readText(join(full, PERSONA_FILE)) ?? '');
        // 不按 validPersonaId 过滤：主插件 scanPersonas() 只要目录里有 persona.yml 就列出来，
        // 这里必须同口径，否则历史遗留的非规范 id 会在本插件里「消失」而无法导出。
        found.push({ id, name: meta.name || id, description: meta.description });
    }
    const order = readOrder();
    const rank = new Map(order.map((id, index) => [id, index]));
    return found.sort((a, b) => {
        const ra = rank.get(a.id);
        const rb = rank.get(b.id);
        if (ra !== undefined && rb !== undefined) return ra - rb;
        if (ra !== undefined) return -1;
        if (rb !== undefined) return 1;
        return a.name.localeCompare(b.name, 'zh');
    });
}
export function activePersonaId() {
    const list = scanPersonas();
    const raw = (readText(join(personasDir(), ACTIVE_FILE)) ?? '').trim();
    if (raw !== '' && list.some((persona) => persona.id === raw)) return raw;
    const fallback = list.find((persona) => persona.id === 'default') ?? list[0];
    return fallback?.id ?? '';
}

export function readCardMeta(id) {
    const raw = readText(join(personasDir(), id, CARD_META_FILE));
    if (raw === null) return null;
    try {
        const parsed = JSON.parse(raw);
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    }
    catch {
        return null;
    }
}

/**
 * 读一个角色的完整角色卡数据。
 * @returns {{id: string, name: string, description: string, soul: string, user: string,
 *            sectionOrder: (number|'follow'|null), history: ({text: string, lockedAt: (number|null)})|null}|null}
 */
export function readPersonaCard(id) {
    const dir = join(personasDir(), id);
    if (!isPersonaDir(dir)) return null;
    const meta = parsePersonaYml(readText(join(dir, PERSONA_FILE)) ?? '');
    const cardMeta = readCardMeta(id) ?? {};
    const historyRaw = readText(join(dir, CARD_HISTORY_FILE));
    const historyText = historyRaw === null ? '' : historyRaw.replace(/\r\n?/g, '\n').trim();
    return {
        id,
        name: meta.name || id,
        description: meta.description,
        soul: (readText(join(dir, SOUL_FILE)) ?? '').trim(),
        user: (readText(join(dir, USER_FILE)) ?? '').trim(),
        sectionOrder: cardMeta.sectionOrder === 'follow' || (typeof cardMeta.sectionOrder === 'number' && Number.isFinite(cardMeta.sectionOrder))
            ? cardMeta.sectionOrder
            : null,
        history: historyText === ''
            ? null
            : {
                text: historyText,
                lockedAt: typeof cardMeta.historyLockedAt === 'number' && Number.isFinite(cardMeta.historyLockedAt)
                    ? cardMeta.historyLockedAt
                    : null,
            },
    };
}

/* ────────────────────────────── 新建（导入落盘） ────────────────────────────── */
/** 把角色名压成 id：小写、非 [a-z0-9] 折成中横线；中文名压不出字符时返回空串。 */
export function slugify(name) {
    const slug = String(name ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 48)
        .replace(/-+$/g, '');
    return slug;
}
/** 生成不冲突的角色 id：优先名字 slug，冲突时追加 -2 / -3 ……；都没戏时用时间戳。 */
export function uniquePersonaId(name, roots = personasDir()) {
    const base = slugify(name) || 'persona';
    const exists = (id) => {
        try {
            return existsSync(join(roots, id));
        }
        catch {
            return true;
        }
    };
    if (!exists(base)) return base;
    for (let index = 2; index <= 99; index += 1) {
        const candidate = base + '-' + index;
        if (!exists(candidate)) return candidate;
    }
    return 'persona-' + Date.now().toString(36);
}
export function soulTemplate(personaName) {
    return '# SOUL.md — ' + personaName + '\n\n## Identity\n（这个角色是谁：身份、背景、定位，2-3 句）\n';
}
export function userTemplate() {
    return '# USER.md — 用户档案\n\n## 基本信息\n- 称呼：\n- 语言偏好：\n- 沟通风格：\n\n## 偏好\n- 格式偏好：\n- 其他：\n';
}

/**
 * 把一张角色卡落成一个**新角色**（绝不覆盖已有角色）。
 * @param {{name: string, text: string, user?: string, description?: string,
 *          sectionOrder?: (number|'follow'|null), history?: ({text: string, lockedAt?: (number|null)})|null,
 *          source?: string}} card
 * @returns {{id: string, name: string, hasHistory: boolean}}
 */
export function createPersonaFromCard(card) {
    const name = String(card.name ?? '').trim().slice(0, MAX_PERSONA_NAME);
    if (name === '') throw new Error('角色卡的 name 为空');
    const soul = String(card.text ?? '').replace(/\r\n?/g, '\n').trim();
    if (soul === '') throw new Error('角色卡的 text（角色正文）为空');
    const description = String(card.description ?? '').trim();
    const user = String(card.user ?? '').replace(/\r\n?/g, '\n').trim();
    const id = uniquePersonaId(name);
    const dir = join(personasDir(), id);
    ensureDir(dir);
    writeAtomic(join(dir, PERSONA_FILE), personaYmlText(name, description));
    writeAtomic(join(dir, SOUL_FILE), ensureTrailingNewline(soul));
    writeAtomic(join(dir, USER_FILE), user === '' ? userTemplate() : ensureTrailingNewline(user));
    const historyText = card.history !== null && card.history !== undefined && typeof card.history.text === 'string'
        ? card.history.text.replace(/\r\n?/g, '\n').trim()
        : '';
    const meta = {
        source: typeof card.source === 'string' && card.source !== '' ? card.source : 'persona-card',
        format: 'dsh-persona-select/personas',
        version: 1,
        importedAt: new Date().toISOString(),
        sectionOrder: card.sectionOrder ?? null,
        historyLockedAt: card.history !== null && card.history !== undefined && typeof card.history.lockedAt === 'number'
            ? card.history.lockedAt
            : null,
    };
    writeAtomic(join(dir, CARD_META_FILE), JSON.stringify(meta, null, 2) + '\n');
    if (historyText !== '') writeAtomic(join(dir, CARD_HISTORY_FILE), ensureTrailingNewline(historyText));
    else {
        try {
            rmSync(join(dir, CARD_HISTORY_FILE), { force: true });
        }
        catch {
            /* 没有历史文件就不删，忽略 */
        }
    }
    return { id, name, hasHistory: historyText !== '' };
}
