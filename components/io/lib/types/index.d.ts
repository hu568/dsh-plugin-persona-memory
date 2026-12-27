/**
 * dsh-persona-memory/io — 手写类型声明（HAND-WRITTEN TYPE DECLARATIONS）。
 *
 * 这是纯类型文件，不会被加载执行；它**手动**描述 lib/*.js 的真实导出形状，与实现同步维护：
 *   - 根导出（lib/index.js）：`name` / `ROUTE_PREFIX` / `apply` / `personaIoTool` / `registerRoutes`；
 *   - 四个 namespace 分组描述插件内部模块：`personas`（lib/personas.js）、`pack`（lib/pack.js）、
 *     `io`（lib/io.js）、`http`（lib/http.js）。包的 `exports` 只暴露 `.` 与 `./client`，
 *     这些内部模块不是公开子路径，分组只为二次开发与测试有类型可依。
 *
 * 维护约定：改 lib/*.js 的导出名、参数或返回结构时同步改这里；两边不一致**以 JS 为准**。
 * 为了不让使用者额外装 @types/node / @types/cordis，宿主与 Node 侧只用最小 struct 接口描述；
 * 运行时的字节一律是 Buffer（Uint8Array 子类），声明按 Uint8Array 写。
 */

/* ───────────────────────── 宿主与 HTTP 的最小结构 ───────────────────────── */

/** 面板 HTTP 路由收到的请求：可异步迭代出请求体分块（宿主 Node 流的最小形状）。 */
export interface HttpRequestLike extends AsyncIterable<Uint8Array> {
    method?: string;
    url?: string;
}

/** 面板 HTTP 路由要写回的响应：只用到 writeHead / end。 */
export interface HttpResponseLike {
    writeHead(status: number, headers: Record<string, string | number>): unknown;
    end(chunk?: string | Uint8Array): unknown;
}

/** webServer.register 接受的精确路由。 */
export interface WebRoute {
    kind: 'exact';
    path: string;
    handler: (req: HttpRequestLike, res: HttpResponseLike) => void;
}

/** 宿主的 webServer 服务（只列本插件用到的方法）。 */
export interface WebServerLike {
    register(route: WebRoute): unknown;
}

/**
 * Cordis 插件上下文的最小结构。
 * 本插件只用到 get / inject / effect / logger，因此不引入 cordis 的类型依赖。
 */
export interface PluginContext {
    get<T = unknown>(name: string): T | undefined;
    inject?(deps: string[], callback: (scope: PluginContext) => void): unknown;
    effect(setup: () => unknown, label?: string): unknown;
    logger?: { info?(message: string): void };
}

/* ───────────────────────── 根入口（lib/index.js） ───────────────────────── */

/** Cordis 插件名。 */
export declare const name: 'dsh-persona-memory/io';
/** 面板 HTTP 前缀（客户端半 `lib/client.js` 里写死同一个值）。 */
export declare const ROUTE_PREFIX: '/persona-memory-io';

/** 工具的统一文本返回值。 */
export interface ToolTextResult {
    text: string;
}

/** 工具声明的输出契约：schema + render。 */
export interface ToolOutputSpec {
    schema: {
        type: 'object';
        properties: { text: { type: 'string' } };
        required: ['text'];
    };
    render(args: unknown, value: ToolTextResult | undefined): Array<{ type: 'text'; text: string }>;
}

/** `persona_io` 的参数（与工具 parameters 的 JSON Schema 一致）。 */
export interface PersonaIoToolArgs {
    /** 要执行的动作。 */
    action: 'export' | 'import';
    /** export：要导出的角色 id；省略 = 当前角色。 */
    id?: string;
    /** export：true = 导出角色库里的全部角色。 */
    all?: boolean;
    /** export：角色卡格式（默认 json）。 */
    format?: 'json' | 'png';
    /** export：输出文件或目录；import：要导入的角色卡路径。 */
    path?: string;
    /** export format=png：封面 PNG 路径。 */
    cover?: string;
}

/** `persona_io` 工具定义。 */
export interface PersonaIoTool {
    name: 'persona_io';
    description: string;
    parameters: {
        type: 'object';
        additionalProperties: false;
        properties: Record<string, unknown>;
        required: ['action'];
    };
    output: ToolOutputSpec;
    execute(args: PersonaIoToolArgs): Promise<ToolTextResult>;
}

/** 构造 `persona_io` 工具（apply 时注册到 `tools`）。 */
export declare function personaIoTool(): PersonaIoTool;

/**
 * 在 webServer 上注册 `/persona-memory-io` 下的四条路由：
 * GET /api/state、POST /api/export、POST /api/export/png、POST /api/import。
 */
