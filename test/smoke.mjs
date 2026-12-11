#!/usr/bin/env node
// Smoke test: drive the MCP server over stdio and call cluster_resources.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

const TOKEN_SECRET = process.env.PROXMOX_TOKEN_SECRET || "";
const TOKEN_ID = "root@pam!devhandbook-mcp";
const HOST = process.env.PROXMOX_HOST || "https://192.168.7.134:8006";

const child = spawn("node", ["index.js"], {
  env: {
    ...process.env,
    PROXMOX_HOST: HOST,
    PROXMOX_TOKEN_ID: TOKEN_ID,
    PROXMOX_TOKEN_SECRET: TOKEN_SECRET,
    PROXMOX_VERIFY_TLS: "false",
  },
  stdio: ["pipe", "pipe", "pipe"],
});

let buf = "";
let nextId = 1;
const pending = new Map();

child.stdout.on("data", (d) => {
  buf += d.toString();
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id != null && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});

child.stderr.on("data", (d) => process.stderr.write("[stderr] " + d));

function send(method, params) {
  const id = nextId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

async function main() {
  const init = await send("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "smoke-test", version: "1.0.0" },
  });
  console.log("INIT OK:", JSON.stringify(init.result?.serverInfo));

  await send("notifications/initialized", {});

  const tools = await send("tools/list", {});
  console.log("TOOLS:", tools.result?.tools?.map((t) => t.name).join(", "));

  const call = await send("tools/call", {
    name: "cluster_resources",
    arguments: {},
  });
  if (call.error) {
    console.error("CALL ERROR:", JSON.stringify(call.error));
    process.exit(1);
  }
  const text = call.result.content.find((c) => c.type === "text")?.text;
  const parsed = JSON.parse(text);
  console.log("RESOURCE COUNT:", parsed.count);
  console.log("SAMPLE:", JSON.stringify(parsed.resources[0], null, 2));
  process.exit(0);
}

main().catch((e) => { console.error("FAIL:", e); process.exit(1); });
