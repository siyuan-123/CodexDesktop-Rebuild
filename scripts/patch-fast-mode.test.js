const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");

const { patchSource } = require("./patch-fast-mode");

test("局部变量形式的排除判断只额外放行 apikey", () => {
  const source = [
    `async function fastModeEnabled(){`,
    `let n=await getAuthMethod();`,
    `if(n!==\`chatgpt\`)return!1;`,
    `return requirements.fast_mode!==!1`,
    `}`,
  ].join("");

  const result = patchSource(source);

  assert.equal(result.status, "patched");
  assert.match(result.source, /n!==`chatgpt`&&n!==`apikey`/);
  assert.equal(patchSource(result.source).status, "already-patched");
});

test("肯定判断同时允许 chatgpt 与 apikey", () => {
  const source =
    "function canUseFastMode(auth){return auth.authMethod===`chatgpt`&&requirements.fast_mode!==!1}";

  const result = patchSource(source);

  assert.equal(result.status, "patched");
  assert.match(
    result.source,
    /auth\.authMethod===`chatgpt`\|\|auth\.authMethod===`apikey`/,
  );
  assert.equal(patchSource(result.source).status, "already-patched");
});

test("fast_mode 函数之外的认证判断保持不变", () => {
  const source = "function unrelated(n){return n!==`chatgpt`}";

  const result = patchSource(source);

  assert.equal(result.status, "not-applicable");
  assert.equal(result.source, source);
});

test("认证扩展保留 fast_mode 显式关闭的优先级", () => {
  const source = "function allowed(auth){return auth===`chatgpt`&&requirements.fast_mode!==!1}";
  const result = patchSource(source);
  for (const enabled of [false, true]) {
    const allowed = vm.runInNewContext(`${result.source};allowed`, {
      requirements: { fast_mode: enabled },
    });
    assert.equal(allowed("chatgpt"), enabled);
    assert.equal(allowed("apikey"), enabled);
    assert.equal(allowed("unknown"), false);
  }
});

test("新版读取保存的速度设置允许 API key 并保留其他认证分支", async () => {
  const source = "function create(client){return{async readServiceTier(){let r=await client.getAccount();return r.account?.type===`chatgpt`||r.account?.type===`amazonBedrock`}}}";
  const result = patchSource(source);
  assert.equal(result.status, "patched");
  const create = vm.runInNewContext(`${result.source};create`);
  for (const type of ["chatgpt", "apikey", "amazonBedrock", "unknown"]) {
    const client = create({ getAccount: async () => ({ account: { type } }) });
    assert.equal(await client.readServiceTier(), type !== "unknown");
  }
  assert.equal(patchSource(result.source).status, "already-patched");
});

test("首页 fast mode 提示中的 chatgpt 产品类型不能被误改", () => {
  const source = "function beacon(product){return{codex_fast_mode_eligible:product===`chatgpt`&&enabled}}";
  const result = patchSource(source);
  assert.equal(result.status, "not-applicable");
  assert.equal(result.source, source);
});

test("新版界面速度权限允许 API key，保留加载状态与服务端限制", () => {
  // 该入口不再直接包含 fast_mode 字段，由下游函数解析服务端要求。
  const source = [
    "function access(auth,data,pending){",
    "const allowed=auth?.authMethod===`chatgpt`||auth?.authMethod===`personalAccessToken`||auth?.authMethod===`amazonBedrock`;",
    "const isLoading=!!auth?.isLoading||allowed&&pending;",
    "return{serviceTierAccess:allowed&&!isLoading&&data!=null?readAccess(data):null,isLoading}",
    "}",
  ].join("");
  const result = patchSource(source);
  assert.equal(result.status, "patched");
  assert.equal(result.patches.length, 1);
  const access = vm.runInNewContext(`${result.source};access`, {
    readAccess: (data) => ({ fast: data.fast_mode !== false }),
  });
  for (const authMethod of ["chatgpt", "apikey", "personalAccessToken", "amazonBedrock"]) {
    for (const fast_mode of [false, true, undefined]) {
      const state = access({ authMethod }, { fast_mode }, false);
      assert.equal(state.serviceTierAccess.fast, fast_mode !== false);
      assert.equal(state.isLoading, false);
    }
    assert.equal(access({ authMethod, isLoading: true }, {}, false).serviceTierAccess, null);
    assert.equal(access({ authMethod }, {}, true).serviceTierAccess, null);
    assert.equal(access({ authMethod }, null, false).serviceTierAccess, null);
  }
  assert.equal(access({ authMethod: "unknown" }, {}, false).serviceTierAccess, null);
  assert.equal(access(null, {}, false).serviceTierAccess, null);
  assert.equal(patchSource(result.source).status, "already-patched");
});

