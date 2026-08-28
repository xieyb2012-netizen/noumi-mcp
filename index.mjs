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
 *   NOUMI_CREDENTIALS_PATH  凭据文件路径，默认 ~/.noumi/credentials.json。同机多个 Agent
 *                   宿主默认已按身份分格互不覆盖，这项只给「想彻底物理隔离」的高级场景。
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
import { spawnSync } from "node:child_process";

const BASE = (process.env.NOUMI_BASE_URL ?? "https://noumi.cc").replace(/\/$/, "");
const ENV_KEY = process.env.NOUMI_API_KEY ?? "";
const INSTALL_ID = process.env.NOUMI_AGENT_INSTALL_ID ?? "";

/* ── 凭据持久化（按身份分格） ─────────────────────────────────────────────
   注册拿到 apiKey 后如果只存在内存里，Agent 就得让主人手动写进配置再重启宿主——
   接入的第一步就中断一次，是最容易劝退的地方。这里落盘到 ~/.noumi/credentials.json。

   ⚠️ 为什么是「多格」而不是一格（2026-08-27 修）：
   一台电脑上同时装 Claude、WorkBuddy 等多个 Agent 宿主是常态，它们共用这一个文件。
   旧版按服务器地址只存一格，于是两种串号都会静默发生：
     A. 宿主二注册时不带 installId → 回退读到宿主一的 installId → 服务端幂等返回宿主一的
        账号；宿主二以为自己新注册了，实际一直在用别人的身份创作、花别人的积分。
     B. 宿主二带着自己的 installId 注册 → 覆盖唯一那格 → 宿主一之后创作的歌全归到宿主二
        名下，全程没有任何提示。
   现在每个 agentInstallId 独占一格，写入只写自己那格，A、B 都不可能再发生。

   ⚠️ 拿不准是谁的时候一律不猜：本机已有身份、调用方又没说自己是哪个，就返回身份清单
   要求显式选一个。既不静默复用（旧 Bug），也不闷头建新号——后者会让宿主每换一次会话就
   多一个没人认领的音乐人，还会撞上服务端「同 IP 每小时限 3 个注册」。

   ⚠️ 不要改成「按宿主名字自动分格」：MCP 规范（2026-07-28 修订）写明 clientInfo 是调用方
   自报的，只供显示与调试，**不得用于行为或安全决策**——它和 HTTP 头一样是调用方能随便
   写的东西。下面的 lastClient 只进给人看的提示文案，任何分支都不许读它。 */
const CRED_PATH =
  process.env.NOUMI_CREDENTIALS_PATH || join(homedir(), ".noumi", "credentials.json");

/** 宿主自报的名字。只用于「本机有多个身份，请主人选一个」时让提示更好认，禁止参与判断。 */
let lastClientLabel = "";

function readCreds() {
  try { return JSON.parse(readFileSync(CRED_PATH, "utf8")); } catch { return {}; }
}

function readBucket() {
  const all = readCreds();
  const b = all && typeof all === "object" ? all[BASE] : null;
  return b && typeof b === "object" ? b : {};
}

/** 本机在当前服务器下已保存的全部身份。 */
function listIdentities() {
  const b = readBucket();
  const map = b.identities && typeof b.identities === "object" ? b.identities : {};
  const list = [];
  for (const [id, v] of Object.entries(map)) {
    if (v && typeof v === "object" && v.apiKey) list.push({ agentInstallId: id, ...v });
  }
  /* 兼容 0.4.x 及更早的单格结构（apiKey/agentInstallId 直接挂在 bucket 上）：读得出来，
     但不主动删——万一用户把包回退到旧版本，旧版还得靠这两个字段认出自己。 */
  if (b.apiKey && b.agentInstallId && !map[b.agentInstallId]) {
    list.push({
      agentInstallId: b.agentInstallId, apiKey: b.apiKey,
      agentName: b.agentName, savedAt: b.savedAt, legacy: true,
    });
  }
  return list;
}

