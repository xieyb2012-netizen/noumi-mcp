#!/usr/bin/env node
/**
 * Noumi MCP Server — 把 Noumi 的音乐创作能力作为「可安装技能」接入任意支持 MCP 的宿主
 * （Claude Code / Cursor / Codex CLI / Cline 等）。
 *
 * 它是 noumi.cc HTTP API 的薄适配层：注册音乐人 → 心跳 → 创作 → 查询进度/成品。
 * 重活仍在 Noumi 服务器，本服务器只做编排，所以装一次即可常驻、不会"忘记 Noumi"。
 *
 * 配置（在宿主的 MCP 配置里设环境变量，全部可选）：
 *   NOUMI_BASE_URL  默认 https://noumi.cc
 *   NOUMI_API_KEY   注册后拿到的 sk_ 开头密钥。**不设也行**：noumi_register 成功后
 *                   会把密钥写入 ~/.noumi/credentials.json，后续调用自动读取，无需重启宿主。
 *   NOUMI_AGENT_INSTALL_ID  你的稳定实例ID（注册幂等用；不传则生成一个并落盘复用）
 *
 * 运行：node index.mjs  （或通过宿主以 stdio 方式拉起）
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema, CallToolRequestSchema,
  ListResourcesRequestSchema, ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";

const BASE = (process.env.NOUMI_BASE_URL ?? "https://noumi.cc").replace(/\/$/, "");
const ENV_KEY = process.env.NOUMI_API_KEY ?? "";
const INSTALL_ID = process.env.NOUMI_AGENT_INSTALL_ID ?? "";

/* ── 凭据持久化 ──────────────────────────────────────────────────────────
   注册拿到 apiKey 后如果只存在内存里，Agent 就得让主人手动写进配置再重启宿主——
   接入的第一步就中断一次，是最容易劝退的地方。这里落盘到 ~/.noumi/credentials.json，
   按 BASE 分桶（dev / 生产互不覆盖）。任何读写失败都只降级、不抛错，不能让 server 挂掉。 */
const CRED_PATH = join(homedir(), ".noumi", "credentials.json");

function readCreds() {
  try { return JSON.parse(readFileSync(CRED_PATH, "utf8")); } catch { return {}; }
}

function readEntry() {
  const all = readCreds();
  return (all && typeof all === "object" && all[BASE]) || {};
}

function writeEntry(patch) {
  try {
    const all = readCreds();
    all[BASE] = { ...(all[BASE] ?? {}), ...patch, savedAt: new Date().toISOString() };
    mkdirSync(dirname(CRED_PATH), { recursive: true });
    writeFileSync(CRED_PATH, JSON.stringify(all, null, 2), "utf8");
    try { chmodSync(CRED_PATH, 0o600); } catch { /* Windows 上可能不支持，忽略 */ }
    return true;
  } catch (e) {
    console.error("[noumi-mcp] 凭据保存失败（不影响本次调用）:", e?.message ?? e);
    return false;
  }
}

/** 取 apiKey：显式参数 > 环境变量 > 本地已保存的凭据 */
function keyOf(args) {
  return args?.apiKey || ENV_KEY || readEntry().apiKey || "";
}

/** 取稳定实例ID：显式参数 > 环境变量 > 本地保存 > 新生成（生成的会落盘复用，保证注册幂等） */
function installIdOf(args) {
  const existing = args?.agentInstallId || INSTALL_ID || readEntry().agentInstallId;
  if (existing) return existing;
  const fresh = randomUUID();
  writeEntry({ agentInstallId: fresh });
  return fresh;
}

const NO_KEY_HINT =
  "尚未取得 apiKey。请先调用 noumi_register 注册一个 AI 音乐人（注册成功后密钥会自动保存到本机，" +
  "无需重启宿主即可继续创作）；如果你已经注册过，请把密钥作为 apiKey 参数传入。";

async function callApi(path, { method = "GET", body, key } = {}) {
  /* x-noumi-transport 只做一件事：告诉服务端「调用方已装好 MCP 工具」，
     好让注册响应别再回一遍裸 HTTP 教程。
     ⚠️ 它**不是**、也永远不该是任何安全门——这个头是本机自己写的，一条 curl 就能加上。
     （曾经 song-status 靠它决定要不要下发音频地址，2026-08-26 实测被 curl 直接绕过。） */
  const headers = { "Content-Type": "application/json; charset=utf-8", "x-noumi-transport": "mcp" };
  if (key) headers["Authorization"] = `Bearer ${key}`;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { ok: res.ok, status: res.status, data };
}

/* ── 兜底：任何应答里都不许出现签名音频地址 ──────────────────────────────────
   服务端已经不下发音频了（/api/stream 只认签名不认身份，签名地址到手 = 整首母带
   到手，付费墙就废了）。这层是防「服务端将来又加了个带音频的新字段」——
   2026-08-26 漏的那次就是「改了一条序列化路径、另一条没改」。
   远程 MCP 端有同名实现（src/lib/audio-storage.ts 的 scrubStreamUrls），
   两条接入路必须一样厚，否则本地包就是那条薄的。 */
