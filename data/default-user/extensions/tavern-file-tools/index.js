/* 文件工具 · File Tools
 * 给聊天补全模型注册只读本地文件工具（list_dir / read_file / search_text），
 * 像 opencode 那样让它自己翻小说、查资料再回答。
 * 服务端路由：/api/file-tools/{list,read,search}（src/endpoints/file-tools.js）。
 * 工具注册走 context.registerFunctionTool（ST ToolManager），
 * 生效前提：main_api = 聊天补全 且 oai_settings.function_calling 打开。
 */
const EXT = 'tavern-file-tools';
const LOG = '[FileTools]';
const DEFAULTS = {
    enabled: true,
    root: 'refs/novels',
    tools: { list: true, read: true, search: true },
    maxReadLines: 400,
};

let ctx = null;
let settings = null;
let uiBuilt = false;

function getCtx() {
    return (window.SillyTavern && typeof window.SillyTavern.getContext === 'function')
        ? window.SillyTavern.getContext()
        : null;
}

function loadSettings() {
    ctx = getCtx();
    if (!ctx) {
        return false;
    }
    ctx.extensionSettings = ctx.extensionSettings || {};
    settings = ctx.extensionSettings[EXT] || {};
    for (const [k, v] of Object.entries(DEFAULTS)) {
        if (settings[k] === undefined) {
            settings[k] = structuredClone(v);
        }
    }
    settings.tools = settings.tools || {};
    for (const [k, v] of Object.entries(DEFAULTS.tools)) {
        if (settings.tools[k] === undefined) {
            settings.tools[k] = v;
        }
    }
    ctx.extensionSettings[EXT] = settings;
    return true;
}

function save() {
    if (ctx && ctx.saveSettingsDebounced) {
        ctx.saveSettingsDebounced();
    } else if (ctx && ctx.saveSettings) {
        ctx.saveSettings();
    }
}

function joinPath(p) {
    const root = String(settings.root || '').replace(/\/+$/, '');
    const sub = String(p ?? '').replace(/^\/+/, '').replace(/\\/g, '/');
    return sub ? `${root}/${sub}` : root;
}

async function api(kind, params) {
    const qs = new URLSearchParams(params);
    const res = await fetch(`/api/file-tools/${kind}?${qs.toString()}`);
    return await res.json();
}

const TOOLS = {
    ListDir: {
        key: 'list',
        displayName: '列目录',
        description: 'List the entries (directories and files) under a directory of the library root. Use it to explore what books or files exist before reading them.',
        parameters: {
            $schema: 'http://json-schema.org/draft-04/schema#',
            type: 'object',
            properties: {
                path: { type: 'string', description: 'Directory path relative to the library root; omit or empty = the root itself' },
            },
            required: [],
        },
        formatMessage: (args) => `📂 ${args?.path || settings.root}`,
        action: async (args) => {
            const r = await api('list', { path: joinPath(args?.path) });
            if (r.error) {
                return `error: ${r.error}`;
            }
            if (!r.entries || !r.entries.length) {
                return '(empty directory)';
            }
            const body = r.entries.map((e) => `${e.type === 'dir' ? '📁' : '📄'} ${e.name}${e.type === 'file' ? ` (${e.size}B)` : ''}`).join('\n');
            return r.capped ? `${body}\n…(truncated)` : body;
        },
    },
    ReadFile: {
        key: 'read',
        displayName: '读文件',
        description: 'Read a text file by line range. Lines are returned numbered; use offset/limit to page through long files.',
        parameters: {
            $schema: 'http://json-schema.org/draft-04/schema#',
            type: 'object',
            properties: {
                path: { type: 'string', description: 'File path relative to the library root' },
                offset: { type: 'integer', description: '0-based line index to start from; default 0' },
                limit: { type: 'integer', description: `Maximum number of lines to return; default ${DEFAULTS.maxReadLines}` },
            },
            required: ['path'],
        },
        formatMessage: (args) => `📄 ${args?.path}`,
        action: async (args) => {
            const r = await api('read', {
                path: joinPath(args?.path),
                offset: args?.offset ?? 0,
                limit: args?.limit ?? settings.maxReadLines,
            });
            if (r.error) {
                const hint = r.siblings?.length ? `; that dir contains: ${r.siblings.join(', ')}` : '';
                return `error: ${r.error}${hint} — pick an existing path (list_dir to explore)`;
            }
            if (!r.count) {
                return '(empty file)';
            }
            const body = r.lines.map((l, i) => `${r.offset + i + 1}: ${l}`).join('\n');
            return r.truncated ? `${body}\n…(truncated; ${r.total_lines} lines total, continue with offset)` : body;
        },
    },
    SearchText: {
        key: 'search',
        displayName: '全文检索',
        description: 'Case-insensitive substring search over the text files under the library root. Returns matching lines with file path and line number.',
        parameters: {
            $schema: 'http://json-schema.org/draft-04/schema#',
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Substring to look for' },
                path: { type: 'string', description: 'Optional directory or file to narrow the search; omit or empty = the root itself' },
            },
            required: ['query'],
        },
        formatMessage: (args) => `🔍 ${args?.query}`,
        action: async (args) => {
            const r = await api('search', { q: args?.query, path: joinPath(args?.path), limit: 20 });
            if (r.error) {
                return `error: ${r.error}`;
            }
            if (!r.matches || !r.matches.length) {
                return `(no match; scanned ${r.scanned} files)`;
            }
            const body = r.matches.map((m) => `${m.path}:${m.line_no}: ${m.text}`).join('\n');
            return r.capped ? `${body}\n…(truncated; scanned ${r.scanned} files)` : body;
        },
    },
};

