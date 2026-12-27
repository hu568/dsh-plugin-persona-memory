/**
 * 设置页「设置 → 记忆 → 自动沉淀」的声明式设置项 + 覆盖层持久化。
 *
 * 与同包组件 `components/recall/lib/settings.js` 同一套做法：
 * 值存 `$DSH_HOME/memory/consolidate/settings.json`，只存用户**显式改过**的键；
 * 覆盖层优先，没设过的键回落到组合配置（`cordis.patch.yml`）。
 *
 * 为什么页面只暴露一部分键（02 §8 最后一行）：`enabled / crossEnabled /
 * crossSource` 与阈值是日常要调的东西；`dryRun`、`workspaceRegistry`、`partialKeep` 这类是
 * 现场排查或预留开关，放进页面只会增加误解规模。
 *
 * P1 起页面多一个 `mode`（运行档位）：`enabled` 只能表达「开/关」，而「真跑管线但先看
 * 本来会写什么」这个中间态（影子模式）必须单独一档，否则只能靠改代码里的 `dryRun` —
 * 那个开关连报告都不出正文，看不见「本来会写什么」。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { renameWithRetry } from './atomic.js';
import { consolidateDir } from './cursor.js';
import { REASONING_EFFORT_AUTO } from './llm.js';
import { MODE } from './mode.js';

/** 覆盖层文件名。 */
const SETTINGS_FILE = 'settings.json';

/** 分组。 */
export const SETTINGS_GROUP = '自动沉淀';
export const SETTINGS_ADVANCED_GROUP = '自动沉淀 · 高级';

/** 覆盖层路径。 */
export function consolidateOverridesPath(home) {
    return join(consolidateDir(home), SETTINGS_FILE);
}

/**
 * 页面可改的键。
 *
 * `text` 控件里混着两类值：数字项（`minTurns` / `minChars` …）与字符串项
 * （`provider` / `model`）。宿主没有 number 控件，回写一律是字符串，靠
 * `coerceSetting()` 按 spec 上的 `numeric` / `integer` / `min` / `max` 区分：
 * 数字项解析成数字（不合法抛错，页面保留旧值），字符串项去空白后原样返回。
 */
