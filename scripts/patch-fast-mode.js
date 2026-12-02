#!/usr/bin/env node
/**
 * 构建后补丁：为 API key 登录及 requires_openai_auth=false 的自定义 provider 启用 Fast mode（速度选择器）。
 *
 * 上游会用 authMethod 或保存认证结果的局部变量限制速度选择器及
 * service_tier 读取。补丁覆盖以下两类判断，并放行 apikey 与无需 OpenAI 认证的自定义 provider：
 *   X !== "chatgpt"  -> X !== "chatgpt" && X !== "apikey"
 *   X === "chatgpt"  -> X === "chatgpt" || X === "apikey"
 *
 * 目标：fast_mode 权限函数、新版 readServiceTier 的账户回调、
 * 请求侧速度解析器（PAzX）、设置搜索索引（general-speed），
 * 以及界面侧返回 serviceTierAccess 的认证与加载状态判断。
 * 必须匹配完整字段名，避免把 codex_fast_mode 首页提示中的产品类型当作认证。
 */
const fs = require("fs");
const path = require("path");
const { parse } = require("acorn");
const { listJavaScriptFiles, relPath, SRC_DIR } = require("./patch-util");

function walk(node, visitor, parent = null) {
  if (!node || typeof node !== "object") return;
  if (node.type) visitor(node, parent);
  for (const key of Object.keys(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (item && typeof item === "object" && item.type)
          walk(item, visitor, node);
      }
    } else if (child && typeof child === "object" && child.type) {
      walk(child, visitor, node);
    }
  }
}

function isChatGptLiteral(node) {
  return (
    (node.type === "Literal" && node.value === "chatgpt") ||
    (node.type === "TemplateLiteral" &&
      node.expressions.length === 0 &&
      node.quasis.length === 1 &&
      node.quasis[0].value.cooked === "chatgpt")
  );
}

function expressionSourceForApiKeySide(binary, source) {
  if (isChatGptLiteral(binary.right)) return source.slice(binary.left.start, binary.left.end);
  if (isChatGptLiteral(binary.left)) return source.slice(binary.right.start, binary.right.end);
  return null;
}

function isAlreadyExpandedToApiKey(parent, source) {
  if (!parent || parent.type !== "LogicalExpression") return false;
  return source.slice(parent.start, parent.end).includes("apikey");
}

function hasServiceTierAccessResult(node) {
  let found = false;
  walk(node, (child) => {
    // 调用方也会解构同名字段，只接受权限函数实际构造的结果对象。
    if (child.type !== "ObjectExpression") return;
    const keys = child.properties
      .filter((property) => property.type === "Property" && !property.computed)
      .map((property) => property.key.name ?? property.key.value);
    if (keys.includes("serviceTierAccess") && keys.includes("isLoading")) found = true;
  });
  return found;
}

function isFastModeFunction(source, node = null) {
  return /\bfast_mode\b/.test(source) ||
    (source.includes("readServiceTier") && source.includes("getAccount")) ||
    (source.includes("serviceTierAccess") &&
      source.includes("authMethod") && source.includes("isLoading") &&
      (node == null || hasServiceTierAccessResult(node)));
}

function collectPatches(ast, source) {
  const patches = [];

  walk(ast, (node) => {
    // 覆盖后端读取和界面速度权限，避免误伤普通产品类型比较。
    const isFn =
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression";
    if (!isFn) return;

    const fnSrc = source.slice(node.start, node.end);
    if (!isFastModeFunction(fnSrc, node) || !fnSrc.includes("chatgpt")) return;

    walk(node, (child, parent) => {
      if (child.type !== "BinaryExpression") return;

      const childSrc = source.slice(child.start, child.end);

      // 旧版和新版都可能先把 authMethod 保存到局部变量再进行排除判断。
      if (child.operator === "!==") {
        const apiKeySide = expressionSourceForApiKeySide(child, source);
        if (apiKeySide == null) return;
        if (isAlreadyExpandedToApiKey(parent, source)) return;

        // 同一函数可能被外层函数再次遍历，按偏移去重。
        if (patches.some((p) => p.start === child.start)) return;

        patches.push({
          id: "fast_mode_auth_gate",
          start: child.start,
          end: child.end,
          replacement: `(${childSrc}&&${apiKeySide}!==\`apikey\`)`,
          original: childSrc,
        });
        return;
      }

      // 肯定判断同样只额外允许 API key 登录。
      if (child.operator === "===") {
        const apiKeySide = expressionSourceForApiKeySide(child, source);
        if (apiKeySide == null) return;
        if (isAlreadyExpandedToApiKey(parent, source)) return;

        // 同一函数可能被外层函数再次遍历，按偏移去重。
        if (patches.some((p) => p.start === child.start)) return;

        patches.push({
          id: "fast_mode_api_auth_gate",
          start: child.start,
          end: child.end,
          replacement: `(${childSrc}||${apiKeySide}===\`apikey\`)`,
          original: childSrc,
        });
      }
    });
  });

  return patches;
}

