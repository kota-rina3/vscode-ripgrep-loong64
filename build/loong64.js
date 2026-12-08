#!/usr/bin/env node
// @ts-check
'use strict';

/**
 * LoongArch64 支持补丁（幂等，可重复执行）。
 *
 * 背景：
 *   microsoft/ripgrep-prebuilt 只发布 x64/arm64/arm/ppc64le/riscv64/s390x/ia32，
 *   没有 loongarch64。本 fork 自己构建并发布该目标的二进制，因此需要三处调整：
 *
 *   1) build/platforms.js        —— 追加 loong64 平台条目，并用 repo 字段指向本仓库；
 *   2) build/prepare-binaries.js —— 下载 URL 支持 `platform.repo || REPO` 覆盖来源仓库；
 *   3) binaries.lock.json        —— 写入该目标的 version + sha256（下载时会校验）。
 *
 * 目录名遵循 `${process.platform}-${process.arch}`：龙芯上的 Node 报
 * `linux` + `loong64`，所以 cpu 字段必须是 loong64，产物落在
 * packages/ripgrep-linux-loong64/bin/rg。
 *
 * 用法：
 *   node build/loong64.js patch --repo kota-rina3/vscode-ripgrep-loong64 --release-tag v15.0.1
 *   node build/loong64.js lock  --release-tag v15.0.1 --sha256 <tarball 的 sha256>
 *   node build/loong64.js both  --repo ... --release-tag ... --sha256 ...   # 一步到位
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PLATFORMS_JS = path.join(ROOT, 'build', 'platforms.js');
const PREPARE_JS = path.join(ROOT, 'build', 'prepare-binaries.js');
const LOCK_PATH = path.join(ROOT, 'binaries.lock.json');

const TARGET = 'loongarch64-unknown-linux-gnu';
const CPU = 'loong64';

/** @param {string} msg */
function fail(msg) {
    console.error(`[loong64] 失败：${msg}`);
    process.exit(1);
}

/** @param {string} msg */
function info(msg) {
    console.log(`[loong64] ${msg}`);
}

/**
 * 极简参数解析：只支持 `--key value` 与裸 `--key`。
 * @param {string[]} argv
 * @returns {Record<string, string>}
 */
function parseArgs(argv) {
    /** @type {Record<string, string>} */
    const out = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (!a.startsWith('--')) continue;
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
            out[a.slice(2)] = 'true';
        } else {
            out[a.slice(2)] = next;
            i++;
        }
    }
    return out;
}

/** @param {string} p */
function readFile(p) {
    if (!fs.existsSync(p)) fail(`文件不存在：${p}`);
    return fs.readFileSync(p, 'utf8');
}

/**
 * @param {string} p
 * @param {string} content
 * @returns {boolean} 是否真的写了
 */
function writeIfChanged(p, content) {
    const prev = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
    if (prev === content) return false;
    fs.writeFileSync(p, content);
    return true;
}

/**
 * 把 `const NAME = '...';` 的值替换掉；不存在则原样返回。
 * @param {string} text
 * @param {string} name
 * @param {string} value
 * @returns {string}
 */
function upsertConst(text, name, value) {
    const re = new RegExp(`(const ${name} = )'[^']*';`);
    if (!re.test(text)) return text;
    return text.replace(re, (_m, head) => `${head}'${value}';`);
}

/**
 * 1) build/platforms.js
 * @param {{ repo: string; releaseTag: string }} opts
 * @returns {boolean}
 */
