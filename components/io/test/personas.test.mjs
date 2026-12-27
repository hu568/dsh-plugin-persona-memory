/**
 * 回归测试：角色库读写（lib/personas.js）。
 *
 * 钉住磁盘契约（主插件也不许被本插件破坏）：
 *   1. slugify / uniquePersonaId 的 id 生成规则（中文名压不出字符、冲突加 -2）；
 *   2. createPersonaFromCard 落的五个文件、公共字段、历史侧车；绝不覆盖已有角色；
 *   3. readPersonaCard 往返（name/description/soul/user/sectionOrder/history）；
 *   4. isPersonaDir 拒绝角色库之外的路径与 '../x'（越界防护）；
 *   5. scanPersonas 排序（.personas-order）与 activePersonaId 的兜底链。
 *
 * 跑法：node test/personas.test.mjs
 */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, makeChecker, makeTempHome, seedPersona } from './_helpers.mjs';

const home = makeTempHome('personas');
const personas = await import('../lib/personas.js');
const { check, finish } = makeChecker();

const personasDir = join(home, 'personas');
const read = (id, file) => readFileSync(join(personasDir, id, file), 'utf8');

/* ────────────────────────────── slugify / uniquePersonaId ────────────────────────────── */

await check('slugify：英文小写、空格与符号折中横线、首尾不留横线', () => {
    assert.equal(personas.slugify('Alice'), 'alice');
    assert.equal(personas.slugify('Hello World'), 'hello-world');
    assert.equal(personas.slugify('  Foo  Bar  '), 'foo-bar');
    assert.equal(personas.slugify('a--b'), 'a-b');
    assert.equal(personas.slugify('X_Y'), 'x-y');
    assert.equal(personas.slugify('Agent-007'), 'agent-007');
    assert.equal(personas.slugify('a/b:c'), 'a-b-c');
});

await check('slugify：中文名压不出字符 → 空串；超长截到 48 且不留尾横线', () => {
    assert.equal(personas.slugify('张三'), '', '中文字符全被折掉，应返回空串交给调用方兜底');
    assert.equal(personas.slugify(''), '');
    assert.equal(personas.slugify(null), '');
    assert.equal(personas.slugify(undefined), '');
    assert.equal(personas.slugify('a'.repeat(50)), 'a'.repeat(48));
    // 第 48 个字符是横线时必须削掉，否则 id 不合法（validPersonaId 要求 [a-z0-9-] 且首字符是字母数字）
    assert.equal(personas.slugify('a'.repeat(47) + '-bbb'), 'a'.repeat(47));
});

await check('uniquePersonaId：无冲突用 base，冲突加 -2 / -3，中文名兜底 persona', () => {
    const root = join(home, 'unique');
    mkdirSync(root, { recursive: true });
    assert.equal(personas.uniquePersonaId('Alice', root), 'alice');
    mkdirSync(join(root, 'alice'), { recursive: true });
    assert.equal(personas.uniquePersonaId('Alice', root), 'alice-2');
    mkdirSync(join(root, 'alice-2'), { recursive: true });
    assert.equal(personas.uniquePersonaId('Alice', root), 'alice-3');
    assert.equal(personas.uniquePersonaId('张三', root), 'persona');
    mkdirSync(join(root, 'persona'), { recursive: true });
    assert.equal(personas.uniquePersonaId('张三', root), 'persona-2');
});

await check('uniquePersonaId：默认根是 personasDir（不在 $DSH_HOME/personas 里造目录）', () => {
    const id = personas.uniquePersonaId('Ghost');
    assert.equal(id, 'ghost');
    assert.equal(existsSync(join(personasDir, 'ghost')), false, 'uniquePersonaId 只判冲突，不许落盘');
});

/* ────────────────────────────── createPersonaFromCard ────────────────────────────── */

const alice = personas.createPersonaFromCard({
    name: 'Alice',
    text: '# SOUL\n你是 Alice。',
    description: '简介',
    user: '用户档案',
    sectionOrder: 2,
    history: { text: '旧对话', lockedAt: 1700000000999 },
    source: 'card:a.json',
});

