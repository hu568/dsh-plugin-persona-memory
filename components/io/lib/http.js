/**
 * dsh-persona-memory/io — 设置页面板（客户端半）用的数据面。
 *
 * 只做「取状态 / 出字节 / 收字节」三件事；真正的编解码与落盘在 pack.js / personas.js / io.js。
 * 客户端半按同一套信封取用：成功 { ok: true, ... }，失败 { ok: false, error, code }。
 */
import { buildCardBytes, importCardBytes } from './io.js';
import { activePersonaId, cardsDir, personasDir, scanPersonas } from './personas.js';

/** 角色列表（面板下拉框的数据源）。 */
export function personasState() {
    const active = activePersonaId();
    return {
        personas: scanPersonas().map((persona) => ({ ...persona, active: persona.id === active })),
        active,
        personasDir: personasDir(),
        cardsDir: cardsDir(),
    };
}

/** 导出为 JSON 角色卡：直接回文本，客户端半做成 Blob 下载。 */
export function exportJsonCard({ id, all } = {}) {
    const built = buildCardBytes({ id, all, format: 'json' });
    return {
        filename: built.filename,
        text: built.bytes.toString('utf8'),
        names: built.names,
        skipped: built.skipped,
    };
}

/** 导出为 PNG 角色卡：封面字节进、打包后的 PNG 字节出。 */
export function exportPngCard({ id, all, coverBytes } = {}) {
    const built = buildCardBytes({ id, all, format: 'png', coverBytes });
    return { filename: built.filename, bytes: built.bytes, names: built.names, skipped: built.skipped };
}

/** 导入角色卡字节，返回逐条结果。 */
export function importCardFile({ fileName, bytes } = {}) {
    return importCardBytes({ fileName, bytes });
}
