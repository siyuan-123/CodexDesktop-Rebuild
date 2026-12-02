const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const { findTargets, patchSource } = require("./patch-realtime-voice-auth");

// 26.1120 的语音权限被内联到共享权限函数，旁边同时存在 Work Cloud 的认证限制。
const inlineVoiceSource = `function access(e,t,allowed){return allowed?{status:"allowed"}:{status:"denied",reason:"policy"}}
function permissions(e,t){var n,r;let i,s;
function cloud(n,r){let i=access(e,t,n,r);return"chatgpt"!==e.authMethod&&"allowed"===i.status?{status:"denied",reason:"unsupported-auth"}:i}
return{voice:(n=e,r=t,i=r?.permissions,s=access(n,r,null==i||i.includes("chatgpt.workspace.feature.voice.access"),{freeAndGoPlansAllowed:!0}),"chatgpt"!==n.authMethod&&"allowed"===s.status?{status:"denied",reason:"unsupported-auth"}:s),workCloud:cloud(t?.adminWorkModeEnabled,{freeAndGoPlansAllowed:!1})}}`;

test("内联语音权限仅扩展 API key，保留工作区限制与同模块 Cloud 鉴权", () => {
  const result = patchSource(inlineVoiceSource);
  assert.equal(result.status, "patched");
  assert.equal(result.patches.length, 1);
  const permissions = vm.runInNewContext(`${result.source};permissions`);
  for (const authMethod of ["chatgpt", "apikey", "copilot", null]) {
    const allowed = permissions({ authMethod }, { adminWorkModeEnabled: true });
    assert.equal(allowed.voice.status, ["chatgpt", "apikey"].includes(authMethod) ? "allowed" : "denied");
    assert.equal(allowed.workCloud.status, authMethod === "chatgpt" ? "allowed" : "denied");
    const denied = permissions({ authMethod }, { permissions: [], adminWorkModeEnabled: false });
    assert.equal(denied.voice.reason, "policy");
    assert.equal(denied.workCloud.reason, "policy");
  }
  assert.equal(patchSource(result.source).status, "already-patched");
  assert.equal(patchSource(result.source).source, result.source);
});

test("语音补丁递归发现 async 分片，排除 source map 并限制目标平台", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-voice-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const platform of ["win", "mac-x64"]) {
    const assets = path.join(root, platform, "_asar/webview/assets/async");
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(assets, "49792.hash.js"), inlineVoiceSource);
    fs.writeFileSync(path.join(assets, "49792.hash.js.map"), inlineVoiceSource);
  }
  const targets = findTargets(["win"], root);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].platform, "win");
  assert.equal(path.basename(targets[0].path), "49792.hash.js");
  assert.equal(patchSource(fs.readFileSync(targets[0].path, "utf8")).status, "patched");
});

test("Windows 语音权限判断额外允许 apikey", () => {
  const source = [
    "function voiceAccess(e,t){",
    "let n=t?.permissions,r=access(e,t,n==null||n.includes(VOICE),",
    "{freeAndGoPlansAllowed:!0});",
    "return e.authMethod!==`chatgpt`&&r.status===`allowed`?",
    "{status:`denied`,reason:`unsupported-auth`}:r",
    "}",
  ].join("");

  const result = patchSource(source);

  assert.equal(result.status, "patched");
  assert.match(
    result.source,
    /e\.authMethod!==`chatgpt`&&e\.authMethod!==`apikey`/,
  );
  assert.equal(patchSource(result.source).status, "already-patched");
});

test("macOS 的 freePlanAllowed 形态同样受支持", () => {
  const source = [
    "function voiceAccess(e,t){",
    "let n=t?.permissions,r=access(e,t,n==null||n.includes(VOICE),",
    "{freePlanAllowed:!0});",
    "return e.authMethod!==\"chatgpt\"&&r.status===\"allowed\"?",
    "{status:\"denied\",reason:\"unsupported-auth\"}:r",
    "}",
  ].join("");

  const result = patchSource(source);

  assert.equal(result.status, "patched");
  assert.match(
    result.source,
    /e\.authMethod!=="chatgpt"&&e\.authMethod!==`apikey`/,
  );
});

test("Work Cloud 的 chatgpt 判断保持不变", () => {
  const source = [
    "function workAccess(e,t){",
    "let n=access(e,t,t?.adminWorkModeEnabled,{freePlanAllowed:!1}),",
    "i=e.authMethod===`chatgpt`;",
    "return{workCloud:!i&&n.status===`allowed`?",
    "{status:`denied`,reason:`unsupported-auth`}:n}",
    "}",
  ].join("");

  const result = patchSource(source);

  assert.equal(result.status, "not-applicable");
  assert.equal(result.source, source);
});

test("不带语音权限标记的认证判断保持不变", () => {
  const source = [
    "function unrelated(e,r){",
    "return e.authMethod!==`chatgpt`&&r.status===`allowed`?",
    "{status:`denied`,reason:`unsupported-auth`}:r",
    "}",
  ].join("");

  const result = patchSource(source);

  assert.equal(result.status, "not-applicable");
  assert.equal(result.source, source);
});