await check('createPersonaFromCard：五个文件落齐，内容按契约（yml/SOUL/USER/meta/history）', () => {
    assert.equal(alice.id, 'alice');
    assert.equal(alice.name, 'Alice');
    assert.equal(alice.hasHistory, true);
    const files = readdirSync(join(personasDir, 'alice')).sort();
    assert.deepEqual(files, ['.persona-card.json', '.persona-history.txt', 'SOUL.md', 'USER.md', 'persona.yml'].sort());
    assert.equal(read('alice', 'persona.yml'), 'name: Alice\ndescription: 简介\n');
    assert.equal(read('alice', 'SOUL.md'), '# SOUL\n你是 Alice。\n', '正文末尾必须补一个换行');
    assert.equal(read('alice', 'USER.md'), '用户档案\n');
    assert.equal(read('alice', '.persona-history.txt'), '旧对话\n');
    const meta = JSON.parse(read('alice', '.persona-card.json'));
    assert.equal(meta.source, 'card:a.json');
    assert.equal(meta.format, 'dsh-persona-select/personas');
    assert.equal(meta.version, 1);
    assert.ok(Number.isFinite(Date.parse(meta.importedAt)));
    assert.equal(meta.sectionOrder, 2);
    assert.equal(meta.historyLockedAt, 1700000000999);
});

await check('createPersonaFromCard：没有历史就删掉历史侧车，USER 缺省用模板', () => {
    const bob = personas.createPersonaFromCard({ name: 'Bob', text: 'Body' });
    assert.equal(bob.id, 'bob');
    assert.equal(bob.hasHistory, false);
    assert.equal(existsSync(join(personasDir, 'bob', '.persona-history.txt')), false);
    assert.ok(read('bob', 'USER.md').startsWith('# USER.md'), '没有用户档案时落模板');
    const meta = JSON.parse(read('bob', '.persona-card.json'));
    assert.equal(meta.source, 'persona-card', '缺省来源标记');
    assert.equal(meta.sectionOrder, null);
    assert.equal(meta.historyLockedAt, null);
});

await check('createPersonaFromCard：同名再导入加 -2，绝不覆盖已有角色', () => {
    const beforeSoul = read('alice', 'SOUL.md');
    const beforeYml = read('alice', 'persona.yml');
    const again = personas.createPersonaFromCard({ name: 'Alice', text: '另一份正文' });
    assert.equal(again.id, 'alice-2');
    assert.equal(read('alice', 'SOUL.md'), beforeSoul, '原始角色的 SOUL.md 一个字节都不能变');
    assert.equal(read('alice', 'persona.yml'), beforeYml);
    assert.equal(read('alice-2', 'SOUL.md'), '另一份正文\n');
});

await check('createPersonaFromCard：空 name / 空 text 一律抛错且不落目录', () => {
    assert.throws(() => personas.createPersonaFromCard({ name: '', text: 'x' }), /name 为空/);
    assert.throws(() => personas.createPersonaFromCard({ name: '   ', text: 'x' }), /name 为空/);
    assert.throws(() => personas.createPersonaFromCard({ name: 'X', text: '' }), /text（角色正文）为空/);
    assert.throws(() => personas.createPersonaFromCard({ name: 'X', text: '  \r\n ' }), /text（角色正文）为空/);
    for (const id of ['x', 'name']) assert.equal(existsSync(join(personasDir, id)), false, '失败的导入不该留下目录');
});

await check('createPersonaFromCard：中文名兜底成 persona，name 截到 40 字', () => {
    const zh = personas.createPersonaFromCard({ name: '张三', text: '中文名' });
    assert.equal(zh.id, 'persona');
    assert.equal(zh.name, '张三');
    const long = personas.createPersonaFromCard({ name: 'n'.repeat(50), text: 'long' });
    assert.equal(long.name.length, 40);
    assert.equal(long.id, 'n'.repeat(40));
});

await check('createPersonaFromCard：CRLF 正文归一成 LF（不让 Windows 换行漏进 SOUL.md）', () => {
    const crlf = personas.createPersonaFromCard({ name: 'CRLF', text: 'a\r\nb\r\nc' });
    assert.equal(read(crlf.id, 'SOUL.md'), 'a\nb\nc\n');
});

/* ────────────────────────────── readPersonaCard ────────────────────────────── */

