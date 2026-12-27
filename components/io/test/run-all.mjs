#!/usr/bin/env node
/**
 * 回归测试入口：收集同目录下所有 *.test.mjs，逐个用 node 子进程跑，最后汇总。
 *
 * 为什么用子进程：每个用例都要把 process.env.DSH_HOME 指到自己的临时目录，
 * 同进程跑会互相污染；子进程还保证一个用例崩了不带走整轮。
 *
 * 跑法（在插件目录）：node test/run-all.mjs
 * 退出码：全绿 0，有任何失败 1。
 */
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const testDir = dirname(fileURLToPath(import.meta.url));
const files = readdirSync(testDir)
    .filter((file) => file.endsWith('.test.mjs'))
    .sort();

if (files.length === 0) {
    console.error('没有找到 *.test.mjs');
    process.exit(1);
}

const results = [];
const failures = [];
for (const file of files) {
    const name = file.replace(/\.test\.mjs$/, '');
    const startedAt = Date.now();
    const run = spawnSync(process.execPath, [join(testDir, file)], {
        stdio: 'pipe',
        encoding: 'utf8',
        env: process.env,
    });
    const ms = Date.now() - startedAt;
    const ok = run.status === 0;
    const output = (run.stdout ?? '') + (run.stderr ?? '');
    const summary = output
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => /^[✓✗] /.test(line))
        .pop();
    results.push({ name, ok, ms });
    if (!ok) failures.push({ name, output });
    console.log((ok ? '✓' : '✗') + ' ' + name + ' (' + ms + 'ms)' + (summary ? ' — ' + summary.replace(/^[✓✗] /, '') : ''));
}

const passed = results.filter((item) => item.ok).length;
console.log('');
console.log('共 ' + results.length + ' 个用例：通过 ' + passed + '，失败 ' + (results.length - passed));

if (failures.length > 0) {
    for (const failure of failures) {
        console.error('\n──── ' + failure.name + ' ────');
        console.error(failure.output.trim().split('\n').slice(-30).join('\n'));
    }
    process.exit(1);
}