export declare function registerRoutes(webServer: WebServerLike, ctx: PluginContext): void;

/**
 * 插件入口：注册 `persona_io` 工具；webServer 可能晚于本插件就绪，
 * 未就绪时用作用域 inject 等它，再注册面板路由。
 */
export declare function apply(ctx: PluginContext): void;

/* ─────────────────── 角色库（lib/personas.js，不依赖主插件私有模块） ─────────────────── */

export declare namespace personas {
    /** persona.yml 文件名。 */
    const PERSONA_FILE: 'persona.yml';
    /** SOUL.md 文件名（角色正文，对应角色卡的 text）。 */
    const SOUL_FILE: 'SOUL.md';
    /** USER.md 文件名（用户档案，对应角色卡的 user）。 */
    const USER_FILE: 'USER.md';
    /** 当前角色标记文件名（只读）。 */
    const ACTIVE_FILE: '.active';
    /** 角色排序文件名（只读）。 */
    const ORDER_FILE: '.personas-order';
    /** 本插件侧车：导入元数据文件名。 */
    const CARD_META_FILE: '.persona-card.json';
    /** 本插件侧车：从角色卡带进来的历史对话文件名。 */
    const CARD_HISTORY_FILE: '.persona-history.txt';
    /** 角色名上限（与 persona-select 的 40 字一致）。 */
    const MAX_PERSONA_NAME: 40;

    /** 段序：有限数字、`'follow'`，或没有。 */
    type SectionOrder = number | 'follow' | null;

    /** 历史对话：正文 + 锁定时间（毫秒时间戳或 null）。 */
    interface History {
        text: string;
        lockedAt: number | null;
    }

    /** persona.yml 解析结果（只取顶层两个标量）。 */
    interface PersonaYml {
        name: string;
        description: string;
    }

    /** 扫描角色库得到的一条摘要。 */
    interface Summary {
        id: string;
        name: string;
        description: string;
    }

    /** `.persona-card.json` 解析后的对象（字段随实现演进，按字典描述）。 */
    type CardMeta = Record<string, unknown>;

    /** 一个角色的完整角色卡数据（导出侧的输入）。 */
    interface Card {
        id: string;
        name: string;
        description: string;
        /** SOUL.md 正文（已 trim）。 */
        soul: string;
        /** USER.md 正文（已 trim）。 */
        user: string;
        sectionOrder: SectionOrder;
        history: History | null;
    }

    /** 导入落盘时接受的角色卡数据。 */
    interface CardInput {
        name: string;
        /** 角色正文，写进 SOUL.md。 */
        text: string;
        user?: string;
        description?: string;
        sectionOrder?: SectionOrder;
        history?: { text: string; lockedAt?: number | null } | null;
        /** 来源标记，写进侧车 `source`（默认 `persona-card`）。 */
        source?: string;
    }

    /** 新建成一个角色后的返回。 */
    interface ImportedPersona {
        id: string;
        name: string;
        hasHistory: boolean;
    }

    /** `$DSH_HOME`（环境变量优先，回落到 `~/.dsh`）。 */
    function dshHome(): string;
    /** 角色库目录：`$DSH_HOME/personas`。 */
    function personasDir(): string;
    /** 默认导出目录：`$DSH_HOME/persona-cards`（在角色库之外）。 */
    function cardsDir(): string;

    /** 读文本文件；读不到返回 null（不抛）。 */
    function readText(file: string): string | null;
    /** 原子覆盖写：临时文件 + rename（Windows 上对 EPERM/EBUSY 有限重试）。 */
    function writeAtomic(file: string, text: string): void;
    /** 补一个结尾换行（已有则原样返回）。 */
    function ensureTrailingNewline(text: string): string;

    /** 极简 persona.yml 解析（只要顶层 name / description）。 */
    function parsePersonaYml(raw: string): PersonaYml;
    /** 写成合法的 YAML 标量（必要时加双引号）。 */
    function yamlScalar(value: unknown): string;
    /** 生成 persona.yml 文本。 */
    function personaYmlText(name: string, description: string): string;

    /** id 合法性：`^[a-z0-9][a-z0-9-]{0,63}$`。 */
    function validPersonaId(id: string): boolean;
    /** 目录是否位于角色库内且带 persona.yml。 */
    function isPersonaDir(dir: string): boolean;
    /** 读 `.personas-order`（坏文件当没有排序）。 */
    function readOrder(): string[];
    /** 扫描角色库并按 `.personas-order` 排序。 */
    function scanPersonas(): Summary[];
    /** 当前角色：`.active` → `default` → 列表第一项；空库返回空串。 */
    function activePersonaId(): string;

