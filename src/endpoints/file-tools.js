import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serverDirectory } from '../server-directory.js';

/**
 * /api/file-tools —— 给聊天补全的工具调用提供只读本地文件能力：
 *   GET /list?path=            列目录
 *   GET /read?path=&offset=&limit=   按行区间读文本
 *   GET /search?q=&path=&limit=      全文子串检索
 * 路径解析限制在服务端目录与用户主目录内（防越狱），纯文本读取。
 */
export const router = express.Router();

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_FILES = 3000;
const MAX_MATCHES = 40;
const MAX_ENTRIES = 500;
const SKIP_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.zip', '.7z', '.rar',
    '.exe', '.msi', '.mp3', '.wav', '.ogg', '.mov', '.mp4', '.pdf', '.docx', '.doc', '.ico', '.svg']);

function bases() {
    return [serverDirectory, os.homedir()];
}

function resolveSafe(rel) {
    const cleaned = String(rel ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
    for (const base of bases()) {
        const p = path.resolve(base, cleaned);
        if (p === base || p.startsWith(base + path.sep)) {
            return p;
        }
    }
    const abs = path.resolve(cleaned);
    for (const base of bases()) {
        if (abs === base || abs.startsWith(base + path.sep)) {
            return abs;
        }
    }
    return null;
}

function readLines(p) {
    let buf;
    try {
        buf = fs.readFileSync(p);
    } catch {
        return null;
    }
    if (buf.length > MAX_FILE_BYTES) {
        buf = buf.subarray(0, MAX_FILE_BYTES);
    }
    return buf.toString('utf8').split(/\r?\n/);
}

router.get('/list', (request, response) => {
    const rel = request.query.path ?? '';
    const p = resolveSafe(rel);
    if (!p) {
        return response.status(400).json({ error: 'path out of scope', path: rel });
    }
    let st;
    try {
        st = fs.statSync(p);
    } catch {
        return response.status(404).json({ error: 'not found', path: rel });
    }
    if (!st.isDirectory()) {
        return response.json({ path: rel || '.', entries: [{ name: path.basename(p), type: 'file', size: st.size }], capped: false });
    }
    const entries = [];
    for (const name of fs.readdirSync(p)) {
        if (entries.length >= MAX_ENTRIES) {
            break;
        }
        try {
            const s = fs.statSync(path.join(p, name));
            entries.push({ name, type: s.isDirectory() ? 'dir' : 'file', size: s.size });
        } catch {
            /* 跳过不可读条目 */
        }
    }
    entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, 'zh') : a.type === 'dir' ? -1 : 1));
    return response.json({ path: rel || '.', entries, capped: entries.length >= MAX_ENTRIES });
});

router.get('/read', (request, response) => {
    const rel = request.query.path ?? '';
    const p = resolveSafe(rel);
    if (!p) {
        return response.status(400).json({ error: 'path out of scope', path: rel });
    }
    let st;
    try {
        st = fs.statSync(p);
    } catch {
        // 报错时附带父目录内容，让模型能自我纠正而不是死磕同一路径
        let siblings = [];
        try {
            siblings = fs.readdirSync(path.dirname(p)).slice(0, 60);
        } catch { /* 父目录也读不到就算了 */ }
        return response.status(404).json({ error: 'not found', path: rel, siblings });
    }
    if (!st.isFile()) {
        return response.status(400).json({ error: 'not a file', path: rel });
    }
    const offset = Math.max(0, parseInt(request.query.offset ?? '0', 10) || 0);
    const limit = Math.min(MAX_FILE_BYTES, Math.max(1, parseInt(request.query.limit ?? '400', 10) || 400));
    const lines = readLines(p);
    if (lines === null) {
        return response.status(500).json({ error: 'read failed', path: rel });
    }
    const slice = lines.slice(offset, offset + limit);
    return response.json({
        path: rel,
        total_lines: lines.length,
        offset,
        count: slice.length,
        truncated: offset + limit < lines.length,
        lines: slice,
    });
});

router.get('/search', (request, response) => {
    const q = String(request.query.q ?? '').trim();
    if (!q) {
        return response.status(400).json({ error: 'empty query' });
    }
    const rel = request.query.path ?? '';
    const p = resolveSafe(rel);
    if (!p) {
        return response.status(400).json({ error: 'path out of scope', path: rel });
    }
    const want = q.toLowerCase();
    const maxMatches = Math.min(MAX_MATCHES, Math.max(1, parseInt(request.query.limit ?? '20', 10) || 20));
    const matches = [];
    let scanned = 0;
    let capped = false;

    const scanFile = (file, relPath) => {
        const lines = readLines(file);
        if (!lines) {
            return;
        }
        for (let i = 0; i < lines.length && matches.length < maxMatches; i++) {
            const idx = lines[i].toLowerCase().indexOf(want);
            if (idx !== -1) {
                matches.push({ path: relPath, line_no: i + 1, text: lines[i].trim().slice(0, 240) });
            }
        }
    };

    const walk = (dir, relDir) => {
        if (scanned >= MAX_SCAN_FILES || matches.length >= maxMatches) {
            capped = true;
            return;
        }
        let names;
        try {
            names = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const ent of names) {
            if (matches.length >= maxMatches || scanned >= MAX_SCAN_FILES) {
                capped = true;
                break;
            }
            if (ent.name.startsWith('.')) {
                continue;
            }
            const full = path.join(dir, ent.name);
            const relPath = relDir ? `${relDir}/${ent.name}` : ent.name;
            if (ent.isDirectory()) {
                walk(full, relPath);
            } else if (!SKIP_EXT.has(path.extname(ent.name).toLowerCase())) {
                scanned++;
                scanFile(full, relPath);
            }
        }
    };

    let st;
    try {
        st = fs.statSync(p);
    } catch {
        return response.status(404).json({ error: 'not found', path: rel });
    }
    if (st.isFile()) {
        scanned = 1;
        scanFile(p, rel);
    } else if (st.isDirectory()) {
        walk(p, rel);
    }
    return response.json({ query: q, path: rel || '.', matches, scanned, capped });
});