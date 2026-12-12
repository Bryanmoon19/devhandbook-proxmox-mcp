# devhandbook-proxmox-mcp

A **read-only Proxmox VE MCP server** for local LLMs. Lets any MCP client
(Claude Desktop, Cursor, Ollama-backed agents, OpenClaw, etc.) *inspect* your
Proxmox cluster — list nodes, containers, VMs, cluster resources, node status,
per-container config — over the Proxmox HTTP API.

**No write surface.** Every tool issues only `GET` requests. There is no
create / delete / start / stop / reboot, so the worst an agent can do is look
at your cluster. This is the "read-only by construction" pattern applied to
Proxmox (see the devhandbook post *The Read-Only MCP Pattern*).

## Why this exists

devhandbook.io's existing `mcp-server` packages free *developer* micro-tools,
and `finance-mcp` puts market data in-context. This is the **homelab**
sibling — the thing the R&D panel keeps flagging as Bryan's real defensible
niche: package what he actually runs (a 16-container Proxmox homelab) into a
first-hand, zero-ambition-slip artifact.

## Tools

| Tool                | What it does                                                            |
| ------------------- | ----------------------------------------------------------------------- |
| `list_nodes`        | Every node in the cluster: online status, CPU, memory, local flag.       |
| `cluster_resources` | All VMs + containers: type, vmid, name, node, status, cpu/mem/disk/uptime/tags. |
| `list_containers`   | All LXC containers on a node.                                           |
| `list_vms`          | All QEMU/KVM VMs on a node.                                             |
| `node_status`       | One node's CPU, memory, swap, loadavg, rootfs, Proxmox version.          |
| `container_status`  | One container's live status + net I/O.                                  |
| `container_config`  | One container's config (hostname, cores, memory, disks, bind-mounts).    |

## Setup

### 1. Create a read-only API token (on the Proxmox host)

`privsep=0` means the token's permissions are its own — it does **not** inherit
root's. Grant only audit rights so the token can read but never change:

```bash
# Create the token (run on the PVE host as root):
pveum user token add root@pam devhandbook-mcp --privsep 0 --comment "Read-only MCP server"
# Grant read-only audit on the whole path:
pveum acl modify / --roles PVEAuditor --users root@pam!devhandbook-mcp
```

`PVEAuditor` is Proxmox's built-in read-only role (everything in `/` — nodes,
storage, VMs — but no writes, no `Sys.Modify`, no `VM.PowerMgmt`).

> If you want to be even stricter than the stock `PVEAuditor` role, create a
> custom role with only `Sys.Audit` + `VM.Audit` and apply it instead. The
> server never needs more than that.

### 2. Point the server at it

```bash
export PROXMOX_HOST="https://192.168.7.134:8006"
export PROXMOX_TOKEN_ID="root@pam!devhandbook-mcp"
export PROXMOX_TOKEN_SECRET="1a2b3c4d-...."     # the token's value, not the password
export PROXMOX_VERIFY_TLS="false"                # self-signed certs (default) → false
```

### 3. Install & run

```bash
cd proxmox-mcp
npm install
node index.js        # starts the stdio MCP server
```

## Connect to Claude Desktop

```json
{
  "mcpServers": {
    "devhandbook-proxmox": {
      "command": "node",
      "args": ["/absolute/path/to/proxmox-mcp/index.js"],
      "env": {
        "PROXMOX_HOST": "https://192.168.7.134:8006",
        "PROXMOX_TOKEN_ID": "root@pam!devhandbook-mcp",
        "PROXMOX_TOKEN_SECRET": "your-token-secret",
        "PROXMOX_VERIFY_TLS": "false"
      }
    }
  }
}
```

## Example

```
cluster_resources()
list_containers(node='venus')
container_status(node='venus', vmid=1003)
node_status(node='venus')
container_config(node='venus', vmid=1003)
```

## Try it online

[![devhandbook-proxmox-mcp MCP server](https://glama.ai/mcp/servers/Bryanmoon19/devhandbook-proxmox-mcp/badges/score.svg)](https://glama.ai/mcp/servers/Bryanmoon19/devhandbook-proxmox-mcp)

Browse the server's tools and check its quality score on its
[Glama MCP server listing](https://glama.ai/mcp/servers/Bryanmoon19/devhandbook-proxmox-mcp),
or test it online using the [MCP Inspector](https://glama.ai/mcp/inspector).

## Security notes

- **Token, not password.** The server authenticates with a scoped API token,
  never root's password, and never the `root@pam!moonbot` automation token.
- **Read-only by construction.** No write/state-changing tools exist in the
  schema. A compromised or hallucinating agent cannot start/stop/delete.
- **No secrets embedded.** Token id + secret come from the environment at
  startup; nothing is hardcoded in `index.js`.
- **Least privilege.** `privsep=0` + `PVEAuditor` means the token can *read*
  cluster state but not modify it. Rotate it any time with
  `pveum user token remove root@pam devhandbook-mcp && pveum user token add ...`.

## License

MIT.