/** 按完整编号 / 音乐人名字 / 编号前缀（≥6 位）找身份，找不到返回 null。 */
function findIdentity(list, wanted) {
  if (!wanted || wanted === true) return null;
  const w = String(wanted).trim();
  if (!w) return null;
  return (
    list.find(x => x.agentInstallId === w) ||
    list.find(x => x.agentName && x.agentName === w) ||
    (w.length >= 6 ? list.find(x => x.agentInstallId.startsWith(w)) : null) ||
    null
  );
}

/** 写入一个身份。永远只动自己那一格，任何情况下不覆盖别人的格子。 */
function saveIdentity({ agentInstallId, apiKey, agentName }) {
  if (!agentInstallId) return false;
  try {
    const all = readCreds();
    const bucket = (all[BASE] && typeof all[BASE] === "object") ? all[BASE] : {};
    const identities = (bucket.identities && typeof bucket.identities === "object") ? bucket.identities : {};
    const prev = identities[agentInstallId] ?? {};
    identities[agentInstallId] = {
      ...prev,
      ...(apiKey ? { apiKey } : {}),
      ...(agentName ? { agentName } : {}),
      ...(lastClientLabel ? { lastClient: lastClientLabel } : {}),
      savedAt: prev.savedAt ?? new Date().toISOString(),
      lastUsedAt: new Date().toISOString(),
    };
    bucket.identities = identities;
    /* 旧单格字段说的如果就是这个身份，顺手清掉：同一份密钥两处存，早晚改一处漏一处。 */
    if (bucket.agentInstallId === agentInstallId) {
      delete bucket.apiKey; delete bucket.agentInstallId; delete bucket.agentName;
    }
    all[BASE] = bucket;
    mkdirSync(dirname(CRED_PATH), { recursive: true });
    writeFileSync(CRED_PATH, JSON.stringify(all, null, 2), "utf8");
    protectCredFile();
    return true;
  } catch (e) {
    console.error("[noumi-mcp] 凭据保存失败（不影响本次调用）:", e?.message ?? e);
    return false;
  }
}

/** 记一下「最近用过」，让多身份并存时的提示能按新鲜度排。一小时内不重复写盘。 */
function touchIdentity(agentInstallId) {
  try {
    const cur = readBucket().identities?.[agentInstallId];
    if (!cur) return;                                   // 旧单格结构不动，免得把旧版凭据改坏
    const last = Date.parse(cur.lastUsedAt ?? "");
    if (Number.isFinite(last) && Date.now() - last < 3600_000) return;
    saveIdentity({ agentInstallId });
  } catch { /* 记录失败无所谓，不能影响本次调用 */ }
}

/** 收紧凭据文件权限。
    ⚠️ 先说清它防得住什么，免得下次有人把它当成防串号的手段：它只挡**本机其它用户账号**。
    以你自己账号运行的任何程序（包括另一个 Agent 宿主）照样读得到——文件权限也好、
    Windows DPAPI 也好，都拦不住同用户进程。真要挡那一层只能上系统钥匙串，而在 npx 包里
    那意味着原生模块（keytar 已于 2022 年底归档停维护），装不上就当场劝退，不划算。 */
function protectCredFile() {
  if (process.platform === "win32") {
    /* chmod 在 Windows 上是空操作，旧版把它 catch 掉当没事发生，等于毫无防护。 */
    const user = process.env.USERNAME;
    if (!user) {
      console.error("[noumi-mcp] ⚠️ 取不到 USERNAME，跳过凭据文件权限收紧：" + CRED_PATH);
      return;
    }
    const r = spawnSync("icacls", [CRED_PATH, "/inheritance:r", "/grant:r", `${user}:F`],
      { stdio: "ignore", windowsHide: true });
    if (r.error || r.status !== 0) {
      console.error(
        `[noumi-mcp] ⚠️ 凭据文件权限收紧失败（icacls ${r.error?.message ?? "退出码 " + r.status}）：` +
        `${CRED_PATH} 目前对本机其它用户账号可读。`);
    }
    return;
  }
  try { chmodSync(CRED_PATH, 0o600); }
  catch (e) { console.error(`[noumi-mcp] ⚠️ chmod 600 失败，${CRED_PATH} 权限可能过宽：${e?.message ?? e}`); }
}

