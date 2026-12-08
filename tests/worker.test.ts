import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assert, mockHost, mountWorker, test } from "orca/testing";
import * as workerMod from "../dist/worker.mjs";

// Minimal 1x1 PNG bytes for upload + chunked asset read test
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

test("worker activates, serves RPCs, handles workspace events & hooks, and cleans up cleanly", async () => {
  const prevDataDir = process.env.CANVAS_DATA_DIR;
  const prevSkipProbe = process.env.ORCA_PLUGIN_SKIP_CLI_PROBE;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dc-plugin-worker-test-"));
  process.env.CANVAS_DATA_DIR = tempRoot;
  process.env.ORCA_PLUGIN_SKIP_CLI_PROBE = "1";

  const host = mockHost({
    settings: { port: 4480, defaultAgent: "claude", injectAgentEnv: true },
    results: {
      "workspace.readContext": {
        workspaceId: "ws-1",
        branch: "feat/canvas",
        displayName: "pickerel",
        terminals: [{ id: "term-1", title: "Claude" }],
      },
      "workspace.list": {
        workspaces: [
          {
            id: "ws-1",
            kind: "worktree",
            name: "pickerel",
            path: tempRoot,
            branch: "feat/canvas",
            hostId: "local",
          },
        ],
        truncated: false,
      },
      "agents.list": {
        agents: [
          {
            terminalId: "term-1",
            title: "Claude",
            agent: "claude",
            state: "working",
            stateStartedAt: Date.now() - 1000,
          },
        ],
      },
      "agent.launch": { terminalId: "term-launched" },
      "terminal.sendText": { accepted: true },
      "statusBar.update": { ok: true },
      "notifications.show": { delivered: true },
    },
  });

  const worker = await mountWorker(workerMod, { host });
  try {
    // Status bar updated on startup with zero host refusals
    assert.ok(host.callsOf("statusBar.update").length >= 1);
    assert.deepEqual(worker.refusals, []);

    // Summary RPC reflects active workspace, boards, and agents
    const summary = (await worker.request("orca.getSummary")) as {
      activeBoardId: string;
      agents: Array<{ terminalId: string }>;
      serverPort: number;
    };
    assert.ok(summary.activeBoardId);
    assert.equal(summary.agents.length, 1);
    assert.ok(summary.serverPort >= 4480);

    // Canvas RPC creates a note & broadcasts canvas:sync post
    const note = (await worker.request("canvas.rpc", {
      boardId: summary.activeBoardId,
      action: "createNote",
      payload: { title: "Orca Note", content: "Integrated!", x: 100, y: 120 },
    })) as { id: string; title: string };
    assert.equal(note.title, "Orca Note");
    assert.ok(worker.posts.some((p) => p.event === "canvas:sync"));

    // Chunked media upload + chunked asset read (zero-network Custom Editor flow)
    const start = (await worker.request("canvas.upload.start", {
      boardId: summary.activeBoardId,
      filename: "pixel.png",
      mimeType: "image/png",
      totalBytes: Buffer.from(TINY_PNG_BASE64, "base64").length,
      totalChunks: 1,
      x: 50,
      y: 60,
    })) as { uploadId: string };
    await worker.request("canvas.upload.chunk", {
      uploadId: start.uploadId,
      index: 0,
      base64: TINY_PNG_BASE64,
    });
    const uploaded = (await worker.request("canvas.upload.finish", {
      uploadId: start.uploadId,
    })) as { id: string; assetUrl: string; naturalWidth: number; naturalHeight: number };
    assert.equal(uploaded.naturalWidth, 1);
    assert.equal(uploaded.naturalHeight, 1);

    const chunk = (await worker.request("canvas.asset.read", {
      boardId: summary.activeBoardId,
      kind: "asset",
      ref: uploaded.assetUrl,
      chunkIndex: 0,
    })) as { mimeType: string; totalChunks: number; base64: string };
    assert.equal(chunk.mimeType, "image/png");
    assert.equal(chunk.totalChunks, 1);
    assert.equal(chunk.base64, TINY_PNG_BASE64);

    // Hook injects DESIGN_CANVAS_BOARD env var on agent launch
    const decision = await worker.hooks.fire("agent.launch.before", {
      agent: "claude",
      workspaceId: "ws-1",
      workspaceKind: "worktree",
      command: "claude",
      env: {},
    });
    assert.equal(decision.kind, "continue");
    if (decision.kind === "continue") {
      assert.equal(decision.event.env.DESIGN_CANVAS_BOARD, summary.activeBoardId);
      assert.match(decision.event.env.DESIGN_CANVAS_URL, /\/mcp\?board=/);
    }

    // Selection & UI-action bidirectional sync between Canvas and Native Sidebar
    const setSel = (await worker.request("canvas.selection.set", {
      boardId: summary.activeBoardId,
      selectedNodeIds: [note.id],
      selectedGroupId: null,
      activeThreadId: null,
      croppingNodeId: null,
      focusSpotlightDim: true,
      focusDimMode: "active-session",
      autoFollowFocus: false,
      source: "editor-tab-1",
    })) as { ok: boolean };
    assert.equal(setSel.ok, true);
    assert.ok(worker.posts.some((p) => p.event === "canvas:selection"));

    const fetchedSel = (await worker.request("canvas.selection.get", {
      boardId: summary.activeBoardId,
    })) as { selectedNodeIds: string[]; focusSpotlightDim?: boolean };
    assert.deepEqual(fetchedSel.selectedNodeIds, [note.id]);
    assert.equal(fetchedSel.focusSpotlightDim, true);

    const uiActionRes = (await worker.request("canvas.uiAction", {
      boardId: summary.activeBoardId,
      action: { kind: "openPanelTab", tab: "history", entityFilterId: note.id },
    })) as { ok: boolean };
    assert.equal(uiActionRes.ok, true);
    assert.ok(worker.posts.some((p) => p.event === "canvas:ui-action"));

    // Launch agent & send to agent terminal RPCs call Orca host cleanly
    const launched = (await worker.request("orca.launchAgent", {
      agent: "claude",
      prompt: "Implement hero card",
    })) as { terminalId: string };
    assert.equal(launched.terminalId, "term-launched");

    const sent = (await worker.request("orca.sendToAgent", {
      terminalId: "term-1",
    })) as { accepted: boolean };
    assert.equal(sent.accepted, true);
    assert.deepEqual(worker.refusals, []);
  } finally {
    await worker.deactivate();
    fs.rmSync(tempRoot, { recursive: true, force: true });
    if (prevDataDir === undefined) delete process.env.CANVAS_DATA_DIR;
    else process.env.CANVAS_DATA_DIR = prevDataDir;
    if (prevSkipProbe === undefined) delete process.env.ORCA_PLUGIN_SKIP_CLI_PROBE;
    else process.env.ORCA_PLUGIN_SKIP_CLI_PROBE = prevSkipProbe;
  }
});