function hasPatchedFastModeGate(ast, source) {
  let found = false;
  walk(ast, (node) => {
    if (found) return;
    const isFn =
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression";
    if (!isFn) return;

    const fnSource = source.slice(node.start, node.end);
    if (!isFastModeFunction(fnSource, node) || !fnSource.includes("chatgpt")) return;
    walk(node, (child, parent) => {
      if (
        child.type === "BinaryExpression" &&
        expressionSourceForApiKeySide(child, source) != null &&
        isAlreadyExpandedToApiKey(parent, source)
      ) {
        found = true;
      }
    });
  });
  return found;
}

// Rspack 会把无关模块合并到同一函数中。只改速度设置专属的鉴权判断。
const SPEED_MARK = "/*codex-service-tier-apikey*/";

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasSplitSpeedCandidate(source) {
  return source.includes("__webpack_modules__") && source.includes("chatgpt") && (
    (source.includes("serviceTierAccess") && source.includes("authMethod") && source.includes("isLoading")) ||
    (source.includes("readServiceTier") && source.includes("getAccount")) ||
    (source.includes('"personalAccessToken"') && source.includes('"amazonBedrock"') &&
      (source.includes('"fromConfig"') || source.includes('"general-speed"')))
  );
}

function splitSpeedPatches(source) {
  const patches = [];
  const ui = /([\w$]+)\?\.authMethod==="chatgpt"\|\|\1\?\.authMethod==="personalAccessToken"\|\|\1\?\.authMethod==="amazonBedrock"/g;
  const reader = /([\w$]+)\.account\?\.type==="chatgpt"\|\|\1\.account\?\.type==="amazonBedrock"/g;
  for (const [pattern, kind] of [[ui, "ui"], [reader, "reader"]]) {
    for (const match of source.matchAll(pattern)) {
      const end = match.index + match[0].length;
      const after = source.slice(end, end + 850);
      const id = match[1];
      let replacement;
      let previousOptions;
      if (kind === "ui") {
        const accessPos = after.indexOf("serviceTierAccess:");
        if (accessPos === -1 || !after.slice(0, accessPos).includes("isPending:") ||
            !after.slice(0, accessPos).includes("?.isLoading") || !/^serviceTierAccess:[\w$]+,isLoading:/.test(after.slice(accessPos))) continue;
        replacement = `||${SPEED_MARK}(${id}?.authMethod==="apikey"||${id}?.requiresAuth===!1)`;
        previousOptions = [`||${SPEED_MARK}${id}?.authMethod==="apikey"`];
      } else {
        const before = source.slice(Math.max(0, match.index - 1900), match.index);
        if (!before.includes("async readServiceTier(") || !before.includes('"configRequirements/read"') ||
            !before.includes('"model/list"') || !before.endsWith('getAccount({priority:"critical"});return ')) continue;
        replacement = `||${SPEED_MARK}(${id}.account?.type==="apiKey"||${id}.requiresOpenaiAuth===!1)`;
        previousOptions = [
          `||${SPEED_MARK}${id}.account?.type==="apiKey"`,
          `||${SPEED_MARK}${id}.account?.type==="apikey"`,
        ];
      }
      if (after.startsWith(replacement)) continue;
      const original = previousOptions.find((prev) => after.startsWith(prev)) ?? "";
      patches.push({ start: end, end: end + original.length, original, replacement });
    }
  }

  // 请求侧 PAzX 速度解析器：放行 apikey 与 requiresOpenaiAuth === false（如自定义 base_url provider）。
  const requestResolver = /var([^;{}]*?[, \t]([\w$]+)=[\w$]+\("Dgwo"\)[^;{}]*?);[\w$]+\.d\([\w$]+,\{\},\{e:async function\([\w$,]+\)\{try\{let [\w$]+=await (async function\(([\w$]+),([\w$]+)\)\{let ([\w$]+)=await (\(0,[\w$]+\.[\w$]+\)\(\4,\5\));if\("chatgpt"!==\6&&"personalAccessToken"!==\6&&"amazonBedrock"!==\6\)return null;(let [\w$]+=await \(0,[\w$]+\.[\w$]+\)\(\4,\5,\{priority:"critical"\}\);return \4\.query\.setData\([\w$]+\.[\w$]+,\{authMethod:\6,hostId:\5\},[\w$]+\),\(0,[\w$]+\.[\w$]+\)\([\w$]+\))\}\(([\w$]+),([\w$]+)\))/g;
  for (const match of source.matchAll(requestResolver)) {
    const after = source.slice(match.index + match[0].length, match.index + match[0].length + 900);
    if (!after.includes('"fromConfig"') || !after.includes("service_tier") || !after.includes('"model/list"')) continue;
    const [, , dgwoVar, iife, pScope, pHost, authVar, authCall, restBody, callScope, callHost] = match;
    const iifeStart = match.index + match[0].lastIndexOf(iife);
    const iifeEnd = iifeStart + iife.length;
    const replacement =
      `async function(${pScope},${pHost},__codexDgwo){` +
      `let ${authVar}=await ${authCall};` +
      `if("chatgpt"!==${authVar}&&"personalAccessToken"!==${authVar}&&"amazonBedrock"!==${authVar}` +
      `&&${SPEED_MARK}"apikey"!==${authVar}` +
      `&&!(null==${authVar}&&(await Promise.resolve().then(()=>(0,__codexDgwo.V)(${pScope},${pHost}).sendRequest("account/read",{refreshToken:!1},{priority:"critical"})).catch(()=>null))?.requiresOpenaiAuth===!1))` +
      `return null;${restBody}` +
      `}(${callScope},${callHost},${dgwoVar})`;
    patches.push({ start: iifeStart, end: iifeEnd, original: iife, replacement });
  }

  // 设置搜索索引中的 general-speed 入口：兼容 apikey 与 requiresOpenaiAuth === false，同时保留原缓存键 authMethod=null。
  const speedSearchHelper = /function ([\w$]+)\(([\w$]+),([\w$]+)\)\{let ([\w$]+)="local"===\3\?\2\(([\w$]+\.[\w$]+)\):\2\(([\w$]+\.[\w$]+),\3\);if\(null==\4\|\|\("authLoading"in \4\?\4\.authLoading:\4\.isLoading\)\)return null;let\{authMethod:([\w$]+)\}=\4;return"chatgpt"===\7\|\|"personalAccessToken"===\7\|\|"amazonBedrock"===\7\?\7:null\}/g;
  for (const match of source.matchAll(speedSearchHelper)) {
    const [, fnName, pGet, pHost, stateVar, localAtom, hostAtom, authVar] = match;
    const beforeStart = Math.max(0, match.index - 1800);
    const before = source.slice(beforeStart, match.index);
    if (!before.includes('"general-speed"')) continue;
    const escapedFn = escapeRegExp(fnName);
    const guardRe = new RegExp(
      `([\\w$]+)=${escapedFn}\\(([\\w$]+),[\\w$]+\\),[\\w$]+=\\2\\([\\w$]+\\.[\\w$]+\\),([\\w$]+)=${escapedFn}\\(\\2,[\\w$]+\\);(if\\(null==\\1\\|\\|null==\\3\\)return null;)`,
    );
    const guardMatch = guardRe.exec(before);
    if (!guardMatch) continue;
    const [, firstAuth, , secondAuth, guardStmt] = guardMatch;
    const guardStart = beforeStart + guardMatch.index + guardMatch[0].lastIndexOf(guardStmt);
    const guardReplacement = `if(${SPEED_MARK}!1===${firstAuth}||!1===${secondAuth})return null;`;
    const helperReplacement =
      `function ${fnName}(${pGet},${pHost}){` +
      `let ${stateVar}="local"===${pHost}?${pGet}(${localAtom}):${pGet}(${hostAtom},${pHost});` +
      `if(null==${stateVar}||("authLoading"in ${stateVar}?${stateVar}.authLoading:${stateVar}.isLoading))return!1;` +
      `let{authMethod:${authVar}}=${stateVar};` +
      `return"chatgpt"===${authVar}||"personalAccessToken"===${authVar}||"amazonBedrock"===${authVar}||${SPEED_MARK}"apikey"===${authVar}` +
      `?${authVar}:null==${authVar}&&${pGet}(${hostAtom},${pHost})?.account?.requiresOpenaiAuth===!1?null:!1}`;
    patches.push(
      { start: guardStart, end: guardStart + guardStmt.length, original: guardStmt, replacement: guardReplacement },
      { start: match.index, end: match.index + match[0].length, original: match[0], replacement: helperReplacement },
    );
  }

  return patches;
}

function patchSource(source) {
  const split = source.includes("__webpack_modules__");
  if (split ? !hasSplitSpeedCandidate(source) : (!isFastModeFunction(source) || !source.includes("chatgpt"))) {
    return { status: "not-applicable", source, patches: [] };
  }

  let ast;
  try {
    ast = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  } catch (error) {
    return { status: "parse-error", source, error };
  }

  const patches = (split ? splitSpeedPatches(source) : collectPatches(ast, source)).sort((a, b) => b.start - a.start);
  if (patches.length === 0) {
    return {
      status: (split ? source.includes(SPEED_MARK) : hasPatchedFastModeGate(ast, source))
        ? "already-patched"
        : "not-applicable",
      source,
      patches: [],
    };
  }

  let code = source;
  for (const patch of patches) {
    code = code.slice(0, patch.start) + patch.replacement + code.slice(patch.end);
  }

  // 写回前重新解析，避免生成损坏的压缩代码。
  try {
    parse(code, { ecmaVersion: "latest", sourceType: "module" });
  } catch (error) {
    return { status: "invalid-output", source, patches, error };
  }

  return { status: "patched", source: code, patches };
}

function main() {
  const args = process.argv.slice(2);
  const isCheck = args.includes("--check");
  const platform = args.find((a) =>
    ["mac-arm64", "mac-x64", "win"].includes(a),
  );

  const platforms = platform
    ? [platform]
    : ["mac-arm64", "mac-x64", "win"].filter((p) =>
        fs.existsSync(path.join(SRC_DIR, p, "_asar", "webview", "assets")),
      );

  const targets = [];
  for (const plat of platforms) {
    const assetsDir = path.join(SRC_DIR, plat, "_asar", "webview", "assets");
    if (!fs.existsSync(assetsDir)) continue;
    for (const f of listJavaScriptFiles(assetsDir)) {
      if (!f.endsWith(".js")) continue;
      const fp = path.join(assetsDir, f);
      const src = fs.readFileSync(fp, "utf-8");
      if (src.includes("chatgpt") && (hasSplitSpeedCandidate(src) || isFastModeFunction(src))) {
        targets.push({ platform: plat, path: fp });
      }
    }
  }

  if (targets.length === 0) {
    if (platform) throw new Error(`[${platform}] No chunk contains fast_mode gate logic`);
    console.log("  [skip] No chunk contains fast_mode gate logic");
    return;
  }

  let totalPatched = 0;
  let totalFound = 0;
  let failed = 0;
  const relevantPlatforms = new Set();

  for (const bundle of targets) {
    const source = fs.readFileSync(bundle.path, "utf-8");

    const t0 = Date.now();
    const result = patchSource(source);
    if (result.status === "parse-error") {
      console.log(`  [x] ${relPath(bundle.path)}: parse failed`);
      failed++;
      continue;
    }
    if (result.status === "already-patched") {
      relevantPlatforms.add(bundle.platform);
      continue;
    }
    if (result.status === "invalid-output") {
      console.log(`  [x] ${relPath(bundle.path)}: patched output is invalid`);
      failed++;
      continue;
    }

    const patches = result.patches;

    if (patches.length === 0) continue;
    relevantPlatforms.add(bundle.platform);
    totalFound += patches.length;

    console.log(
      `  [${bundle.platform}] ${relPath(bundle.path)} (parse ${Date.now() - t0}ms)`,
    );

    if (isCheck) {
      for (const p of patches) {
        console.log(`    [?] offset ${p.start}: ${p.original} -> ${p.replacement}`);
      }
      continue;
    }

    for (const p of patches) {
      console.log(`    * ${p.original} -> ${p.replacement}`);
    }

    fs.writeFileSync(bundle.path, result.source, "utf-8");
    totalPatched += patches.length;
  }

  if (totalPatched > 0) {
    console.log(`  [ok] ${totalPatched} auth gate(s) removed`);
  } else if (isCheck && totalFound > 0) {
    console.log(`  [check] ${totalFound} auth gate(s) would be patched`);
  } else {
    console.log("  [ok] fast_mode auth gates already patched or absent");
  }

  for (const currentPlatform of platforms) {
    if (!relevantPlatforms.has(currentPlatform)) {
      console.log(`  [x] [${currentPlatform}] no recognized fast_mode auth gate`);
      failed++;
    }
  }
  if (failed > 0) process.exitCode = 1;
}

if (require.main === module) main();

module.exports = { collectPatches, patchSource, splitSpeedPatches };