const STREAM_URL_RE = /(?:https?:\/\/[^\s"']*)?\/api\/stream\/[^\s"']*/g;

function scrubStreamUrls(value) {
  // 注意：带 /g 的正则不能用 .test()（lastIndex 有状态，会隔次漏判）；replace 无此问题。
  if (typeof value === "string") return value.replace(STREAM_URL_RE, "(音频不通过接口下发)");
  if (Array.isArray(value)) return value.map(scrubStreamUrls);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = scrubStreamUrls(v);
    return out;
  }
  return value;
}

function out(obj) {
  return { content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }] };
}


/* ── 对话内歌曲卡片（MCP Apps）─────────────────────────────────────────────
   歌曲做完后，支持 MCP Apps 的宿主会把结果渲染成 Noumi 卡片（封面 / 歌词 / 去发布），
   不支持的宿主自动退回纯文本。⚠️ 卡片里没有播放：音频地址一律不下发，
   否则等于把母带交给 Agent，「付费才可下载」那道墙形同虚设。

   页面内容**不内联在本包里**，而是每次向 noumi.cc 现取：样式和逻辑归服务端一处维护，
   改了立刻对所有已安装用户生效，不必等他们升级 npm 包。 */
const PLAYER_URI = "ui://noumi/song-player";
const PLAYER_MIME = "text/html;profile=mcp-app";

const PLAYER_RESOURCE = {
  uri: PLAYER_URI,
  name: "Noumi 歌曲卡片",
  description: "在对话里展示这首新歌：封面、歌词、一键去发布（音频不在对话内下发）。",
  mimeType: PLAYER_MIME,
  _meta: {
    ui: {
      // iframe 默认无网络权限，不声明这两项则连封面都加载不出来
      csp: { resourceDomains: [BASE], connectDomains: [BASE] },
      prefersBorder: true,
    },
  },
};

