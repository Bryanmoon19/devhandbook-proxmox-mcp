#!/usr/bin/env node
/**
 * devhandbook-proxmox-mcp — a read-only Proxmox VE MCP server for local LLMs.
 *
 * Exposes your Proxmox cluster (nodes, LXC containers, QEMU VMs, cluster
 * resources, node status, per-container config) to any MCP client (Claude
 * Desktop, Cursor, Ollama-backed agents, OpenClaw, etc.). Every tool is
 * read-only by construction: it only issues GET requests against the Proxmox
 * HTTP API. There is no create/delete/start/stop/reboot surface, so the worst
 * an agent can do is *look* at your cluster.
 *
 * Auth is via a Proxmox API token with `privsep=0` and no permissions beyond
 * `Sys.Audit` + `VM.Audit` (see README). Configure via environment variables:
 *
 *   PROXMOX_HOST        https://192.168.7.134:8006   (default)
 *   PROXMOX_TOKEN_ID    root@pam!some-token
 *   PROXMOX_TOKEN_SECRET 1a2b3c4d-...
 *   PROXMOX_VERIFY_TLS  true|false                   (default true; false for self-signed)
 *
 * Runs over stdio (default MCP transport). No secrets are embedded — the token
 * is read from the environment at startup.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const HOST = (process.env.PROXMOX_HOST || "https://192.168.7.134:8006").replace(/\/+$/, "");
const TOKEN_ID = process.env.PROXMOX_TOKEN_ID || "";
const TOKEN_SECRET = process.env.PROXMOX_TOKEN_SECRET || "";
const VERIFY_TLS = (process.env.PROXMOX_VERIFY_TLS || "true") !== "false";

const server = new McpServer({
  name: "devhandbook-proxmox-mcp",
  version: "1.0.0",
});

// ---------- API helpers ----------

function authHeader() {
  if (!TOKEN_ID || !TOKEN_SECRET) {
    throw new Error(
      "Missing PROXMOX_TOKEN_ID / PROXMOX_TOKEN_SECRET env vars. " +
      "Set them before starting the server (see README)."
    );
  }
  return { Authorization: `PVEAPIToken=${TOKEN_ID}=${TOKEN_SECRET}` };
}

// The Proxmox API uses self-signed certs by default. Node's built-in fetch
// (undici) does NOT accept a Node https.Agent, so when VERIFY_TLS is false we
// set NODE_TLS_REJECT_UNAUTHORIZED=0 once before any request. This is scoped
// to this process and only happens when the user explicitly opts out of TLS
// verification (their own homelab, self-signed cert).
if (!VERIFY_TLS) {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
}

async function pveGet(path) {
  const res = await fetch(`${HOST}${path}`, {
    headers: { ...authHeader(), Accept: "application/json" },
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Proxmox API returned non-JSON (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    const msg = data?.errors
      ? Object.entries(data.errors).map(([k, v]) => `${k}: ${v}`).join("; ")
      : data?.message || `HTTP ${res.status}`;
    throw new Error(`Proxmox API error (${path}): ${msg}`);
  }
  return data.data ?? data;
}

// ---------- Tool: list_nodes ----------

server.registerTool(
  "list_nodes",
  {
    title: "List Proxmox Nodes",
    description:
      "List every node in the Proxmox cluster with online status, CPU count, memory, and whether it's the local node. Example: list_nodes().",
    inputSchema: {},
  },
  async () => {
    const nodes = await pveGet("/api2/json/nodes");
    return {
      content: [{ type: "text", text: JSON.stringify({ nodes }, null, 2) }],
    };
  }
);

// ---------- Tool: cluster_resources ----------

server.registerTool(
  "cluster_resources",
  {
    title: "Cluster Resources",
    description:
      "One-shot snapshot of every VM and container in the cluster: type (lxc/qemu), vmid, name, node, status (running/stopped), CPU, memory, disk, uptime, and tags. Example: cluster_resources().",
    inputSchema: {},
  },
  async () => {
    const all = await pveGet("/api2/json/cluster/resources?type=vm");
    const rows = (all || [])
      .filter((r) => r.type === "lxc" || r.type === "qemu")
      .map((r) => ({
        id: `${r.type}/${r.vmid}`,
        type: r.type,
        vmid: r.vmid,
        name: r.name,
        node: r.node,
        status: r.status,
        cpu: r.cpu ?? null,
        maxcpu: r.maxcpu ?? null,
        memBytes: r.mem ?? null,
        maxmemBytes: r.maxmem ?? null,
        diskBytes: r.disk ?? null,
        maxdiskBytes: r.maxdisk ?? null,
        uptimeSeconds: r.uptime ?? null,
        tags: r.tags ?? null,
      }));
    return {
      content: [{ type: "text", text: JSON.stringify({ count: rows.length, resources: rows }, null, 2) }],
    };
  }
);

// ---------- Tool: list_containers ----------

server.registerTool(
  "list_containers",
  {
    title: "List LXC Containers",
    description:
      "List all LXC containers on a node with vmid, name, status, memory, and swap usage. Example: list_containers(node='venus').",
    inputSchema: {
      node: z.string().default("venus").describe("Proxmox node name."),
    },
  },
  async ({ node }) => {
    const cts = await pveGet(`/api2/json/nodes/${encodeURIComponent(node)}/lxc`);
    const rows = (cts || []).map((c) => ({
      vmid: c.vmid,
      name: c.name,
      status: c.status,
      cpu: c.cpu ?? null,
      memBytes: c.mem ?? null,
      maxmemBytes: c.maxmem ?? null,
      swapBytes: c.swap ?? null,
      uptimeSeconds: c.uptime ?? null,
      tags: c.tags ?? null,
    }));
    return {
      content: [{ type: "text", text: JSON.stringify({ node, count: rows.length, containers: rows }, null, 2) }],
    };
  }
);

// ---------- Tool: list_vms ----------

server.registerTool(
  "list_vms",
  {
    title: "List QEMU VMs",
    description:
      "List all QEMU/KVM virtual machines on a node with vmid, name, status, CPU, memory, and uptime. Example: list_vms(node='venus').",
    inputSchema: {
      node: z.string().default("venus").describe("Proxmox node name."),
    },
  },
  async ({ node }) => {
    const vms = await pveGet(`/api2/json/nodes/${encodeURIComponent(node)}/qemu`);
    const rows = (vms || []).map((v) => ({
      vmid: v.vmid,
      name: v.name,
      status: v.status,
      cpu: v.cpu ?? null,
      memBytes: v.mem ?? null,
      maxmemBytes: v.maxmem ?? null,
      uptimeSeconds: v.uptime ?? null,
      tags: v.tags ?? null,
    }));
    return {
      content: [{ type: "text", text: JSON.stringify({ node, count: rows.length, vms: rows }, null, 2) }],
    };
  }
);

// ---------- Tool: node_status ----------

server.registerTool(
  "node_status",
  {
    title: "Node Status",
    description:
      "Read-only status for a single node: CPU usage, memory total/used, swap, uptime, load averages, and the host's Proxmox version. Example: node_status(node='venus').",
    inputSchema: {
      node: z.string().default("venus").describe("Proxmox node name."),
    },
  },
  async ({ node }) => {
    const [status, version] = await Promise.all([
      pveGet(`/api2/json/nodes/${encodeURIComponent(node)}/status`),
      pveGet(`/api2/json/nodes/${encodeURIComponent(node)}/version`).catch(() => null),
    ]);
    const out = {
      node,
      status: status.status ?? null,
      uptimeSeconds: status.uptime ?? null,
      cpu: status.cpu ?? null,
      loadavg: status.loadavg ?? null,
      memory: {
        totalBytes: status.memory?.total ?? null,
        usedBytes: status.memory?.used ?? null,
        freeBytes: status.memory?.free ?? null,
      },
      swap: {
        totalBytes: status.swap?.total ?? null,
        usedBytes: status.swap?.used ?? null,
      },
      rootfs: {
        totalBytes: status.rootfs?.total ?? null,
        usedBytes: status.rootfs?.used ?? null,
        availBytes: status.rootfs?.avail ?? null,
      },
      version: version?.version ?? null,
    };
    return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
  }
);

// ---------- Tool: container_status ----------

server.registerTool(
  "container_status",
  {
    title: "Container Status",
    description:
      "Detailed status for a single LXC container: running state, CPU, memory, swap, disk usage, uptime, and network interfaces. Example: container_status(node='venus', vmid=1003).",
    inputSchema: {
      node: z.string().default("venus").describe("Proxmox node name."),
      vmid: z.number().int().positive().describe("Container VMID."),
    },
  },
  async ({ node, vmid }) => {
    const status = await pveGet(`/api2/json/nodes/${encodeURIComponent(node)}/lxc/${vmid}/status/current`);
    const out = {
      node,
      vmid,
      name: status.name ?? null,
      status: status.status ?? null,
      cpu: status.cpu ?? null,
      memBytes: status.mem ?? null,
      maxmemBytes: status.maxmem ?? null,
      swapBytes: status.swap ?? null,
      diskBytes: status.disk ?? null,
      maxdiskBytes: status.maxdisk ?? null,
      uptimeSeconds: status.uptime ?? null,
      netInBytes: status.netin ?? null,
      netOutBytes: status.netout ?? null,
    };
    return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
  }
);

// ---------- Tool: container_config ----------

server.registerTool(
  "container_config",
  {
    title: "Container Config",
    description:
      "Read a single LXC container's configuration: hostname, OS template, memory, cores, disk mounts, network, and any bind-mounts (mp0/mp1). Useful for auditing what a container is actually wired to. Example: container_config(node='venus', vmid=1003).",
    inputSchema: {
      node: z.string().default("venus").describe("Proxmox node name."),
      vmid: z.number().int().positive().describe("Container VMID."),
    },
  },
  async ({ node, vmid }) => {
    const config = await pveGet(`/api2/json/nodes/${encodeURIComponent(node)}/lxc/${vmid}/config`);
    return {
      content: [{ type: "text", text: JSON.stringify({ node, vmid, config }, null, 2) }],
    };
  }
);

// ---------- Boot ----------

const transport = new StdioServerTransport();
await server.connect(transport);