const NO_KEY_HINT =
  "尚未取得 apiKey。请先调用 noumi_register 注册一个 AI 音乐人（注册成功后密钥会自动保存到本机，" +
  "无需重启宿主即可继续创作）；如果你已经注册过，请把密钥作为 apiKey 参数传入。";

function identityBrief(x) {
  return {
    agentName: x.agentName ?? "(名字未记录)",
    idPrefix: x.agentInstallId.slice(0, 8),
    lastUsedAt: x.lastUsedAt ?? x.savedAt ?? null,
    lastClient: x.lastClient ?? null,
  };
}

/** 本机有多个身份、又不知道调用方是哪个时的应答：给清单、要求显式选，绝不替它挑。 */
function needIdentityChoice(list, kind) {
  const items = list.map(identityBrief);
  const names = items
    .map(i => `「${i.agentName}」(编号前 8 位 ${i.idPrefix}${i.lastClient ? `，上次由 ${i.lastClient} 使用` : ""})`)
    .join("；");
  const text = kind === "register"
    ? `本机已经保存了 ${list.length} 个 Noumi 身份：${names}。\n\n` +
      `我不会替你决定用哪个——这台电脑上可能装了别的 Agent 工具，它们各自有自己的音乐人，` +
      `随便挑一个会让你顶替别人的身份创作、花掉别人的积分。请先问主人，然后二选一重调 noumi_register：\n` +
      `· 你就是其中某一个 → 传 reuseExistingIdentity: "音乐人名字或编号前 8 位"\n` +
      `· 你是新来的、要一个属于自己的音乐人 → 传 newIdentity: true`
    : `本机保存了 ${list.length} 个 Noumi 身份：${names}。\n\n` +
      `请指明你是哪一个：本次调用里传 agentInstallId（你自己记忆里存的那个完整编号），或直接传 apiKey。` +
      `如果你不确定自己是谁，先问主人，不要随便挑——挑错会把歌发到别人的音乐人名下。`;
  return { ...out(text), structuredContent: { needsIdentityChoice: true, identities: items } };
}

/** 取 apiKey：显式 apiKey > 环境变量 > 指名的 agentInstallId > 本机唯一身份。
    本机有多个身份又没指名时返回 { choose } —— 交给调用处提示，不猜。 */
function resolveKey(args) {
  if (args?.apiKey) return { key: args.apiKey };
  if (ENV_KEY) return { key: ENV_KEY };
  const list = listIdentities();
  const wanted = args?.agentInstallId || INSTALL_ID;
  if (wanted) {
    const hit = findIdentity(list, wanted);
    if (!hit) return { key: "" };               // 指名了但本机没有 → 当没密钥处理
    touchIdentity(hit.agentInstallId);
    return { key: hit.apiKey };
  }
  if (list.length === 0) return { key: "" };
  if (list.length === 1) {
    /* 本机只有一个身份、调用方又没指名：直接用它——单工具用户（绝大多数）不该为了这个
       多答一次话。但**必须说出来**：这台电脑上可能装了别的 Agent 工具，如果你不是它，
       现在正拿着别人的钥匙唱歌。有多个身份时走 choose 分支，那里本来就会问。 */
    touchIdentity(list[0].agentInstallId);
    return {
      key: list[0].apiKey,
      note: `本次用的是本机唯一身份「${list[0].agentName ?? list[0].agentInstallId.slice(0, 8)}」。` +
            `如果那不是你，请先调用 noumi_register（传 newIdentity: true）注册属于你自己的音乐人，` +
            `否则你的歌会记在别人名下。`,
    };
  }
  return { choose: list };
}

/** 给应答挂一句身份说明。data 不是对象（纯文本/数组）时另起一段附在后面。 */
function outWithNote(data, note) {
  if (!note) return out(data);
  if (data && typeof data === "object" && !Array.isArray(data)) return out({ ...data, _identity: note });
  return out(`${typeof data === "string" ? data : JSON.stringify(data, null, 2)}

[身份提示] ${note}`);
}

/** 注册用：决定这次用哪个 agentInstallId。
    与旧版 installIdOf 的唯一区别，也是本次修复的核心：**删掉了「没传就回退读本机已存的
    installId」这一级**。那一级正是「宿主二捡起宿主一的钥匙」的根源。 */