    /** 读 `.persona-card.json`（不存在或坏文件返回 null）。 */
    function readCardMeta(id: string): CardMeta | null;
    /** 读一个角色的完整角色卡数据（不是角色目录返回 null）。 */
    function readPersonaCard(id: string): Card | null;

    /** 名字 → id 片段（小写、非 `[a-z0-9]` 折成中横线；中文名可能压成空串）。 */
    function slugify(name: string): string;
    /** 生成不冲突的 id：slug 冲突时追加 `-2`…`-99`，再不行用 `persona-<时间戳>`。 */
    function uniquePersonaId(name: string, roots?: string): string;
    /** 新建角色的 SOUL.md 模板。 */
    function soulTemplate(personaName: string): string;
    /** 新建角色的 USER.md 模板。 */
    function userTemplate(): string;

    /**
     * 把一张角色卡落成一个**新角色**（绝不覆盖已有角色）。
     * 写 persona.yml / SOUL.md / USER.md 与侧车；name 为空或 text 为空时抛普通 Error。
     */
    function createPersonaFromCard(card: CardInput): ImportedPersona;
}

/* ─────────────────── 角色卡编解码（lib/pack.js，与 persona-select 双向兼容） ─────────────────── */

export declare namespace pack {
    /** PNG 里装载角色卡数据的 iTXt keyword。 */
    const PNG_KEYWORD: 'dsh-persona-select';
    /** 导出容器的 format 值。 */
    const EXPORT_FORMAT: 'dsh-persona-select/personas';
    /** 导出容器的 version 值。 */
    const EXPORT_VERSION: 1;
    /** 单张角色卡上限（32 MB，与 persona-select 相同）。 */
    const EXPORT_MAX_BYTES: number;

    /** 写进容器的人设条目（扩展字段 description / user 为空时省略）。 */
    interface PackCard {
        name: string;
        text: string;
        sectionOrder: personas.SectionOrder;
        history: personas.History | null;
        description?: string;
        user?: string;
    }

    /** 归一化后的人设记录（不校验 name/text 非空，交给导入层逐条跳过）。 */
    interface NormalizedRecord {
        name: string;
        text: string;
        sectionOrder: personas.SectionOrder;
        history: personas.History | null;
        description: string;
        user: string;
    }

    /** 解码结果：成功给 JSON 值，失败给错误码。 */
    type DecodeResult =
        | { ok: true; value: unknown }
        | { ok: false; code: 'bad-json' | 'png-no-data' | 'png-bad-crc'; detail?: string };

    /** 是否 PNG（校验 8 字节签名）。 */
    function isPng(bytes: Uint8Array): boolean;
    /**
     * 把角色卡 JSON 塞进一张 PNG 封面（iTXt 紧跟 IHDR；同名 keyword 的旧块被丢弃后重写）。
     * 封面不是合法 PNG 或读不到 IHDR 时返回 null。封面像素数据不改。
     */
    function packPng(cover: Uint8Array, packText: string): Uint8Array | null;
    /** 解码角色卡字节：PNG 走 iTXt（校验 CRC），其它按 UTF-8 JSON 解析。 */
    function decodePayload(bytes: Uint8Array): DecodeResult;
    /** 从容器里拆出人设数组：裸数组 / `{ personas: [] }` / 单条对象都接受。 */
    function personasOfPack(value: unknown): unknown[];
    /** 归一化一条人设；不是对象时返回 null。 */
    function normalizePersonaRecord(raw: unknown): NormalizedRecord | null;
    /** 生成角色卡容器 JSON 文本（persona-select 可直接导入）。 */
    function buildPack(cards: PackCard[]): string;
    /** 名字 → 文件名：`<name>.persona.<ext>`，非法字符替换、截 40 字、空了用 `persona`。 */
    function cardFileName(name: string, ext: string): string;
}

/* ─────────────────── 导出 / 导入编排（lib/io.js，文件与字节两条入口共用） ─────────────────── */

export declare namespace io {
    /**
     * 带错误码的角色卡错误。已知错误码：
     * EMPTY_LIBRARY / PERSONA_NOT_FOUND / EMPTY_SOUL / COVER_REQUIRED / COVER_NOT_PNG /
     * COVER_BROKEN / TOO_BIG / READ_FAILED / EMPTY_FILE / NO_PERSONAS / FILE_NOT_FOUND /
     * PNG_NO_DATA / PNG_BAD_CRC / BAD_JSON / BODY_TOO_LARGE。
     */
    class CardError extends Error {
        constructor(message: string, code?: string);
        name: 'CardError';
        code: string | undefined;
    }

    /** 导出时被跳过的角色。 */
    type ExportSkipCode = 'not-found' | 'empty-soul';

    interface ExportSkip {
        id: string;
        name: string;
        code: ExportSkipCode;
    }

