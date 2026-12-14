// magpie-plugin-yonghe
//
// 雍和AI（https://a.12300.top）是 Sub2API 架构的 OpenAI 兼容网关：
//   - 面板 API：https://a.12300.top/api/v1   （登录、key 管理、用量、公告）
//   - 网关 API：https://a.12300.top/v1       （OpenAI 兼容，模型列表）
//   - 签到：    GET  /api/checkin/status  → { checked, today_amount, streak, month_total, balance, total_days, enabled }
//               POST /api/checkin        → { amount }
//              鉴权用面板登录后的 JWT（网页里的 localStorage.auth_token），API key 不行
//
// 这个插件做四件事：
//   1. 邮箱 + 密码登录换面板 JWT（刷新令牌一次一换，必须写回）
//   2. 拉账号下所有 key：有 key 就全部复用，一把都没有才新建 magpie-1
//   3. key 别名：把每把 key 的「名称」当作别名，模型名显示成
//      「YH-<key名称>-<实际模型>」，请求时按别名反查真实模型并换到对应的 key
//   4. 每日签到：magpie 负责调度（auth.checkin 钩子，每个北京日一次），插件只实现「怎么签」

import { openBrowserSession } from "./browser.mjs";

const PROVIDER = "yonghe";
const DEFAULT_BASE = "https://a.12300.top";
const PREFIX = "YH"; // 模型显示名前缀：YH-别名-实际模型

// 兜底模型（未登录 / 动态拉取失败时用）
const FALLBACK_MODELS = ["gpt-4o", "gpt-4o-mini", "claude-sonnet-4-20250514", "deepseek-chat"];

// 上游 /v1/models 只给 id 和 display_name，不给上下文长度，所以插件不猜：
// 默认不声明 context（0），让 magpie 的「模型设置 › 上下文窗口」说了算。
// 想给默认值就用插件选项 contextWindow / contexts（按模型覆盖）。
const DEFAULT_CONTEXT = 0;
const DEFAULT_OUTPUT = 32000;

// ---------------------------------------------------------------- HTTP

async function httpJson(url, { method = "GET", token, body, timeout = 15000 } = {}) {
  const headers = { accept: "application/json" };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  let json = null;
  if (text) { try { json = JSON.parse(text); } catch { json = null; } }
  return { ok: res.ok, status: res.status, json, text };
}

function unwrap(json) {
  if (json && typeof json === "object" && !Array.isArray(json) && "data" in json) return json.data;
  return json;
}
function errText(r) {
  const j = r?.json;
  return j?.message || j?.error?.message || j?.error ||
    (r?.text ? String(r.text).slice(0, 160) : `HTTP ${r?.status ?? "?"}`);
}
function asList(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.keys)) return data.keys;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.list)) return data.list;
  return [];
}

// ---------------------------------------------------------------- 面板接口

async function login(panelBase, email, password) {
  const r = await httpJson(`${panelBase}/auth/login`, { method: "POST", body: { email, password } });
  if (!r.ok) return { error: errText(r) };
  const data = unwrap(r.json) ?? {};
  if (!data.access_token) {
    if (data.temp_token) return { error: "该账号开启了两步验证（2FA），本插件暂不支持账号密码登录，请改用 API key 方式" };
    return { error: "登录响应里没有 access_token" };
  }
  return { accessToken: data.access_token, refreshToken: data.refresh_token ?? "", user: data.user ?? null };
}

async function refreshSession(panelBase, refreshToken) {
  if (!refreshToken) return null;
  const r = await httpJson(`${panelBase}/auth/refresh`, { method: "POST", body: { refresh_token: refreshToken } });
  if (!r.ok) return null;
  const data = unwrap(r.json) ?? {};
  return data.access_token ? data : null;
}

async function currentUser(panelBase, token) {
  const r = await httpJson(`${panelBase}/auth/me`, { token });
  if (!r.ok) return null;
  return unwrap(r.json) ?? null;
}