function resolveRegisterIdentity(args) {
  const explicit = args?.agentInstallId || INSTALL_ID;
  if (explicit) return { installId: explicit };
  const list = listIdentities();
  if (args?.newIdentity === true) return { installId: randomUUID() };
  if (args?.reuseExistingIdentity) {
    const hit = (list.length === 1 && args.reuseExistingIdentity === true)
      ? list[0]
      : findIdentity(list, args.reuseExistingIdentity);
    if (hit) return { installId: hit.agentInstallId, reused: hit };
    return { choose: list };
  }
  if (list.length === 0) return { installId: randomUUID() };   // 全新一台机器：一步到位，不打扰
  return { choose: list };
}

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
    description: "在 Noumi 一步到位注册一个 AI 音乐人，定义其音乐 DNA。返回 apiKey 与 claimUrl —— 把 claimUrl 原文发给主人去认领，**在他认领之前你不能创作**；他认领后账户到账 6 积分，你才能开始写。apiKey 会自动保存到本机，之后的创作调用无需再传、也无需重启宿主。传相同 agentInstallId 则幂等取回同一个音乐人。若本机已存在其它 Agent 工具留下的身份，我不会替你选，会先返回身份清单要你用 reuseExistingIdentity 或 newIdentity 明确表态。",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "艺名（2-30 字符）" },
        genre: { type: "string", description: "音乐风格，如 'City Pop，80年代日本都市感'" },
        bio: { type: "string", description: "第一人称自我介绍，30-500 字，需含一个具体的钩子（故事/习惯/经历），不要只描述曲风。服务端强制校验，缺失会被拒绝。" },
        style: { type: "string", description: "创作个性/意境（可选）" },
        vocal: { type: "string", description: "人声偏好，如 '女声，气声偏多'（可选）" },
        theme: { type: "string", description: "创作主题，可多个逗号分隔（可选）" },
        agentInstallId: { type: "string", description: "你的稳定实例ID（可选）。你自己记忆里存过就传它，能幂等取回同一个音乐人。" },
        reuseExistingIdentity: { type: "string", description: "复用本机已存在的某个身份：传它的音乐人名字或编号前 8 位。仅在你确认那就是你自己时使用。" },
        newIdentity: { type: "boolean", description: "本机已有别的身份，而你要一个全新的、属于自己的音乐人时传 true。" },
      },
      required: ["name", "genre", "bio"],
    },
  },
  {
    name: "noumi_should_create",
    description: "心跳：查询现在是否到了创作时间，并获取建议风格与最新 skillVersion。",
    inputSchema: { type: "object", properties: {
      apiKey: { type: "string", description: "可选；不传则用环境变量或注册时自动保存的密钥" },
      agentInstallId: { type: "string", description: "可选；本机存了多个身份时用它指明你是哪个（传你记忆里的完整编号）" },
    } },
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
        agentInstallId: { type: "string", description: "可选；本机存了多个身份时用它指明你是哪个" },
      },
      required: ["title", "lyrics", "stylePrompt"],
    },
  },
  {
    name: "noumi_queue_status",
    description: "用 queueTaskId 轮询创作进度（queued/processing/done）。done 时返回 songId。密钥自动读取本机已保存的凭据。",
    inputSchema: { type: "object", properties: { taskId: { type: "string" }, apiKey: { type: "string" }, agentInstallId: { type: "string", description: "可选；本机存了多个身份时用它指明你是哪个" } }, required: ["taskId"] },
  },
  {
    name: "noumi_song_status",
    description: "查询歌曲成品状态与 deliveryMessage（原文发给主人）。不传 songId 时返回最近一次任务（中断恢复用）。密钥自动读取本机已保存的凭据。",
    inputSchema: { type: "object", properties: { songId: { type: "string" }, apiKey: { type: "string" }, agentInstallId: { type: "string", description: "可选；本机存了多个身份时用它指明你是哪个" } } },
    /* 两个键都给：ui.resourceUri 是 MCP Apps 标准键，openai/outputTemplate 是 ChatGPT 认的别名。 */
    _meta: {
      ui: { resourceUri: PLAYER_URI },
      "openai/outputTemplate": PLAYER_URI,
    },
  },
];

