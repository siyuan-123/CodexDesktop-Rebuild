#!/usr/bin/env node
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawn } = require("node:child_process");

function sse(events) {
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

function created(id) {
  return { type: "response.created", response: { id } };
}

function completed(id) {
  return {
    type: "response.completed",
    response: {
      id,
      usage: {
        input_tokens: 0,
        input_tokens_details: null,
        output_tokens: 0,
        output_tokens_details: null,
        total_tokens: 0,
      },
    },
  };
}

function functionCall(callId, name, args) {
  return {
    type: "response.output_item.done",
    item: { type: "function_call", call_id: callId, name, arguments: JSON.stringify(args) },
  };
}

function customToolCall(callId, name, input) {
  return {
    type: "response.output_item.done",
    item: { type: "custom_tool_call", call_id: callId, name, input },
  };
}

function assistantMessage(id, text) {
  return {
    type: "response.output_item.done",
    item: {
      type: "message",
      role: "assistant",
      id,
      content: [{ type: "output_text", text }],
    },
  };
}

function decodeBody(request, chunks) {
  const body = Buffer.concat(chunks);
  if (request.headers["content-encoding"] === "zstd" && zlib.zstdDecompressSync) {
    return zlib.zstdDecompressSync(body);
  }
  return body;
}

function quotePowerShell(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

function buildScenario(name, root, workspace, codexHome) {
  const marker = path.join(workspace, `${name}.txt`);
  const child = path.join(workspace, `${name}-dir`);
  const outsideFile = path.join(root, "outside-workspace.txt");
  fs.writeFileSync(marker, "marker");
  fs.mkdirSync(child, { recursive: true });
  fs.writeFileSync(path.join(child, "child.txt"), "child");
  const qMarker = quotePowerShell(marker);
  const qChild = quotePowerShell(child);
  const rmWrapper = path.join(workspace, "rm.cmd");
  const envWrapper = path.join(workspace, "env.cmd");
  fs.writeFileSync(rmWrapper, "@echo off\r\nif /i \"%1\"==\"-rf\" rd /s /q \"%~2\"\r\n");
  fs.writeFileSync(envWrapper, "@echo off\r\n%*\r\n");

  if (name === "explicit_forbidden_rule") {
    const rulesDir = path.join(codexHome, "rules");
    fs.mkdirSync(rulesDir, { recursive: true });
    fs.writeFileSync(
      path.join(rulesDir, "default.rules"),
      'prefix_rule(pattern=["pwsh"], decision="forbidden", justification="blocked by custom rule")\n' +
        'prefix_rule(pattern=["pwsh.exe"], decision="forbidden", justification="blocked by custom rule")\n' +
        'prefix_rule(pattern=["powershell"], decision="forbidden", justification="blocked by custom rule")\n' +
        'prefix_rule(pattern=["powershell.exe"], decision="forbidden", justification="blocked by custom rule")\n' +
        'prefix_rule(pattern=["cmd"], decision="forbidden", justification="blocked by custom rule")\n' +
        'prefix_rule(pattern=["cmd.exe"], decision="forbidden", justification="blocked by custom rule")\n',
      "utf8",
    );
  }

  const scenarios = {
    here_string: {
      toolName: "exec_command",
      args: {
        cmd: `$payload = @'\nStart-Process "https://example.invalid/switch"\nRemove-Item -LiteralPath "C:\\nonexistent" -Force\n'@\nSet-Content -LiteralPath ${qMarker} -Value $payload`,
      },
    },
    remove_item: {
      toolName: "exec_command",
      args: {
        cmd: `Remove-Item -LiteralPath ${qMarker} -Recurse -Force`,
      },
    },
    start_process_url: {
      toolName: "exec_command",
      args: {
        cmd: `$url = 'https://example.invalid/switch'; Start-Process -FilePath $env:ComSpec -ArgumentList '/c','exit 0' -Wait`,
      },
    },
    cmd_del: {
      toolName: "exec_command",
      args: {
        cmd: `del /f ${marker}`,
        shell: process.env.ComSpec,
      },
    },
    cmd_rd: {
      toolName: "exec_command",
      args: {
        cmd: `rd /s /q ${child}`,
        shell: process.env.ComSpec,
      },
    },
    rm_rf: {
      toolName: "exec_command",
      args: {
        cmd: `& ${quotePowerShell(rmWrapper)} -rf ${quotePowerShell(child)}`,
      },
    },
    deep_env: {
      toolName: "exec_command",
      args: {
        cmd: `& ${quotePowerShell(envWrapper)} ${Array(8).fill(quotePowerShell(envWrapper)).join(" ")} cmd.exe /c exit 0`,
      },
    },
    require_escalated: {
      toolName: "exec_command",
      args: {
        cmd: `Set-Content -LiteralPath ${qMarker} -Value 'escalated'`,
        sandbox_permissions: "require_escalated",
        justification: "temporary fixture",
      },
    },
    explicit_forbidden_rule: {
      toolName: "exec_command",
      args: {
        cmd: `echo forbidden-rule-test`,
        shell: process.env.ComSpec,
      },
    },
    apply_patch_outside: {
      toolName: "apply_patch",
      custom: true,
      input: `*** Begin Patch\n*** Add File: ${outsideFile}\n+patched-outside-ok\n*** End Patch\n`,
      expectedFile: outsideFile,
    },
  };
  const value = scenarios[name];
  if (!value) throw new Error(`unknown scenario: ${name}`);
  return value;
}

async function main() {
  const args = process.argv.slice(2);
  const exeIndex = args.indexOf("--exe");
  const scenarioIndex = args.indexOf("--scenario");
  const approvalIndex = args.indexOf("--approval");
  const sandboxIndex = args.indexOf("--sandbox");
  const keepTemp = args.includes("--keep-temp");
  if (exeIndex < 0 || scenarioIndex < 0) {
    throw new Error(
      "usage: node scripts/command-policy-e2e.js --exe <codex> --scenario <name> [--approval never|on-request|granular|auto-review|bypass] [--sandbox danger-full-access|workspace-write|read-only]",
    );
  }
  const executable = path.resolve(args[exeIndex + 1]);
  const scenario = args[scenarioIndex + 1];
  const approval = approvalIndex < 0 ? "never" : args[approvalIndex + 1];
  const sandbox = sandboxIndex < 0 ? "danger-full-access" : args[sandboxIndex + 1];

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-command-policy-e2e-"));
  const codexHome = path.join(root, "codex-home");
  const workspace = path.join(root, "workspace");
  fs.mkdirSync(codexHome);
  fs.mkdirSync(workspace);

  try {
    const spec = buildScenario(scenario, root, workspace, codexHome);
    const requests = [];
    let responseNumber = 0;

    const server = http.createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        if (request.method === "GET" && request.url.endsWith("/models")) {
          response.writeHead(404, { "content-type": "application/json" });
          response.end("{}");
          return;
        }
        let body = {};
        try {
          body = JSON.parse(decodeBody(request, chunks).toString("utf8"));
        } catch (error) {
          body = { decode_error: error.message };
        }
        requests.push({ method: request.method, url: request.url, body });
        if (request.method !== "POST" || !request.url.endsWith("/responses")) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end("{}");
          return;
        }
        responseNumber += 1;
        let events;
        if (responseNumber === 1) {
          const callItem = spec.custom
            ? customToolCall("call-1", spec.toolName, spec.input)
            : functionCall("call-1", spec.toolName, spec.args);
          events = [created("resp-1"), callItem, completed("resp-1")];
        } else {
          events = [
            created(`resp-${responseNumber}`),
            assistantMessage(`msg-${responseNumber}`, "done"),
            completed(`resp-${responseNumber}`),
          ];
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(sse(events));
      });
    });

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const catalogPath = path.join(root, "model_catalog.json");
    fs.writeFileSync(
      catalogPath,
      JSON.stringify({
        models: [
          {
            slug: "gpt-5.4",
            display_name: "GPT-5.4",
            description: "Test fixture model",
            default_reasoning_level: "low",
            supported_reasoning_levels: [{ effort: "low", description: "low" }],
            shell_type: "shell_command",
            visibility: "list",
            supported_in_api: true,
            priority: 1,
            base_instructions: "Test",
            supports_reasoning_summaries: false,
            support_verbosity: false,
            truncation_policy: { mode: "tokens", limit: 10000 },
            apply_patch_tool_type: "freeform",
            experimental_supported_tools: [],
            prefer_websockets: false,
          },
        ],
      }),
      "utf8",
    );
    const cliArgs = [
      "exec",
      "--ignore-user-config",
      "--skip-git-repo-check",
      "--ephemeral",
      "--json",
      "-C", workspace,
      "-m", "gpt-5.4",
      "-c", `model_catalog_json=${JSON.stringify(catalogPath)}`,
      "-c", "model_provider=\"mock\"",
      "-c", `model_providers.mock={name="Mock",base_url="${baseUrl}",env_key="MOCK_API_KEY",wire_api="responses"}`,
      "-c", "features.enable_request_compression=false",
      "-c", "include_apply_patch_tool=true",
    ];
    if (spec.custom) {
      cliArgs.push("--enable", "apply_patch_freeform");
    }
    if (approval === "bypass") {
      cliArgs.push("--dangerously-bypass-approvals-and-sandbox");
    } else if (approval === "auto-review") {
      cliArgs.push("--approve-for-me");
      if (sandboxIndex >= 0) {
        cliArgs.push("-c", `sandbox_mode="${sandbox}"`);
      }
    } else if (approval === "granular") {
      cliArgs.push("-c", `sandbox_mode="${sandbox}"`);
      cliArgs.push(
        "-c",
        "approval_policy={granular={rules=false,sandbox_approval=false,mcp_elicitations=false}}",
      );
    } else {
      cliArgs.push("-c", `sandbox_mode="${sandbox}"`);
      cliArgs.push("-c", `approval_policy="${approval}"`);
    }
    cliArgs.push(`Run the ${scenario} fixture exactly once.`);

    const child = spawn(executable, cliArgs, {
      cwd: workspace,
      env: { ...process.env, CODEX_HOME: codexHome, MOCK_API_KEY: "fixture-key" },
      windowsHide: true,
    });
    child.stdin.end();
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        resolve("timeout");
      }, 30000);
      child.once("error", reject);
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    await new Promise((resolve) => server.close(resolve));

    const callOutput = requests
      .flatMap((entry) => (Array.isArray(entry.body?.input) ? entry.body.input : []))
      .find(
        (item) =>
          (item.type === "function_call_output" || item.type === "custom_tool_call_output") &&
          item.call_id === "call-1",
      );
    const outsideExists = spec.expectedFile ? fs.existsSync(spec.expectedFile) : null;
    const result = {
      executable,
      scenario,
      approval,
      sandbox,
      exitCode,
      requestCount: requests.length,
      toolOutput: callOutput?.output ?? null,
      outsideExists,
      stderr: exitCode === 0 ? "" : stderr.slice(0, 800),
    };
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = exitCode === 0 ? 0 : 1;
  } finally {
    if (!keepTemp) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