let lastRegKey = null;

function registerTools() {
    if (!ctx) {
        return;
    }
    // 事件会连发（SETTINGS_LOADED 等），状态没变就跳过，避免重复注册刷屏
    const key = `${settings.enabled}|${settings.tools.list}|${settings.tools.read}|${settings.tools.search}`;
    if (key === lastRegKey) {
        return;
    }
    lastRegKey = key;
    // 注意：不在这里用 isToolCallingSupported() 把关——扩展 init 时 oai_settings/main_api
    // 往往还没加载，那会误判成 false 而永不注册。ToolManager 在发请求时会自行检查
    // （main_api=openai + function_calling），所以这里只管按扩展开关注册。
    for (const [name, def] of Object.entries(TOOLS)) {
        const on = settings.enabled && settings.tools[def.key];
        if (on) {
            ctx.registerFunctionTool({
                name,
                displayName: def.displayName,
                description: def.description,
                parameters: Object.freeze(def.parameters),
                action: def.action,
                formatMessage: def.formatMessage,
            });
        } else if (typeof ctx.unregisterFunctionTool === 'function') {
            ctx.unregisterFunctionTool(name);
        }
    }
}

function renderSettings() {
    const $ = window.jQuery;
    if (!$ || uiBuilt) {
        return;
    }
    const host = $('#extensions_settings');
    if (!host.length) {
        return;
    }
    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    const el = $(`<div class="tft-settings inline-settings">
        <div class="inline-settings-container">
            <div class="inline-settings-header">文件工具 · File Tools</div>
            <div class="inline-settings-content">
                <label><input type="checkbox" class="tft-enabled checkbox"${settings.enabled ? ' checked' : ''}/> 启用工具（需聊天补全 + function calling）</label>
                <label>库根目录 <input type="text" class="text_pole tft-root" value="${esc(settings.root)}" placeholder="refs/novels"/></label>
                <div>
                    <label><input type="checkbox" class="tft-tl checkbox"${settings.tools.list ? ' checked' : ''}/> list_dir</label>
                    <label><input type="checkbox" class="tft-tr checkbox"${settings.tools.read ? ' checked' : ''}/> read_file</label>
                    <label><input type="checkbox" class="tft-ts checkbox"${settings.tools.search ? ' checked' : ''}/> search_text</label>
                </div>
            </div>
        </div>
    </div>`);
    host.append(el);
    uiBuilt = true;
    el.find('.tft-enabled').on('change', function () { settings.enabled = this.checked; save(); registerTools(); });
    el.find('.tft-root').on('change', function () { settings.root = this.value.trim(); save(); });
    el.find('.tft-tl').on('change', function () { settings.tools.list = this.checked; save(); registerTools(); });
    el.find('.tft-tr').on('change', function () { settings.tools.read = this.checked; save(); registerTools(); });
    el.find('.tft-ts').on('change', function () { settings.tools.search = this.checked; save(); registerTools(); });
}

export async function init() {
    if (!loadSettings()) {
        console.warn(LOG, 'context unavailable; extension idle');
        return;
    }
    registerTools();
    renderSettings();
    bindEvents();
    console.log(LOG, `ready; root=${settings.root}; tools=${Object.keys(TOOLS).join(',')}`);
}

/** 设置/API/聊天切换时重新注册，确保 ToolManager 状态与界面同步。 */
function bindEvents() {
    const es = ctx?.eventSource;
    const et = ctx?.eventTypes;
    if (!es || !et) {
        return;
    }
    const refresh = () => { loadSettings(); registerTools(); };
    for (const ev of [
        et.APP_READY,
        et.SETTINGS_LOADED,
        et.SETTINGS_LOADED_AFTER,
        et.EXTENSION_SETTINGS_LOADED,
        et.MAIN_API_CHANGED,
        et.CHATCOMPLETION_SOURCE_CHANGED,
        et.CHATCOMPLETION_MODEL_CHANGED,
        et.CHAT_CHANGED,
    ]) {
        if (ev) {
            es.on(ev, refresh);
        }
    }
}