test("消费速度权限的模型菜单保留其自身的账户限制", () => {
  const source = "function choose(auth,input){const{serviceTierAccess:access,isLoading}=input;return auth.authMethod===`chatgpt`&&!isLoading&&access}";
  const result = patchSource(source);
  assert.equal(result.status, "not-applicable");
  assert.equal(result.source, source);
});

test("新版区分界面 apikey 与 account/read 的 apiKey，同时兼容 requires_openai_auth=false 并保留后端读取限制", async () => {
  const source = `const __webpack_modules__={};
    function access(g, requirements, pending) {
      let f=g?.authMethod==="chatgpt"||g?.authMethod==="personalAccessToken"||g?.authMethod==="amazonBedrock";
      let {isPending:h}=pending,w=!!g?.isLoading||f&&h;
      const accessResult=f&&!w?requirements?.fast_mode!==false:null;return{serviceTierAccess:accessResult,isLoading:w}
    }
    const reader={async readServiceTier(e){
      const calls=["configRequirements/read","model/list"];
      let n=await e.getAccount({priority:"critical"});return n.account?.type==="chatgpt"||n.account?.type==="amazonBedrock"
    }};`;
  const result = patchSource(source);
  assert.equal(result.patches.length, 2);
  const {access, reader} = vm.runInNewContext(result.source + ";({access,reader})");
  assert.equal(access({ authMethod: "apikey", requiresAuth: true }, {}, {}).serviceTierAccess, true);
  assert.equal(access({ authMethod: null, requiresAuth: false }, {}, {}).serviceTierAccess, true);
  assert.equal(access({ authMethod: null, requiresAuth: false }, { fast_mode: false }, {}).serviceTierAccess, false);
  assert.equal(access({ authMethod: null, requiresAuth: false, isLoading: true }, {}, {}).serviceTierAccess, null);
  assert.equal(access({ authMethod: null, requiresAuth: true }, {}, {}).serviceTierAccess, null);
  assert.equal(access({ authMethod: "copilot", requiresAuth: true }, {}, {}).serviceTierAccess, null);
  assert.equal(access({ authMethod: "apikey" }, {fast_mode:false}, {}).serviceTierAccess, false);
  assert.equal(access({ authMethod: "apikey" }, {}, {isPending:true}).serviceTierAccess, null);
  for (const [accountResult, expected] of [
    [{ account: { type: "apiKey" }, requiresOpenaiAuth: true }, true],
    [{ account: null, requiresOpenaiAuth: false }, true],
    [{ account: null, requiresOpenaiAuth: true }, false],
    [{ account: { type: "unknown" } }, false],
  ]) {
    assert.equal(await reader.readServiceTier({getAccount: async () => accountResult}), expected);
  }
  assert.equal(patchSource(result.source).status, "already-patched");

  // 兼容旧补丁输出原地升级并保持幂等。
  const oldPatched = `const __webpack_modules__={};
    function access(g, requirements, pending) {
      let f=g?.authMethod==="chatgpt"||g?.authMethod==="personalAccessToken"||g?.authMethod==="amazonBedrock"||/*codex-service-tier-apikey*/g?.authMethod==="apikey";
      let {isPending:h}=pending,w=!!g?.isLoading||f&&h;
      const accessResult=f&&!w?requirements?.fast_mode!==false:null;return{serviceTierAccess:accessResult,isLoading:w}
    }
    const reader={async readServiceTier(e){
      const calls=["configRequirements/read","model/list"];
      let n=await e.getAccount({priority:"critical"});return n.account?.type==="chatgpt"||n.account?.type==="amazonBedrock"||/*codex-service-tier-apikey*/n.account?.type==="apiKey"
    }};`;
  const upgraded = patchSource(oldPatched);
  assert.equal(upgraded.status, "patched");
  assert.equal(upgraded.patches.length, 2);
  assert.equal(patchSource(upgraded.source).status, "already-patched");
});