export const SETTINGS_SPECS = [
    {
        key: 'mode',
        kind: 'select',
        lowercase: true,
        options: [
            { value: MODE.AUTO, label: '正式写入（auto）' },
            { value: MODE.OBSERVE, label: '影子模式（observe，真跑但只记 would-write）' },
            { value: MODE.OFF, label: '关闭（off，完全静默）' },
        ],
        title: '运行档位',
        description: 'off = 完全静默（等价关掉下面的开关）；observe = 和 auto 一样自动跑（同门槛、同兜底扫描、'
            + '同跨会话日跑，LLM 花销 ≈ auto），但「写入」换成只落 memory/consolidate/would-write/<日期>.jsonl，'
            + '不碰 FACT / MEMORY / JOURNAL；auto = 正式写入。'
            + '优先级：显式切到 off / observe 时以本档为准（不看下面的开关）；只有 auto 才跟随下面的开关。'
            + '注意：observe 下素材照 auto 口径被消费/推进游标，切到 auto 后不会补写。',
        order: 20,
    },
    {
        key: 'enabled',
        kind: 'toggle',
        title: '自动沉淀',
        description: '回合结束只写 L0 暂存；攒够门槛才花一次 LLM。关掉即完全静默。'
            + '注意：上面的「运行档位」切到 off / observe 时以档位为准，本开关只在 auto 档生效。',
        order: 10,
    },
    {
        key: 'crossEnabled',
        kind: 'toggle',
        title: '跨会话整理',
        description: '每天一次或在素材够多时整理；出现 ≥2 次的结论升格为稳定事实。',
        order: 30,
    },
    {
        key: 'crossSource',
        kind: 'select',
        options: [
            { value: 'auto', label: '自动（服务 → 文件 → JOURNAL）' },
            { value: 'journal', label: 'JOURNAL（默认，零依赖）' },
            { value: 'service', label: '会话检索服务（实验性）' },
            { value: 'files', label: '会话文件（v4 私有格式）' },
        ],
        title: '跨会话数据源',
        description: 'JOURNAL 只能看到我们自己写进去的摘要；服务与文件档要宿主开启对应组件。',
        order: 40,
    },
    {
        key: 'scope',
        kind: 'select',
        options: [
            { value: 'both', label: 'JOURNAL + FACT/MEMORY' },
            { value: 'journal', label: '只写 JOURNAL' },
        ],
        title: '写入范围',
        description: '「只写 JOURNAL」适合先观察结论质量，再放开正式记忆。',
        order: 50,
    },
    {
        key: 'minTurns',
        kind: 'text',
        group: SETTINGS_ADVANCED_GROUP,
        title: '消费门槛 · 回合数',
        description: '未消费回合达到该值就沉淀（与字符门槛先到先算）。',
        min: 1,
        numeric: true,
        integer: true,
        order: 60,
    },
    {
        key: 'minChars',
        kind: 'text',
        group: SETTINGS_ADVANCED_GROUP,
        title: '消费门槛 · 字符数',
        description: '未消费字符达到该值就沉淀。',
        min: 100,
        numeric: true,
        integer: true,
        order: 70,
    },
    {
        key: 'perTurnCap',
        kind: 'text',
        group: SETTINGS_ADVANCED_GROUP,
        title: '单回合截断',
        description: '每回合结论最多取多少字符（防一轮几千字撑爆预算）。',
        min: 100,
        numeric: true,
        integer: true,
        order: 80,
    },
    {
        key: 'maxSampleChars',
        kind: 'text',
        group: SETTINGS_ADVANCED_GROUP,
        title: '单次输入上限',
        description: '一次沉淀最多喂多少字符给模型。',
        min: 500,
        numeric: true,
        integer: true,
        order: 90,
    },
    {
        key: 'dailyLlmBudget',
        kind: 'text',
        group: SETTINGS_ADVANCED_GROUP,
        title: '每日调用上限',
        description: '第一层与第二层共用；超了停到次日。',
        min: 1,
        numeric: true,
        integer: true,
        order: 100,
    },
    {
        key: 'subagent',
        kind: 'toggle',
        group: SETTINGS_ADVANCED_GROUP,
        title: '子代理也沉淀',
        description: '默认关闭：子代理的对话是父任务的过程，写进记忆只会污染。',
        order: 110,
    },
    {
        key: 'redact',
        kind: 'toggle',
        group: SETTINGS_ADVANCED_GROUP,
        title: '敏感串打码',
        description: '写入前按正则扫描密钥/手机号/身份证/卡号；关掉不建议（主插件闸口仍会兜底）。',
        order: 120,
    },
    {
        key: 'gateEnabled',
        kind: 'toggle',
        group: SETTINGS_ADVANCED_GROUP,
        title: '结论质量闸口',
        description: '落盘前用确定性规则丢掉空壳（「暂无」）、过程叙述（「我先」）、太短、同批重复、'
            + '缺时点的状态断言。规则是启发式，误杀时关掉即可整批放行（runlog 也不再记 gate 计数）。',
        order: 125,
    },
    {
        key: 'crossPoolDedup',
        kind: 'toggle',
        group: SETTINGS_ADVANCED_GROUP,
        title: '跨池近重复拦截',
        description: '落盘前先和现有 FACT / 项目记忆条目比对：完全相同或相似度 ≥ 95% 的结论直接丢弃，'
            + '并计入闸口的「跨池近重复」；相似度 45%–95% 的仍交给模型裁决（放行，宁可漏杀不可误杀）。'
            + '池为空或打分异常一律放行。上面「结论质量闸口」关掉时本项也不生效。'
            + '注意：这一项只管「字面完全重复」，语义近义改写由下面的「近重复模型裁决」负责。',
        order: 126,
    },
    {
        /**
         * 0.7.0 新增：语义重复只能让模型判。
         *
         * 现场：一次运行往项目 MEMORY 塞了 6 条近义改写。两条统计路都证伪——字符 2-gram
         * Dice 与 BM25 归一化对「语义重复」的打分反而比「一条真新结论」还低。于是加这一次
         * 小调用（一批候选一起判，最多 12 条，512 输出上限、最低推理档），判重复的改判
         * NOOP 并记 `model-near-duplicate`；模型没接线 / 报错 / 返回非 JSON 一律全部放行。
         */
        key: 'dedupeModel',
        kind: 'toggle',
        group: SETTINGS_ADVANCED_GROUP,
        title: '近重复模型裁决',
        description: '默认开。每次沉淀多花一次小调用：把本批结论和「同作用域 2 条 + 另一作用域 2 条」已有条目一起交给模型，'
            + '判断是不是「同一事实的等价或上下位改写」，是就改判 NOOP（记 model-near-duplicate），'
            + '不写入。统计阈值在这件事上已用真实数据证伪，所以只能问模型；判重失败一律全部放行，'
            + '不会挡住本次沉淀。关掉即回到旧行为（更省一次调用，但近义改写会重复写）。',
        order: 129,
    },
    {
        key: 'supersedeOnUpdate',
        kind: 'toggle',
        group: SETTINGS_ADVANCED_GROUP,
        title: '改写走失效标记',
        description: '改写已有条目时先写入新正文，成功后才把旧条目标记为失效（只加行尾注释，'
            + '原文保留可审计、可恢复）。任一步失败退回原子替换；写不进新条目时绝不标记旧条目失效。'
            + '主插件低于支持失效标记的版本时自动按原子替换走。',
        order: 127,
    },
    {
        /**
         * 0.4.0 新增（DESIGN §13）：截断重试。
         *
         * 现场：`max_tokens` 是「推理 + 正文」的总预算，思考把额度吃光时 `finish` 落在
         * `max-tokens`；抢救（补括号解析）也收不回来时，旧行为是整次 FAIL、一个字都不写。
         * 打开后会用同一份 prompt 再调一次，并请调用侧把推理等级压到模型支持的最低档。
         */
        key: 'retryOnTruncate',
        kind: 'toggle',
        group: SETTINGS_ADVANCED_GROUP,
        title: '截断后降推理等级重试',
        description: '默认开。输出被 max-tokens 截断、且「抢救已收到的正文」也救不出可用结论时，'
            + '用同一份 prompt 再调一次，并请调用侧把推理等级压到模型支持的最低档（通常是 off）。'
            + '思考 token 同样计入输出上限，所以这通常能一次救回来；重试只做一次、每次单独计超时，'
            + '仍失败则按原逻辑判本次失败（一个字都不写）。关掉即回到「截断就整次放弃」。',
        order: 128,
    },
    {
        /**
         * 0.3.2 新增：把「思考预算」和「正文预算」分开。
         *
         * 现场：6 轮 / 7926 字符的桶在推理等级 high 下跑了 50.8s，finish 是
         * `max-tokens`，`LLM_TRUNCATED`，一个字都没写——8192 的额度大半喂了思考。
         * 沉淀是机械抽取，`low` 就够；模型不支持推理时这个键会被调用侧丢掉，不会失败。
         */
        key: 'reasoningEffort',
        kind: 'select',
        lowercase: true,
        options: [
            { value: 'low', label: 'low（默认，省思考预算）' },
            { value: 'off', label: 'off（完全不思考，最省也最快）' },
            { value: 'high', label: 'high（宿主默认，容易吃光输出上限）' },
            { value: 'max', label: 'max（最难的任务用）' },
            { value: REASONING_EFFORT_AUTO, label: 'auto（不干预，交回宿主的模型默认）' },
        ],
        title: '沉淀调用的推理等级',
        description: '默认 low。宿主对推理模型默认是 high，沉淀这种「照对话抽结论」的活会把输出上限'
            + '的大半花在思考上，真实后果是 finish=max-tokens ⇒ LLM_TRUNCATED ⇒ 本次一个字都不写。'
            + '模型不支持推理（或只支持 off）时会自动降级，不会因此失败。',
        order: 133,
    },
    {
        /**
         * 0.3.x 补上：这个键从 0.2.1 起就是 Config 字段、也写进了 README 的设置页表，
         * 但一直没进 `SETTINGS_SPECS` —— 页面从不渲染它，等于「文档说能调、实际调不了」。
         * 默认 8192 已验证够用（6 轮 / 16390 字符的桶），只有换到输出更吝啬的模型时
         * 才需要动；调小了会被 max-tokens 截断并判 `LLM_TRUNCATED`（本次不写入）。
         */
        key: 'maxOutputTokens',
        kind: 'text',
        group: SETTINGS_ADVANCED_GROUP,
        title: '单次抽取输出上限（token）',
        description: '默认 8192（≥256）。低于模型实际需要的长度时，finish 会以 max-tokens 结束，'
            + '本次抽取判 LLM_TRUNCATED 并且一个字都不写。实测 8192 足够 6 轮 / 1.6 万字符的桶，'
            + '没有明确理由不要下调。',
        min: 256,
        numeric: true,
        integer: true,
        order: 134,
    },
    {
        key: 'callTimeoutMs',
        kind: 'text',
        group: SETTINGS_ADVANCED_GROUP,
        title: '单次调用超时（毫秒）',
        description: '默认 120000（120 秒）。超时后底层请求会被 abort（不会继续烧额度）。'
            + '中转/长上下文模型经常要一分钟以上，20 秒容易把正常调用判成超时。',
        min: 5000,
        numeric: true,
        integer: true,
        order: 135,
    },
    {
        key: 'pendingMaxAgeDays',
        kind: 'text',
        group: SETTINGS_ADVANCED_GROUP,
        title: '暂存最长保留天数',
        description: '超过该天数仍未消费的回合直接丢弃并记 runlog（防死信堆积）。',
        min: 1,
        numeric: true,
        integer: true,
        order: 130,
    },
    {
        key: 'idleScanMinutes',
        kind: 'text',
        group: SETTINGS_ADVANCED_GROUP,
        title: '兜底扫描间隔（分钟）',
        description: '补漏事件、补重启后的未消费回合。',
        min: 1,
        numeric: true,
        integer: true,
        order: 140,
    },
    {
        key: 'provider',
        kind: 'text',
        group: SETTINGS_ADVANCED_GROUP,
        title: 'provider 覆盖',
        description: '留空 = 沿用会话最近一次 route。',
        order: 150,
    },
    {
        key: 'model',
        kind: 'text',
        group: SETTINGS_ADVANCED_GROUP,
        title: 'model 覆盖',
        description: '留空 = 沿用会话最近一次 route。',
        order: 160,
    },
];