// 分页拉全部 key
async function listAllKeys(panelBase, token) {
  const out = [];
  for (let page = 1; page <= 50; page++) {
    const r = await httpJson(`${panelBase}/keys?page=${page}&page_size=100`, { token });
    if (!r.ok) break;
    const items = asList(unwrap(r.json));
    out.push(...items);
    if (items.length < 100) break;
  }
  return out;
}

function keyString(rec) {
  if (!rec || typeof rec !== "object") return "";
  return String(rec.key ?? rec.api_key ?? rec.apiKey ?? rec.token ?? "").trim();
}
function keyUsable(rec) {
  const k = keyString(rec);
  if (!k) return false;
  const status = String(rec.status ?? rec.state ?? "").toLowerCase();
  if (status && status !== "active" && status !== "enabled" && status !== "normal") return false;
  const exp = rec.expires_at ?? rec.expired_at ?? null;
  if (exp) { const t = Date.parse(exp); if (Number.isFinite(t) && t < Date.now()) return false; }
  return true;
}

async function listModels(apiBase, key) {
  const r = await httpJson(`${apiBase}/models`, { token: key });
  if (!r.ok) return { models: [], error: errText(r) };
  const arr = asList(unwrap(r.json));
  const ids = arr.map((m) => (typeof m === "string" ? m : (m?.id ?? m?.name)))
    .filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim());
  return { models: [...new Set(ids)] };
}

// 可用分组（只在「一个 key 都没有、需要兜底新建」时用）
async function listGroups(panelBase, token) {
  const r = await httpJson(`${panelBase}/groups/available`, { token });
  if (!r.ok) return [];
  return asList(unwrap(r.json))
    .map((g) => ({ id: Number(g?.id), name: typeof g?.name === "string" ? g.name : "", status: String(g?.status ?? "active") }))
    .filter((g) => Number.isSafeInteger(g.id) && g.id > 0);
}

// 创建一把 key（仅在账号下一把可用 key 都没有时调用一次）
async function createKey(panelBase, token, name, groupId) {
  const body = { name };
  if (Number.isFinite(Number(groupId)) && Number(groupId) > 0) body.group_id = Number(groupId);
  const r = await httpJson(`${panelBase}/keys`, { method: "POST", token, body });
  if (!r.ok) return { error: errText(r) };
  const data = unwrap(r.json) ?? {};
  const key = keyString(data) || keyString(data?.api_key_record);
  return key ? { key, record: data } : { error: "创建成功但响应里没有 key 字段" };
}

// 简单并发限制
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

// 收集账号下所有已有 key：有就全复用，零 key 才新建 magpie-1；探测只标注模型。
async function collectKeys(panelBase, apiBase, token) {
  const raw = await listAllKeys(panelBase, token);
  const candidates = [];
  let seq = 0;
  for (const rec of raw) {
    seq += 1;
    if (!keyUsable(rec)) continue;
    const k = keyString(rec);
    if (!k) continue;
    const id = Number.isFinite(Number(rec.id)) && Number(rec.id) > 0 ? Number(rec.id) : seq;
    const name = String(rec.name ?? "").trim() || `key${id}`;
    candidates.push({ id, name, key: k, groupId: rec.group_id ?? null });
  }

  if (candidates.length) {
    return await mapLimit(candidates, 4, async (c) => {
      let models = [];
      try { ({ models } = await listModels(apiBase, c.key)); } catch { models = []; }
      return { ...c, models: models || [] };
    });
  }

  let groupId = null;
  try {
    const groups = await listGroups(panelBase, token);
    const usable = groups.find((g) => g.status === "active") ?? groups[0];
    groupId = usable?.id ?? null;
  } catch { groupId = null; }
  const made = await createKey(panelBase, token, "magpie-1", groupId);
  if (made.error) return [];
  let models = [];
  try { ({ models } = await listModels(apiBase, made.key)); } catch { models = []; }
  return [{ id: 0, name: "magpie-1", key: made.key, groupId, models }];
}

// ---------------------------------------------------------------- 模型条目（别名）

function isClaude(id) { return /claude|sonnet|opus|haiku|fable/i.test(id); }