test("请求侧 PAzX 速度解析器放行 apikey 与 requiresOpenaiAuth=false，规避变量遮蔽并保持 Copilot/未登录拒绝", async () => {
  const source = [
    "const __webpack_modules__={PAzX(e,t,r){",
    'var n=r("eWgO"),i=r("Dgwo"),a=r("tl5a"),l=r("wCOm"),o=r("mGK9"),s=r("B81s"),c=r("WFY2"),u=r("l2g8");',
    'r.d(t,{},{e:async function(e,t,r,d,f){try{let m=await async function(e,t){let r=await (0,o.s)(e,t);if("chatgpt"!==r&&"personalAccessToken"!==r&&"amazonBedrock"!==r)return null;let i=await (0,s.Wr)(e,t,{priority:"critical"});return e.query.setData(s.b9,{authMethod:r,hostId:t},i),(0,n.W6)(i)}(e,t);if(void 0!==d)return(0,u.E_)(null,d,m);let h=e.get(a.QN,t);if("fromConfig"!==h.type)return(0,u.E_)(null,(0,u.qh)(h,null),m);return"model/list"+g.service_tier}catch(e){return null}}})}}',
  ].join("");
  const result = patchSource(source);
  assert.equal(result.status, "patched");
  assert.equal(result.patches.length, 1);
  assert.equal(patchSource(result.source).status, "already-patched");

  const runCase = async ({ authMethod, accountRead, fastMode = true }) => {
    let accountCalls = 0;
    const setDataCalls = [];
    const mods = {
      eWgO: { W6: (req) => ({ fast: req.requirements?.featureRequirements?.fast_mode !== false }) },
      Dgwo: {
        V: () => ({
          sendRequest: async (method) => {
            if (method === "account/read") {
              accountCalls++;
              return accountRead();
            }
            return { data: [] };
          },
        }),
      },
      tl5a: { QN: "qn" },
      wCOm: {},
      mGK9: { s: async () => authMethod },
      B81s: {
        b9: "b9",
        Wr: async () => ({ requirements: { featureRequirements: { fast_mode: fastMode } } }),
      },
      WFY2: { v: { error() {} } },
      l2g8: { E_: (_m, tier, access) => (access?.fast ? tier : null), qh: () => null },
    };
    const exported = {};
    const req = (id) => mods[id];
    req.d = (_t, _a, defs) => Object.assign(exported, defs);
    const factory = vm.runInNewContext(`(${result.source.replace(/^const __webpack_modules__=/, "")}).PAzX`);
    factory({}, exported, req);
    const scope = {
      get: () => ({ type: "fromConfig" }),
      query: { setData: (...args) => setDataCalls.push(args) },
    };
    const tier = await exported.e(scope, "local", null, "priority", null);
    return { tier, accountCalls, setDataCalls };
  };

  const apiKeyRes = await runCase({ authMethod: "apikey", accountRead: () => { throw new Error("unexpected"); } });
  assert.equal(apiKeyRes.tier, "priority");
  assert.equal(apiKeyRes.accountCalls, 0);

  const customProviderRes = await runCase({
    authMethod: null,
    accountRead: () => ({ account: null, requiresOpenaiAuth: false }),
  });
  assert.equal(customProviderRes.tier, "priority");
  assert.equal(customProviderRes.accountCalls, 1);
  assert.deepEqual({ ...customProviderRes.setDataCalls[0][1] }, { authMethod: null, hostId: "local" });

  const disabledRes = await runCase({
    authMethod: null,
    accountRead: () => ({ account: null, requiresOpenaiAuth: false }),
    fastMode: false,
  });
  assert.equal(disabledRes.tier, null);

  const loggedOutRes = await runCase({
    authMethod: null,
    accountRead: () => ({ account: null, requiresOpenaiAuth: true }),
  });
  assert.equal(loggedOutRes.tier, null);

  const copilotRes = await runCase({
    authMethod: "copilot",
    accountRead: () => { throw new Error("unexpected"); },
  });
  assert.equal(copilotRes.tier, null);
  assert.equal(copilotRes.accountCalls, 0);
});