const SPEC_BY_KEY = new Map(SETTINGS_SPECS.map((spec) => [spec.key, spec]));

/**
 * 这一项是不是**数字项**。
 *
 * A0 的缺陷（M1 修掉）：`text` 分支把任何非空值都当数字解析，于是设置页给
 * `provider` 填 `workbuddy-cn` 会抛「需要一个数字」，`provider` / `model` 永远写不进去。
 *
 * 判据用「声明式元数据」而不是硬编码键名：数字项一定带 `min` / `integer` / `numeric`
 * 之一；三个都读一遍是为了**漏标也不至于把数字项当字符串存**（那样 `minTurns`
 * 会变成字符串 `'6'`，`Number.isFinite` 判断的地方全都要炸）。
 */
function isNumericSpec(spec) {
    return spec.numeric === true || spec.integer === true || spec.min !== undefined || spec.max !== undefined;
}

/**
 * 把页面原始值转成合法值。不合法**抛错**（页面保留旧值并显示原因）。
 *
 * @param {string} key
 * @param {unknown} raw
 * @returns {boolean | number | string}
 */
export function coerceSetting(key, raw) {
    const spec = SPEC_BY_KEY.get(key);
    if (spec === undefined) throw new Error(`未知的设置项：${key}`);

    if (spec.kind === 'toggle') {
        if (typeof raw !== 'boolean') throw new Error(`「${spec.title}」只接受开/关`);
        return raw;
    }
    if (spec.kind === 'select') {
        const trimmed = String(raw ?? '').trim();
        // `lowercase: true` 的项（档位）容忍大小写：手改 settings.json 写成 "Observe"
        // 也不该被当成坏值丢掉（丢掉会静默回落 auto，那和「保持影子」恰好相反）。
        const value = spec.lowercase === true ? trimmed.toLowerCase() : trimmed;
        if (!spec.options.some((option) => option.value === value)) throw new Error(`「${spec.title}」不接受「${value}」`);
        return value;
    }

    // 字符串项（`provider` / `model`）：留空是合法的（= 沿用会话 route），其余原样去空白。
    if (!isNumericSpec(spec)) {
        if (raw === null || raw === undefined) return '';
        if (typeof raw === 'boolean') throw new Error(`「${spec.title}」需要一个字符串`);
        return String(raw).trim();
    }

    // 数字项：留空也合法（清空覆盖），否则必须是非负数字/整数且在 [min, max] 内。
    if (typeof raw === 'string' && raw.trim() === '') return '';
    let value;
    if (typeof raw === 'number') value = raw;
    else if (typeof raw === 'string') value = Number(raw.trim());
    else throw new Error(`「${spec.title}」需要一个数字`);
    if (!Number.isFinite(value)) throw new Error(`「${spec.title}」需要一个数字`);
    if (spec.integer === true && !Number.isInteger(value)) throw new Error(`「${spec.title}」必须是整数`);
    if (spec.min !== undefined && value < spec.min) throw new Error(`「${spec.title}」不能小于 ${spec.min}`);
    if (spec.max !== undefined && value > spec.max) throw new Error(`「${spec.title}」不能大于 ${spec.max}`);
    return value;
}