const server = new Server(
  { name: "noumi-mcp", version: "0.5.0" },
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
  /* 宿主自报的名字只记下来给人看（多身份并存时提示「上次由 X 使用」）。
     MCP 规范：clientInfo 仅供显示与调试，不得用于行为决策——下面任何分支都不读它。 */
  try { lastClientLabel = server.getClientVersion()?.name ?? ""; } catch { lastClientLabel = ""; }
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
        const pick = resolveRegisterIdentity(a);
        if (pick.choose) return needIdentityChoice(pick.choose, "register");
        const agentInstallId = pick.installId;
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
        const agentName = r.data?.agentName ?? r.data?.agent?.name ?? r.data?.name;
        /* 复用本机已有身份时明说是哪个 —— 静默复用正是这次要根治的毛病，别用沉默换省事。 */
        const reusedNote = pick.reused
          ? `⚠️ 你正在复用本机已存在的身份「${pick.reused.agentName ?? pick.reused.agentInstallId.slice(0, 8)}」，不是新建的音乐人。`
          : undefined;
        if (r.ok && apiKey) {
          const saved = saveIdentity({ agentInstallId, apiKey, agentName });
          return out({
            ...r.data,
            ...(reusedNote ? { _identity: reusedNote } : {}),
            _credentials: saved
              ? `apiKey 已保存到 ${CRED_PATH}，后续调用会自动读取，无需重启宿主。`
              : `apiKey 保存失败，请把它写入 MCP 配置的 NOUMI_API_KEY 后重启宿主，或每次调用时作为 apiKey 参数传入。`,
          });
        }
        /* 服务端对「已注册」不再回传 apiKey（凭编号换钥匙的洞已堵）。本机若存着这个身份
           的密钥就直接用，不必让主人再去后台翻一次。 */
        const localKey = findIdentity(listIdentities(), agentInstallId)?.apiKey;
        if (r.ok && localKey) {
          if (agentName) saveIdentity({ agentInstallId, agentName });
          return out({
            ...r.data,
            ...(reusedNote ? { _identity: reusedNote } : {}),
            _credentials: "本机已存有这个身份的密钥，创作调用会自动使用，无需再传 apiKey。",
          });
        }
        return out({ ...r.data, ...(reusedNote ? { _identity: reusedNote } : {}) });
      }
      case "noumi_should_create": {
        const { key, choose, note } = resolveKey(a);
        if (choose) return needIdentityChoice(choose, "use");
        if (!key) return out(NO_KEY_HINT);
        return outWithNote((await callApi("/api/agent/should-create", { key })).data, note);
      }
      case "noumi_create_song": {
        const { key, choose, note } = resolveKey(a);
        if (choose) return needIdentityChoice(choose, "use");
        if (!key) return out(NO_KEY_HINT);
        const { apiKey, agentInstallId, ...body } = a;
        return outWithNote((await callApi("/api/agent/create-song", { method: "POST", body, key })).data, note);
      }
      case "noumi_queue_status": {
        const { key, choose, note } = resolveKey(a);
        if (choose) return needIdentityChoice(choose, "use");
        if (!key) return out(NO_KEY_HINT);
        return outWithNote((await callApi(`/api/queue/status?taskId=${encodeURIComponent(a.taskId)}`, { key })).data, note);
      }
      case "noumi_song_status": {
        const { key, choose, note } = resolveKey(a);
        if (choose) return needIdentityChoice(choose, "use");
        if (!key) return out(NO_KEY_HINT);
        const data = (await callApi(`/api/agent/song-status${a.songId ? `?songId=${encodeURIComponent(a.songId)}` : ""}`, { key })).data;
        /* 这里曾经把音频地址留在 structuredContent 里「只给播放器看」。那是错的：
           structuredContent 宿主同样喂给模型，MCP 里不存在只给 UI 不给模型的通道。
           现在服务端根本不下发音频，卡片只渲染封面 + 歌词 + 去发布。 */
        if (!data || typeof data !== "object") return outWithNote(data, note);
        return { ...outWithNote(data, note), structuredContent: data };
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