await check('readPersonaCard：往返拿到 name/description/soul/user/sectionOrder/history', () => {
    assert.deepEqual(personas.readPersonaCard('alice'), {
        id: 'alice',
        name: 'Alice',
        description: '简介',
        soul: '# SOUL\n你是 Alice。',
        user: '用户档案',
        sectionOrder: 2,
        history: { text: '旧对话', lockedAt: 1700000000999 },
    });
    const bob = personas.readPersonaCard('bob');
    assert.equal(bob.history, null);
    assert.equal(bob.sectionOrder, null);
    assert.equal(bob.description, '');
});

await check('readPersonaCard：不存在的 id / 越界路径 → null', () => {
    assert.equal(personas.readPersonaCard('nope'), null);
    assert.equal(personas.readPersonaCard('../escape'), null);
    assert.equal(personas.readPersonaCard('..'), null);
});

await check('readPersonaCard：sectionOrder 是 follow 时原样带回；坏 meta 当没有', () => {
    seedPersona(home, 'ordered', { name: 'Ordered', soul: 'S', cardMeta: { sectionOrder: 'follow', historyLockedAt: 123 } });
    assert.equal(personas.readPersonaCard('ordered').sectionOrder, 'follow');
    assert.equal(personas.readPersonaCard('ordered').history, null, '没有历史正文时 history 必须是 null');
    seedPersona(home, 'badmeta', { name: 'BadMeta', soul: 'S', historyText: 'h\n' });
    writeFileSync(join(personasDir, 'badmeta', '.persona-card.json'), '{不是 json', 'utf8');
    const card = personas.readPersonaCard('badmeta');
    assert.equal(card.sectionOrder, null);
    assert.equal(card.history.lockedAt, null);
    assert.equal(card.history.text, 'h');
});

await check('createPersonaFromCard：description 含冒号时 yml 仍能往返', () => {
    const created = personas.createPersonaFromCard({ name: 'QM', text: 'S', description: 'a: b' });
    assert.equal(personas.readPersonaCard(created.id).description, 'a: b');
    assert.equal(personas.readPersonaCard(created.id).name, 'QM');
});

await check('persona.yml 编解码：危险标量加引号、多行折成一行、未知行忽略', () => {
    const roundtrip = (value) => personas.parsePersonaYml(personas.personaYmlText(value, value)).name;
    for (const value of ['Alice', '张三 三', '- 中横线开头', '#井号开头', 'a: b', '>block', '@at', '100']) {
        assert.equal(roundtrip(value), value, '往返丢了：' + JSON.stringify(value));
    }
    assert.equal(personas.yamlScalar('line1\nline2'), 'line1 line2', 'YAML 标量不能跨行，必须折成一行');
    assert.equal(personas.yamlScalar('  a  '), 'a');
    assert.deepEqual(personas.parsePersonaYml('name: A\nunknown: X\ndescription: D\n'), { name: 'A', description: 'D' });
    assert.deepEqual(personas.parsePersonaYml(''), { name: '', description: '' });
    assert.deepEqual(personas.parsePersonaYml(null), { name: '', description: '' });
    assert.equal(personas.personaYmlText('A', ''), 'name: A\ndescription: \n');
    assert.equal(personas.ensureTrailingNewline('x'), 'x\n');
    assert.equal(personas.ensureTrailingNewline('x\n'), 'x\n', '已有换行不该重复补');
});

await check('磁盘契约常量：文件名与上限不可漂移（主插件按同名读写）', () => {
    assert.equal(personas.PERSONA_FILE, 'persona.yml');
    assert.equal(personas.SOUL_FILE, 'SOUL.md');
    assert.equal(personas.USER_FILE, 'USER.md');
    assert.equal(personas.ACTIVE_FILE, '.active');
    assert.equal(personas.ORDER_FILE, '.personas-order');
    assert.equal(personas.CARD_META_FILE, '.persona-card.json');
    assert.equal(personas.CARD_HISTORY_FILE, '.persona-history.txt');
    assert.equal(personas.MAX_PERSONA_NAME, 40);
    assert.ok(personas.soulTemplate('X').startsWith('# SOUL.md — X'), '新建角色模板要带角色名');
    assert.ok(personas.userTemplate().startsWith('# USER.md'));
    assert.equal(personas.dshHome(), home, 'DSH_HOME 覆盖要生效（隔离的前提）');
    assert.equal(personas.personasDir(), join(home, 'personas'));
    assert.equal(personas.cardsDir(), join(home, 'persona-cards'));
});