    /** `buildCardBytes` 的入参。 */
    interface BuildOptions {
        /** 要导出的角色 id；省略 = 当前角色。 */
        id?: string;
        /** true = 导出角色库全部角色。 */
        all?: boolean;
        /** 角色卡格式，默认 json。 */
        format?: 'json' | 'png' | string;
        /** format=png 时的封面字节。 */
        coverBytes?: Uint8Array | null;
    }

    /** `exportCardToFile` 的入参。 */
    interface ExportOptions extends BuildOptions {
        /** 输出文件或目录；省略落到 `$DSH_HOME/persona-cards/`。 */
        outPath?: string;
        /** format=png 时的封面 PNG 路径。 */
        coverPath?: string;
    }

    /** 生成好的角色卡字节（不落盘）。 */
    interface CardBytes {
        filename: string;
        /** 运行时是 Buffer，声明按 Uint8Array。 */
        bytes: Uint8Array;
        ids: string[];
        names: string[];
        skipped: ExportSkip[];
        format: 'json' | 'png';
    }

    /** 导出到文件的结果。 */
    interface ExportedFile {
        path: string;
        filename: string;
        /** 字节数（不是字节本身）。 */
        bytes: number;
        format: 'json' | 'png';
        names: string[];
        skipped: ExportSkip[];
    }

    /** 导入时被跳过的条目（不中止整次导入）。 */
    type ImportSkipCode = 'bad-shape' | 'empty-name' | 'empty-text' | 'write-failed';

    interface ImportSkip {
        index: number;
        name: string;
        code: ImportSkipCode;
        detail?: string;
    }

    /** 从字节导入的结果。 */
    interface ImportResult {
        imported: personas.ImportedPersona[];
        skipped: ImportSkip[];
        /** 卡片里的条目总数（含被跳过的）。 */
        total: number;
        /** 容器声明的 format（没有则 null）。 */
        format: string | null;
        /** 容器声明的 version（没有则 null）。 */
        version: number | null;
    }

    /** 从文件导入的结果（多回一个规范化后的路径）。 */
    interface ImportedFromFile extends ImportResult {
        path: string;
    }

    /** 决定要导出哪些角色：all = 全部；id = 指定；都没有 = 当前角色。 */
    function resolveExportIds(options?: { id?: string; all?: boolean }): string[];
    /** 生成角色卡字节（不落盘）。 */
    function buildCardBytes(options?: BuildOptions): CardBytes;
    /** 写盘：目录 → 目录 + 默认文件名；省略 → `$DSH_HOME/persona-cards/`；返回目标路径。 */
    function writeCardBytes(input: { bytes: Uint8Array; filename: string; outPath?: string }): string;
    /** 导出到文件（buildCardBytes + writeCardBytes）。 */
    function exportCardToFile(options?: ExportOptions): ExportedFile;
    /** 从字节导入：逐条校验后各建一个新角色。 */
    function importCardBytes(input: { fileName?: string; bytes: Uint8Array }): ImportResult;
    /** 从文件导入（文件不存在抛 CardError `FILE_NOT_FOUND`）。 */
    function importCardFromFile(filePath: string): ImportedFromFile;
}

/* ─────────────────── 面板数据面（lib/http.js，只做取状态 / 出字节 / 收字节） ─────────────────── */

export declare namespace http {
    /** 面板下拉框里的一行。 */
    interface StatePersona extends personas.Summary {
        active: boolean;
    }

    /** GET /api/state 的 state。 */
    interface State {
        personas: StatePersona[];
        /** 当前角色 id（空库为空串）。 */
        active: string;
        personasDir: string;
        cardsDir: string;
    }

    /** JSON 角色卡导出结果（文本直出，客户端半做成 Blob 下载）。 */
    interface JsonExport {
        filename: string;
        text: string;
        names: string[];
        skipped: io.ExportSkip[];
    }

    /** PNG 角色卡导出结果（封面字节进、打包后的 PNG 字节出）。 */
    interface PngExport {
        filename: string;
        bytes: Uint8Array;
        names: string[];
        skipped: io.ExportSkip[];
    }

    /** 角色列表（面板下拉框的数据源）。 */
    function personasState(): State;
    /** 导出为 JSON 角色卡。 */
    function exportJsonCard(options?: { id?: string; all?: boolean }): JsonExport;
    /** 导出为 PNG 角色卡（coverBytes 必填，否则抛 CardError `COVER_REQUIRED`）。 */
    function exportPngCard(options?: { id?: string; all?: boolean; coverBytes?: Uint8Array | null }): PngExport;
    /** 导入角色卡字节，返回逐条结果。 */
    function importCardFile(input: { fileName?: string; bytes: Uint8Array }): io.ImportResult;
}