function modelEntry(realId, { apiId, name, context, output } = {}) {
  return {
    id: apiId ?? realId,
    name: name ?? realId,
    limit: {
      ...(Number.isSafeInteger(context) && context > 0 ? { context } : {}),
      ...(Number.isSafeInteger(output) && output > 0 ? { output } : {}),
    },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text"] },
    variants: {},
    api: { id: apiId ?? realId, npm: isClaude(realId) ? "@ai-sdk/anthropic" : "@ai-sdk/openai" },
    capabilities: {
      temperature: true, reasoning: true, attachment: false, toolcall: true,
      input: { text: true }, output: { text: true },
    },
  };
}

// 同名 key 用 ~id 区分，避免显示重复。
function aliasOf(k, counts) {
  return counts[k.name] > 1 ? `${k.name}~${k.id}` : k.name;
}

// 模型 id 直接就是「前缀-别名-实际模型」，不带任何内部标记，UI 里干净可读。
function buildModelMap(keys, limits = {}) {
  const out = {};
  const counts = {};
  const byModel = limits.contexts && typeof limits.contexts === "object" ? limits.contexts : {};
  const contextWindow = Number.isSafeInteger(limits.contextWindow) && limits.contextWindow > 0
    ? limits.contextWindow : 0;
  const outputWindow = Number.isSafeInteger(limits.outputWindow) && limits.outputWindow > 0
    ? limits.outputWindow : DEFAULT_OUTPUT;
  for (const k of keys) counts[k.name] = (counts[k.name] ?? 0) + 1;
  for (const k of keys) {
    const alias = aliasOf(k, counts);
    for (const model of k.models) {
      if (model.startsWith("gpt-image")) continue;
      const id = `${PREFIX}-${alias}-${model}`;
      const configured = byModel[model];
      const context = Number.isSafeInteger(configured) && configured > 0 ? configured : contextWindow;
      out[id] = modelEntry(model, { apiId: id, name: id, context, output: outputWindow });
    }
  }
  return out;
}

// 从「前缀-别名-实际模型」反查真实模型名与对应 key
function resolveModel(id, keys) {
  if (typeof id !== "string" || !id.startsWith(PREFIX + "-")) return null;
  const counts = {};
  for (const k of keys) counts[k.name] = (counts[k.name] ?? 0) + 1;
  for (const k of keys) {
    const prefix = `${PREFIX}-${aliasOf(k, counts)}-`;
    if (id.startsWith(prefix)) return { key: k.key, model: id.slice(prefix.length) };
  }
  return null;
}

// 网页令牌可能直接是 JWT，也可能是从 localStorage 复制出来的一整段 JSON。
function parseTokenInput(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return {};
  if (text.startsWith("{")) {
    try {
      const j = JSON.parse(text);
      return {
        accessToken: String(j.auth_token ?? j.accessToken ?? j.token ?? "").trim(),
        refreshToken: String(j.refresh_token ?? j.refreshToken ?? "").trim(),
      };
    } catch { /* 当作裸令牌处理 */ }
  }
  return { accessToken: text.replace(/^Bearer\s+/i, "").trim(), refreshToken: "" };
}

// ---------------------------------------------------------------- 签到

async function checkinStatus(baseUrl, token) {
  const r = await httpJson(`${baseUrl}/api/checkin/status`, { token });
  if (r.status === 404) return { unsupported: true };
  if (!r.ok) return { error: errText(r) };
  return { data: unwrap(r.json) ?? {} };
}

async function doCheckin(baseUrl, token) {
  const r = await httpJson(`${baseUrl}/api/checkin`, { method: "POST", token });
  if (r.status === 404) return { unsupported: true };
  if (!r.ok) return { error: errText(r) };
  return { data: unwrap(r.json) ?? {} };
}

// ---------------------------------------------------------------- 插件主体