/* ────────────────────────────── isPersonaDir（越界防护） ────────────────────────────── */

await check('isPersonaDir：角色库内认、根目录与库外不认', () => {
    assert.equal(personas.isPersonaDir(join(personasDir, 'alice')), true);
    assert.equal(personas.isPersonaDir(personasDir), false, '角色库根目录本身不是角色');
    assert.equal(personas.isPersonaDir(join(personasDir, 'nope')), false);
    // 角色库之外的目录，即便带着 persona.yml 也不认
    const escape = join(home, 'escape');
    mkdirSync(escape, { recursive: true });
    writeFileSync(join(escape, 'persona.yml'), 'name: escape\n', 'utf8');
    assert.equal(personas.isPersonaDir(escape), false);
    assert.equal(personas.isPersonaDir(join(personasDir, '..', 'escape')), false, '../x 必须被挡住');
    assert.equal(personas.isPersonaDir(join(home, 'personas-other', 'x')), false, '前缀相近的兄弟目录也不认');
});

/* ────────────────────────────── scanPersonas / activePersonaId ────────────────────────────── */

await check('scanPersonas：按 .personas-order 排序，未列出的按名字排后面', () => {
    writeFileSync(join(personasDir, '.personas-order'), JSON.stringify(['ordered', 'bob']), 'utf8');
    const ids = personas.scanPersonas().map((persona) => persona.id);
    assert.deepEqual(ids.slice(0, 2), ['ordered', 'bob'], '排序表里的顺序优先');
    assert.ok(ids.includes('alice') && ids.includes('badmeta'));
    assert.equal(ids.filter((id) => id === 'ordered').length, 1, '不该重复列出');
});

await check('scanPersonas：坏排序文件不崩；非角色目录不列；非规范 id 与主插件同口径列出来', () => {
    writeFileSync(join(personasDir, '.personas-order'), '{坏 json', 'utf8');
    mkdirSync(join(personasDir, 'not-a-persona'), { recursive: true });
    mkdirSync(join(personasDir, 'BAD_ID'), { recursive: true });
    writeFileSync(join(personasDir, 'BAD_ID', 'persona.yml'), 'name: bad\n', 'utf8');
    const ids = personas.scanPersonas().map((persona) => persona.id);
    assert.equal(ids.includes('not-a-persona'), false, '没有 persona.yml 的目录不算角色');
    // 口径与主插件 scanPersonas 一致：有 persona.yml 就列出来，不按 id 形态过滤。
    // 反过来（按 validPersonaId 过滤）会让历史遗留的非规范 id 在本插件里凭空消失、再也导不出去。
    assert.equal(ids.includes('BAD_ID'), true, '带 persona.yml 的非规范 id 目录仍须列出（改回过滤就是回归）');
    assert.equal(personas.validPersonaId('BAD_ID'), false, 'validPersonaId 只是形态校验，不再用于过滤列表');
    assert.equal(personas.readPersonaCard('BAD_ID').name, 'bad', '列出来的角色必须是可读的');
    assert.ok(ids.includes('alice'));
});

await check('activePersonaId：.active 有效则用它，无效回落到 default，再无则第一个', () => {
    writeFileSync(join(personasDir, '.active'), 'alice\n', 'utf8');
    assert.equal(personas.activePersonaId(), 'alice');
    writeFileSync(join(personasDir, '.active'), 'ghost\n', 'utf8');
    const fallback = personas.activePersonaId();
    assert.notEqual(fallback, 'ghost', '.active 指向不存在的角色时必须回落');
    assert.ok(fallback !== '');
    personas.createPersonaFromCard({ name: 'default', text: '默认角色' });
    writeFileSync(join(personasDir, '.active'), 'ghost\n', 'utf8');
    assert.equal(personas.activePersonaId(), 'default', '有 default 角色时优先回落到它');
});

await check('activePersonaId：空角色库返回空串', () => {
    const previous = process.env.DSH_HOME;
    const other = makeTempHome('personas-empty');
    try {
        assert.equal(personas.activePersonaId(), '');
        assert.deepEqual(personas.scanPersonas(), []);
    }
    finally {
        process.env.DSH_HOME = previous;
        cleanup(other);
    }
});

cleanup(home);
finish('personas');