/**
 * 读覆盖层；坏文件 / 坏值都当「没设过」（一次手改不该让插件炸掉）。
 *
 * @param {string} [file]
 * @returns {Record<string, boolean | number | string>}
 */
export function readConsolidateOverrides(file = consolidateOverridesPath()) {
    let raw;
    try {
        raw = readFileSync(file, 'utf8');
    } catch {
        return {};
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return {};
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};

    const out = {};
    for (const spec of SETTINGS_SPECS) {
        if (!Object.prototype.hasOwnProperty.call(parsed, spec.key)) continue;
        try {
            out[spec.key] = coerceSetting(spec.key, parsed[spec.key]);
        } catch {
            /* 坏值跳过 */
        }
    }
    return out;
}

/**
 * 整份原子写入覆盖层。
 *
 * @param {Record<string, any>} overrides
 * @param {string} [file]
 */
export function writeConsolidateOverrides(overrides, file = consolidateOverridesPath()) {
    mkdirSync(consolidateDir(), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, `${JSON.stringify(overrides, null, 2)}\n`, 'utf8');
    renameWithRetry(tmp, file);
}

/**
 * 把覆盖层合并进运行时 config（原地改，监听器持有同一对象引用）。
 *
 * @param {Record<string, any>} config
 * @param {Record<string, any>} overrides
 * @returns {Record<string, any>}
 */