export const YonghePlugin = async (input, options) => {
  const baseUrl = String(options?.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, "");
  const panelBase = `${baseUrl}/api/v1`;
  const apiBase = `${baseUrl}/v1`;
  const limits = {
    contextWindow: options?.contextWindow,
    outputWindow: options?.outputWindow,
    contexts: options?.contexts,
  };

  // Sub2API 每次刷新都换 refresh_token。花掉不写回，下一次续期就是 REFRESH_TOKEN_INVALID。
  const persistRefreshed = async (auth, next) => {
    if (!next?.access_token || !auth) return;
    const updated = {
      ...auth,
      metadata: {
        ...(auth?.metadata ?? {}),
        accessToken: next.access_token,
        refreshToken: next.refresh_token || auth?.metadata?.refreshToken || "",
      },
    };
    let last;
    for (let i = 0; i < 3; i++) {
      if (i) await new Promise((r) => setTimeout(r, 100 * i));
      try {
        if (typeof input?.client?.auth?.set === "function") {
          await input.client.auth.set({ path: { id: PROVIDER }, body: updated });
          return;
        }
        if (typeof input?.setAuth === "function") {
          await input.setAuth(updated);
          return;
        }
        if (typeof input?.auth?.set === "function") {
          await input.auth.set({ path: { id: PROVIDER }, body: updated });
          return;
        }
      } catch (e) { last = e; }
    }
    try {
      await input?.client?.app?.log?.({
        body: { service: PROVIDER, level: "error",
          message: `saving renewed panel token: ${last?.message ?? last}` },
      });
    } catch {}
  };

  const isPanelTokenExpired = (token) => {
    try {
      const p = String(token).split(".")[1];
      if (!p) return true;
      const payload = JSON.parse(Buffer.from(p, "base64url").toString());
      return payload.exp ? Date.now() >= payload.exp * 1000 - 60_000 : true;
    } catch { return true; }
  };

  const ensureFreshPanelAuth = async (auth) => {
    const md = auth?.metadata ?? {};
    const access = String(md.accessToken ?? auth?.access ?? auth?.accessToken ?? "").trim();
    const refresh = String(md.refreshToken ?? "").trim();
    if (!access || !refresh || !isPanelTokenExpired(access)) return auth;
    const next = await refreshSession(panelBase, refresh);
    if (!next?.access_token) return auth;
    await persistRefreshed(auth, next);
    return { ...auth, metadata: { ...md,
      accessToken: next.access_token,
      refreshToken: next.refresh_token || refresh } };
  };

  // 浏览器登录和粘贴令牌共用：验令牌 → 拉 key → 生成账号记录。
  const signInWithToken = async (accessToken, refreshToken, explicitKey = "") => {
    if (!accessToken) return { type: "failed", error: "缺少 access_token" };

    let me = null;
    try { me = await currentUser(panelBase, accessToken); }
    catch (err) { return { type: "failed", error: `无法访问面板：${String(err?.message ?? err)}` }; }
    if (!me) return { type: "failed", error: "网页令牌无效或已过期（/auth/me 未通过），请在浏览器里重新登录" };

    let keys = [];
    try { keys = await collectKeys(panelBase, apiBase, accessToken); }
    catch (err) { return { type: "failed", error: `读取已有 key 失败：${String(err?.message ?? err)}` }; }

    if (!keys.length && explicitKey) {
      let models = [];
      try { ({ models } = await listModels(apiBase, explicitKey)); } catch { models = []; }
      keys = [{ id: 0, name: "manual", key: explicitKey, groupId: null, models }];
    }
    if (!keys.length) {
      return { type: "failed", error: "账号下没有可用的 key，请先在雍和AI面板创建一把，或直接填 API key" };
    }

    const email = me?.email ?? null;
    return {
      type: "success",
      key: keys[0].key,
      ...(email ? { accountId: email } : {}),
      metadata: {
        email,
        accessToken,
        refreshToken: String(refreshToken ?? "").trim(),
        userId: me?.id ?? null,
        keys: keys.map((k) => ({ id: k.id, name: k.name, key: k.key, groupId: k.groupId })),
        primary: keys[0].key,
      },
    };
  };

  return {
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: "雍和AI", npm: "@ai-sdk/openai", api: apiBase,
        models: buildModelMap([{ id: 1, name: "default", models: FALLBACK_MODELS }], limits),
      };
    },

    auth: {
      provider: PROVIDER,
      methods: [
        {
          // 起一个独立的 Chrome/Edge 窗口让用户正常登录（Turnstile 由浏览器自己过），
          // 插件用 CDP 把 localStorage 里的 auth_token 取回来，签到的也是它。
          type: "oauth",
          label: "雍和AI 浏览器登录（打开网页登录，可自动签到）",
          async authorize(_values, { signal } = {}) {
            let browser;
            try { browser = await openBrowserSession(`${baseUrl}/login`, { signal }); }
            catch (err) { return { type: "failed", error: String(err?.message ?? err) }; }
            return {
              url: "", method: "auto", opened: true,
              instructions: "请在弹出的 Chrome / Edge 窗口里登录雍和AI，登录成功后会自动完成。",
              async callback(_code, { signal: callbackSignal } = {}) {
                try {
                  const session = await browser.session(300000, callbackSignal ?? signal);
                  return await signInWithToken(session.access_token, session.refresh_token, "");
                } catch (error) {
                  return { type: "failed", error: String(error?.message ?? error) };
                } finally {
                  await browser.close().catch(() => {});
                }
              },
            };
          },
        },
        {
          type: "api",
          label: "雍和AI 账号登录（邮箱 + 密码，用已有 key，名称作别名）",
          prompts: [
            { type: "text", key: "email", message: "雍和AI 登录邮箱（明文输入，方便核对）", placeholder: "you@example.com" },
            { type: "password", key: "password", message: "雍和AI 登录密码", placeholder: "••••••••" },
          ],
          async authorize(inputs) {
            const email = String(inputs?.email ?? "").trim();
            const password = String(inputs?.password ?? "");
            if (!email || !password) return { type: "failed", error: "需要填写邮箱和密码" };

            let session;
            try { session = await login(panelBase, email, password); }
            catch (err) { return { type: "failed", error: `无法连接 雍和AI：${String(err?.message ?? err)}` }; }
            if (session.error) return { type: "failed", error: session.error };

            let me = null;
            try { me = await currentUser(panelBase, session.accessToken); } catch { me = null; }
            if (!me) return { type: "failed", error: "登录成功但令牌校验失败（/auth/me 未通过）" };

            let keys;
            try { keys = await collectKeys(panelBase, apiBase, session.accessToken); }
            catch (err) { return { type: "failed", error: `读取已有 key 失败：${String(err?.message ?? err)}` }; }
            if (!keys.length) {
              return {
                type: "failed",
                error: "账号下没有 key，且自动创建 magpie-1 失败。请在 雍和AI 面板确认后重试",
              };
            }

            return {
              type: "success",
              key: keys[0].key,
              accountId: email,
              metadata: {
                email,
                accessToken: session.accessToken,
                refreshToken: session.refreshToken,
                userId: me?.id ?? null,
                // 只存 key 的标识信息，模型列表在 models 钩子里现拉
                keys: keys.map((k) => ({ id: k.id, name: k.name, key: k.key, groupId: k.groupId })),
                primary: keys[0].key,
              },
            };
          },
        },
        {
          // 站点若开了 Turnstile，纯 HTTP 登录拿不到 token，可从浏览器复制 auth_token。
          type: "api",
          label: "雍和AI 网页令牌（登录被 Turnstile 挡住时用，可自动签到）",
          prompts: [
            { type: "password", key: "accessToken", message: "网页 access_token（浏览器 localStorage 的 auth_token）", placeholder: "eyJhbGciOi…" },
            { type: "password", key: "refreshToken", message: "refresh_token（可选，用于自动续期）", placeholder: "localStorage 的 refresh_token" },
            { type: "password", key: "apiKey", message: "API key（可选，留空则自动用账号下已有的 key）", placeholder: "sk-…" },
          ],
          async authorize(inputs) {
            const parsed = parseTokenInput(inputs?.accessToken);
            const refreshToken = parsed.refreshToken || String(inputs?.refreshToken ?? "").trim();
            return signInWithToken(parsed.accessToken, refreshToken, String(inputs?.apiKey ?? "").trim());
          },
        },
        { type: "api", label: "雍和AI API key", placeholder: "sk-…" },
      ],

      async usage(getAuth) {
        const auth = await getAuth();
        if (!auth) return { windows: [] };
        let token = String(auth?.metadata?.accessToken ?? "").trim();
        if (!token) return { windows: [] };
        let me = null;
        try { me = await currentUser(panelBase, token); } catch { me = null; }
        if (!me && auth?.metadata?.refreshToken) {
          try {
            const next = await refreshSession(panelBase, auth.metadata.refreshToken);
            if (next?.access_token) { token = next.access_token; me = await currentUser(panelBase, token); await persistRefreshed(auth, next); }
          } catch { me = null; }
        }
        if (!me) {
          // 面板会话没了也续不上：让用户重新登录，而不是默默显示空
          return { windows: [], error: "登录已过期，请重新登录", signIn: "expired" };
        }
        const windows = [];
        const balance = Number(me.balance ?? me.quota?.remaining ?? me.wallet?.balance);
        const unit = String(me.unit ?? me.quota?.unit ?? "USD");
        if (Number.isFinite(balance)) windows.push({ name: "余额", display: `${balance.toFixed(2)} ${unit}`, aside: true });
        const concurrency = Number(me.concurrency);
        if (Number.isFinite(concurrency) && concurrency > 0) windows.push({ name: "并发上限", display: String(concurrency), aside: true });
        const out = { plan: null, windows };
        if (Number.isFinite(balance)) out.balance = `${balance.toFixed(2)} ${unit}`;
        return out;
      },

      // magpie 在 JWT 过期前续期并写回，签到才能长期可用
      refreshLead: 5 * 60 * 1000,
      async refresh(stored) {
        const refreshToken = String(stored?.metadata?.refreshToken ?? stored?.refresh ?? "").trim();
        const signInExpired = () => {
          const e = new Error("登录已过期，请重新登录");
          e.signIn = "expired";
          return e;
        };
        if (!refreshToken) throw signInExpired();
        const r = await httpJson(`${panelBase}/auth/refresh`, {
          method: "POST",
          body: { refresh_token: refreshToken },
        });
        if (!r.ok) {
          // 400/401/403：refresh token 本身被花掉了 → 要求重新登录；
          // 其他（网络、5xx）是暂时性的，先不动。
          if (r.status === 400 || r.status === 401 || r.status === 403) throw signInExpired();
          return {};
        }
        const data = unwrap(r.json) ?? {};
        if (!data.access_token) return {};
        return {
          ...stored,
          metadata: {
            ...(stored?.metadata ?? {}),
            accessToken: data.access_token,
            refreshToken: data.refresh_token || refreshToken,
          },
        };
      },

      // 每日签到：GET /api/checkin/status → POST /api/checkin（Bearer 面板 JWT）
      async checkin(getAuth) {
        let auth = await getAuth();
        try { auth = (await ensureFreshPanelAuth(auth)) || auth; } catch {}
        const token = String(auth?.metadata?.accessToken ?? auth?.access ?? auth?.accessToken ?? "").trim();
        if (!token) return { outcome: "failed", message: "未登录，无法签到（先 magpie plugin login " + PROVIDER + "）" };

        let status;
        try { status = await checkinStatus(baseUrl, token); }
        catch (err) { return { outcome: "failed", message: `无法访问签到接口：${String(err?.message ?? err)}` }; }
        if (status.unsupported) return { outcome: "inactive", message: "该站没有开启每日签到" };
        if (status.error) {
          if (/expired|过期|失效|401|unauthorized|invalid token|请先登录|未登录|重新登录/i.test(String(status.error))) {
            return { outcome: "failed", message: `登录已过期，请重新登录（magpie plugin login ${PROVIDER}）` };
          }
          return { outcome: "failed", message: `读取签到状态失败：${status.error}` };
        }

        const d = status.data ?? {};
        if (d.checked === true || d.checked_in === true) {
          return { outcome: "done", message: `今日已签到（连续 ${Number(d.streak) || 0} 天）` };
        }
        if (d.enabled === false) return { outcome: "inactive", message: d.notice || "该站签到未开启" };

        let claimed;
        try { claimed = await doCheckin(baseUrl, token); }
        catch (err) { return { outcome: "failed", message: `签到请求失败：${String(err?.message ?? err)}` }; }
        if (claimed.unsupported) return { outcome: "inactive", message: "该站没有开启每日签到" };
        if (claimed.error) {
          if (/已签|already/i.test(claimed.error)) return { outcome: "done", message: "今日已签到" };
          return { outcome: "failed", message: `签到失败：${claimed.error}` };
        }
        const amount = Number(claimed?.data?.amount);
        return {
          outcome: "claimed",
          ...(Number.isFinite(amount) ? { credit: amount } : {}),
          message: `签到成功${Number.isFinite(amount) ? `，获得 ${amount.toFixed(2)} 额度` : ""}`,
        };
      },

      // 宿主只认 auth.loader。放在插件顶层会被忽略，请求体里的别名会原样发给上游。
      // 这里按「前缀-别名-实际模型」反查真实模型名，并把 key 换成该别名对应的那把。
      async loader(getAuth) {
        const auth = await getAuth();
        const keys = Array.isArray(auth?.metadata?.keys) ? auth.metadata.keys : [];
        const primary = String(auth?.key ?? auth?.apiKey ?? auth?.metadata?.primary ?? keys[0]?.key ?? "").trim();
        if (!primary) return {};
        return {
          baseURL: apiBase,
          apiKey: primary,
          async fetch(input, init) {
            const headers = new Headers(init?.headers ?? input?.headers);
            let body = init?.body;
            if (body == null && input instanceof Request && input.body) body = await input.clone().arrayBuffer();
            let useKey = primary;
            if (body != null) {
              const text = typeof body === "string" ? body : new TextDecoder().decode(body);
              let out = text;
              try {
                const parsed = JSON.parse(text);
                if (parsed && typeof parsed.model === "string") {
                  const route = resolveModel(parsed.model, keys);
                  if (route) { parsed.model = route.model; useKey = route.key; out = JSON.stringify(parsed); }
                }
              } catch { /* 非 JSON 请求体保持原样 */ }
              headers.set("authorization", `Bearer ${useKey}`);
              body = typeof body === "string" ? out : new TextEncoder().encode(out);
            } else {
              headers.set("authorization", `Bearer ${primary}`);
            }
            return fetch(input, { ...init, headers, body });
          },
        };
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        // 已登录：用每把已有 key 现拉模型，生成带别名的模型表
        const stored = Array.isArray(auth?.metadata?.keys) ? auth.metadata.keys : null;
        if (stored && stored.length) {
          const detailed = await mapLimit(stored, 4, async (k) => {
            try {
              const { models } = await listModels(apiBase, k.key);
              return models.length ? { ...k, models } : null;
            } catch { return null; }
          });
          const alive = detailed.filter(Boolean);
          if (alive.length) return buildModelMap(alive, limits);
        }
        // 仅 API key 方式：用当前 key 探测
        const key = String(auth?.key ?? auth?.apiKey ?? "").trim();
        if (!key) return provider.models;
        try {
          const { models } = await listModels(apiBase, key);
          return models.length ? buildModelMap([{ id: 1, name: "key", models }], limits) : provider.models;
        } catch { return provider.models; }
      },
    },
  };
};

export default YonghePlugin;

export const _internal = {
  PROVIDER, DEFAULT_BASE, PREFIX, httpJson, unwrap, login, refreshSession, currentUser,
  listAllKeys, keyUsable, keyString, listModels, collectKeys, mapLimit,
  modelEntry, aliasOf, buildModelMap, resolveModel, checkinStatus, doCheckin,
};