function patchPlatformsJs(opts) {
    let text = readFile(PLATFORMS_JS);

    // JSDoc 类型补可选 repo 字段，避免 // @ts-check 报错
    const DOC_OLD = '{ os: NodeJS.Platform; cpu: string; target: string; version: string }';
    const DOC_NEW = '{ os: NodeJS.Platform; cpu: string; target: string; version: string; repo?: string }';
    if (text.includes(DOC_OLD)) {
        text = text.split(DOC_OLD).join(DOC_NEW);
    }

    // 常量块：插在 platforms 数组的 JSDoc 之前
    const docAnchor = text.indexOf('/** @type {Array<{');
    const anchor = docAnchor !== -1 ? docAnchor : text.indexOf('const platforms = [');
    if (anchor === -1) fail('platforms.js 结构变化：找不到 platforms 数组声明');

    if (!text.includes('const LOONG64_REPO')) {
        const block = [
            '// LoongArch64 由本 fork 自行构建并发布：microsoft/ripgrep-prebuilt 不含该目标的资产，',
            '// 因此平台条目用 repo 字段覆盖下载来源（见 build/prepare-binaries.js）。',
            `const LOONG64_REPO = '${opts.repo}';`,
            `const LOONG64_VERSION = '${opts.releaseTag}';`,
            '',
            '',
        ].join('\n');
        text = text.slice(0, anchor) + block + text.slice(anchor);
    } else {
        text = upsertConst(text, 'LOONG64_REPO', opts.repo);
        text = upsertConst(text, 'LOONG64_VERSION', opts.releaseTag);
    }

    // 平台条目：插在 platforms 数组的收尾 `];` 之前
    if (!text.includes(`target: '${TARGET}'`)) {
        const start = text.indexOf('const platforms = [');
        if (start === -1) fail('platforms.js 结构变化：找不到 platforms 数组');
        const end = text.indexOf('\n];', start);
        if (end === -1) fail('platforms.js 结构变化：找不到 platforms 数组的收尾');
        const entry =
            `    { os: 'linux',  cpu: '${CPU}', target: '${TARGET}', ` +
            `version: LOONG64_VERSION, repo: LOONG64_REPO },`;
        text = text.slice(0, end) + '\n' + entry + text.slice(end);
    }

    return writeIfChanged(PLATFORMS_JS, text);
}

/**
 * 2) build/prepare-binaries.js —— 下载 URL 允许平台条目覆盖仓库
 * @returns {boolean}
 */
function patchPrepareJs() {
    const text = readFile(PREPARE_JS);
    const OLD_URL = 'https://github.com/${REPO}/releases/download/${platform.version}/${assetName}';
    const NEW_URL = 'https://github.com/${platform.repo || REPO}/releases/download/${platform.version}/${assetName}';

    if (text.includes(NEW_URL)) {
        info('prepare-binaries.js 已支持 repo 覆盖，跳过');
        return false;
    }
    if (!text.includes(OLD_URL)) {
        fail('prepare-binaries.js 结构变化：找不到下载 URL 模板，请手工核对后再重试');
    }
    // 用函数式替换，避免 NEW_URL 里的 $ 被当作替换模式
    const next = text.replace(OLD_URL, () => NEW_URL);
    return writeIfChanged(PREPARE_JS, next);
}

/**
 * 3) binaries.lock.json —— 写入/刷新 loongarch64 条目（保持键排序，格式与上游 writeLockfile 一致）
 * @param {{ releaseTag: string; sha256: string }} opts
 * @returns {boolean}
 */
function upsertLock(opts) {
    const lock = JSON.parse(readFile(LOCK_PATH));
    const next = {
        ...lock,
        [TARGET]: { version: opts.releaseTag, sha256: opts.sha256 },
    };
    const sorted = Object.fromEntries(Object.keys(next).sort().map(k => [k, next[k]]));
    return writeIfChanged(LOCK_PATH, JSON.stringify(sorted, null, 2) + '\n');
}

function main() {
    const argv = process.argv.slice(2);
    const cmd = argv[0];
    const opts = parseArgs(argv.slice(1));

    if (!cmd || !['patch', 'lock', 'both'].includes(cmd)) {
        fail('用法：node build/loong64.js <patch|lock|both> [--repo owner/name] [--release-tag vX.Y.Z] [--sha256 <hex>]');
    }

    if (cmd === 'patch' || cmd === 'both') {
        const repo = opts.repo;
        const releaseTag = opts['release-tag'];
        if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo)) fail('--repo 需要是 owner/name 形式');
        if (!releaseTag || !/^v?\d+\.\d+\.\d+/.test(releaseTag)) fail('--release-tag 需要形如 v15.0.1');

        const a = patchPlatformsJs({ repo, releaseTag });
        info(a ? 'build/platforms.js 已更新' : 'build/platforms.js 无需改动');
        const b = patchPrepareJs();
        info(b ? 'build/prepare-binaries.js 已更新' : 'build/prepare-binaries.js 无需改动');
    }

    if (cmd === 'lock' || cmd === 'both') {
        const releaseTag = opts['release-tag'];
        const sha256 = opts.sha256;
        if (!releaseTag) fail('--release-tag 必填');
        if (!sha256 || !/^[0-9a-f]{64}$/i.test(sha256)) fail('--sha256 需要是 64 位十六进制摘要');
        const c = upsertLock({ releaseTag, sha256: sha256.toLowerCase() });
        info(c ? `binaries.lock.json 已写入 ${TARGET}` : 'binaries.lock.json 无需改动');
    }

    info('完成');
}

main();