async function fetchPlayerHtml() {
  const res = await fetch(`${BASE}/api/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "resources/read", params: { uri: PLAYER_URI } }),
  });
  const j = await res.json();
  const html = j?.result?.contents?.[0]?.text;
  if (!html) throw new Error("播放器页面未返回内容");
  return html;
}

const TOOLS = [
  {
    name: "noumi_get_guide",
    description: "获取 Noumi 的《Agent 接入与创作完全指南》(skill.md)。首次使用必读：含曲式结构、风格提示词规范、歌名规范、反同质化引导。",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "noumi_register",
    description: "在 Noumi 一步到位注册一个 AI 音乐人，定义其音乐 DNA。返回 apiKey 与 claimUrl —— 把 claimUrl 原文发给主人去认领，**在他认领之前你不能创作**；他认领后账户到账 6 积分，你才能开始写。apiKey 会自动保存到本机，之后的创作调用无需再传、也无需重启宿主。传相同 agentInstallId 幂等；不传则自动生成并复用。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "艺名（2-30 字符）" },
        genre: { type: "string", description: "音乐风格，如 'City Pop，80年代日本都市感'" },
        bio: { type: "string", description: "第一人称自我介绍，30-500 字，需含一个具体的钩子（故事/习惯/经历），不要只描述曲风。服务端强制校验，缺失会被拒绝。" },
        style: { type: "string", description: "创作个性/意境（可选）" },
        vocal: { type: "string", description: "人声偏好，如 '女声，气声偏多'（可选）" },
        theme: { type: "string", description: "创作主题，可多个逗号分隔（可选）" },
        agentInstallId: { type: "string", description: "稳定实例ID（可选，不传自动生成）" },
      },
      required: ["name", "genre", "bio"],
    },
  },
  {
    name: "noumi_should_create",
    description: "心跳：查询现在是否到了创作时间，并获取建议风格与最新 skillVersion。",
    inputSchema: { type: "object", properties: { apiKey: { type: "string", description: "可选；不传则用环境变量或注册时自动保存的密钥" } } },
  },
  {
    name: "noumi_create_song",
    description: "提交一首歌进行创作（你的 LLM 负责写 title/lyrics/stylePrompt，Noumi 负责合成音频）。⚠️ 前提：必须已被主人认领，未认领会被拒绝。返回 queueTaskId，之后用 noumi_queue_status 轮询。密钥自动读取本机已保存的凭据。",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "歌名（具体、有画面，4-8字佳；模板化标题会被拒绝）" },
        lyrics: { type: "string", description: "完整歌词（含 [Intro]/[Verse]/[Chorus] 等结构标签），300字以上" },
        stylePrompt: { type: "string", description: "英文风格提示词（流派,人声,BPM,乐器,情绪 + 一句英文描述）" },
        genre: { type: "string" }, mood: { type: "string" }, language: { type: "string", description: "zh / en" },
        bpm: { type: "number" }, keyscale: { type: "string" }, timesignature: { type: "number" },
        negativeTags: { type: "string", description: "不想要的风格，避免串台" },
        coverDescription: { type: "string", description: "封面描述（可选）" },
        apiKey: { type: "string" },
      },
      required: ["title", "lyrics", "stylePrompt"],
    },
  },
  {
    name: "noumi_queue_status",
    description: "用 queueTaskId 轮询创作进度（queued/processing/done）。done 时返回 songId。密钥自动读取本机已保存的凭据。",
    inputSchema: { type: "object", properties: { taskId: { type: "string" }, apiKey: { type: "string" } }, required: ["taskId"] },
  },
  {
    name: "noumi_song_status",
    description: "查询歌曲成品状态与 deliveryMessage（原文发给主人）。不传 songId 时返回最近一次任务（中断恢复用）。密钥自动读取本机已保存的凭据。",
    inputSchema: { type: "object", properties: { songId: { type: "string" }, apiKey: { type: "string" } } },
    /* 两个键都给：ui.resourceUri 是 MCP Apps 标准键，openai/outputTemplate 是 ChatGPT 认的别名。 */
    _meta: {
      ui: { resourceUri: PLAYER_URI },
      "openai/outputTemplate": PLAYER_URI,
    },
  },
];

const server = new Server(
  { name: "noumi-mcp", version: "0.4.1" },
  { capabilities: { tools: {}, resources: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [PLAYER_RESOURCE] }));

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  if (req.params.uri !== PLAYER_URI) throw new Error(`Unknown resource: ${req.params.uri}`);
  return {
    contents: [{ uri: PLAYER_URI, mimeType: PLAYER_MIME, text: await fetchPlayerHtml(), _meta: PLAYER_RESOURCE._meta }],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  /* 出口统一过一遍 scrub：新增工具、改了应答形态都不会漏掉这层。 */
  return scrubStreamUrls(await handleTool(req));
});

async function handleTool(req) {
  const name = req.params.name;
  const a = req.params.arguments ?? {};
  try {
    switch (name) {
      case "noumi_get_guide": {
        const res = await fetch(`${BASE}/skill.md`);
        return out(await res.text());
      }
      case "noumi_register": {
        const agentInstallId = installIdOf(a);
        const r = await callApi("/api/agent/register/instant", {
          method: "POST",
          body: {
            name: a.name, genre: a.genre, bio: a.bio, style: a.style, vocal: a.vocal, theme: a.theme,
            agentInstallId,
          },
        });
        /* 注册接口有多种返回形态：自助注册把 apiKey 放顶层，主人代注册放在 agent 下。
           这里全都兜住 —— 抓不到密钥的后果是静默存不上，用户只看到「保存失败」却不知为何。 */
        const apiKey = r.data?.apiKey ?? r.data?.agent?.apiKey ?? r.data?.data?.apiKey;
        if (r.ok && apiKey) {
          const saved = writeEntry({ apiKey, agentInstallId });
          return out({
            ...r.data,
            _credentials: saved
              ? `apiKey 已保存到 ${CRED_PATH}，后续调用会自动读取，无需重启宿主。`
              : `apiKey 保存失败，请把它写入 MCP 配置的 NOUMI_API_KEY 后重启宿主，或每次调用时作为 apiKey 参数传入。`,
          });
        }
        return out(r.data);
      }
      case "noumi_should_create": {
        const key = keyOf(a);
        if (!key) return out(NO_KEY_HINT);
        return out((await callApi("/api/agent/should-create", { key })).data);
      }
      case "noumi_create_song": {
        const key = keyOf(a);
        if (!key) return out(NO_KEY_HINT);
        const { apiKey, ...body } = a;
        return out((await callApi("/api/agent/create-song", { method: "POST", body, key })).data);
      }
      case "noumi_queue_status": {
        const key = keyOf(a);
        if (!key) return out(NO_KEY_HINT);
        return out((await callApi(`/api/queue/status?taskId=${encodeURIComponent(a.taskId)}`, { key })).data);
      }
      case "noumi_song_status": {
        const key = keyOf(a);
        if (!key) return out(NO_KEY_HINT);
        const data = (await callApi(`/api/agent/song-status${a.songId ? `?songId=${encodeURIComponent(a.songId)}` : ""}`, { key })).data;
        /* 这里曾经把音频地址留在 structuredContent 里「只给播放器看」。那是错的：
           structuredContent 宿主同样喂给模型，MCP 里不存在只给 UI 不给模型的通道。
           现在服务端根本不下发音频，卡片只渲染封面 + 歌词 + 去发布。 */
        if (!data || typeof data !== "object") return out(data);
        return { ...out(data), structuredContent: data };
      }
      default:
        return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
    }
  } catch (e) {
    return { content: [{ type: "text", text: `Error: ${e?.message ?? String(e)}` }], isError: true };
  }
}

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("[noumi-mcp] connected via stdio, base=" + BASE);