export function applyConsolidateOverrides(config, overrides) {
    for (const [key, value] of Object.entries(overrides ?? {})) {
        if (!SPEC_BY_KEY.has(key)) continue;
        config[key] = value;
    }
    return config;
}

/**
 * 造设置项（值从运行时 config 现取）。
 *
 * @param {{
 *   config: Record<string, any>,
 *   pendingDir: string,
 *   cursorFile: string,
 *   onChange: (key: string, value: unknown) => void | Promise<void>,
 * }} options
 * @returns {Array<Record<string, any>>}
 */
export function createSettingItems(options) {
    const { config, pendingDir, cursorFile, onChange } = options;

    const items = SETTINGS_SPECS.map((spec) => ({
        id: `consolidate.${spec.key}`,
        group: spec.group ?? SETTINGS_GROUP,
        title: spec.title,
        description: spec.description,
        kind: spec.kind,
        options: spec.options,
        order: spec.order,
        value: spec.kind === 'toggle'
            ? config[spec.key] === true
            : String(config[spec.key] ?? ''),
        onChange: (value) => onChange(spec.key, value),
    }));

    items.push({
        id: 'consolidate.pendingDir',
        group: SETTINGS_GROUP,
        title: '暂存目录',
        description: '只读：L0 暂存与游标都在这里，不进项目目录。',
        kind: 'readonly',
        order: 200,
        value: pendingDir,
    });
    items.push({
        id: 'consolidate.cursorFile',
        group: SETTINGS_GROUP,
        title: '游标文件',
        description: '只读：按「工作区:会话」记已消费回合。',
        kind: 'readonly',
        order: 210,
        value: cursorFile,
    });

    return items;
}