test("设置搜索索引 general-speed 兼容 apikey 与 requiresOpenaiAuth=false，保留原缓存键与 Copilot 限制", () => {
  const source = [
    "const __webpack_modules__={Txlw(e,t,a){",
    'const C={section:"general-settings",id:"general-speed"};',
    "const evalSpeed=(e)=>{let{hostId:t,cwd:a}=e(g.XH,null),n=_(e,t),r=e(l.Dc),o=_(e,r);if(null==n||null==o)return null;return{hostAuth:n,localAuth:o}};",
    'function _(e,t){let a="local"===t?e(c.$S):e(o.bV,t);if(null==a||("authLoading"in a?a.authLoading:a.isLoading))return null;let{authMethod:n}=a;return"chatgpt"===n||"personalAccessToken"===n||"amazonBedrock"===n?n:null}',
    "return evalSpeed;}}",
  ].join("");
  const result = patchSource(source);
  assert.equal(result.status, "patched");
  assert.equal(result.patches.length, 2);
  assert.equal(patchSource(result.source).status, "already-patched");

  const runCase = ({ localAuthState, hostAuthState, hostId = "local" }) => {
    const evalSpeed = vm.runInNewContext(
      `(${result.source.replace(/^const __webpack_modules__=/, "")}).Txlw()`,
      {
        g: { XH: "XH" },
        l: { Dc: "Dc" },
        c: { $S: "$S" },
        o: { bV: "bV" },
      },
    );
    const get = (atom) => {
      if (atom === "XH") return { hostId, cwd: "/tmp" };
      if (atom === "Dc") return "local";
      if (atom === "$S") return localAuthState;
      if (atom === "bV") return hostAuthState;
      return null;
    };
    const out = evalSpeed(get);
    return out == null ? out : { ...out };
  };

  assert.deepEqual(
    runCase({
      localAuthState: { authLoading: false, authMethod: "apikey" },
      hostAuthState: { isLoading: false, authMethod: "apikey", account: { type: "apiKey", requiresOpenaiAuth: true } },
    }),
    { hostAuth: "apikey", localAuth: "apikey" },
  );
  assert.deepEqual(
    runCase({
      localAuthState: { authLoading: false, authMethod: null },
      hostAuthState: { isLoading: false, authMethod: null, account: { account: null, requiresOpenaiAuth: false } },
    }),
    { hostAuth: null, localAuth: null },
  );
  assert.equal(
    runCase({
      localAuthState: { authLoading: false, authMethod: null },
      hostAuthState: { isLoading: false, authMethod: null, account: { account: null, requiresOpenaiAuth: true } },
    }),
    null,
  );
  assert.equal(
    runCase({
      localAuthState: { authLoading: false, authMethod: "copilot" },
      hostAuthState: { isLoading: false, authMethod: null, account: { account: null, requiresOpenaiAuth: false } },
    }),
    null,
  );
  assert.equal(
    runCase({
      localAuthState: { authLoading: true, authMethod: "apikey" },
      hostAuthState: { isLoading: false, authMethod: "apikey", account: { requiresOpenaiAuth: false } },
    }),
    null,
  );
});
