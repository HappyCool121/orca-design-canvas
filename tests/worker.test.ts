import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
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
  const prevBoard = process.env.DESIGN_CANVAS_BOARD;
  const prevUrl = process.env.DESIGN_CANVAS_URL;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dc-plugin-worker-test-"));
  process.env.CANVAS_DATA_DIR = tempRoot;
  process.env.ORCA_PLUGIN_SKIP_CLI_PROBE = "1";
  delete process.env.DESIGN_CANVAS_BOARD;
  delete process.env.DESIGN_CANVAS_URL;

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

    // Summary RPC reflects active workspace, boards, manifestMcpPort, and agents
    const summary = (await worker.request("orca.getSummary")) as {
      activeBoardId: string;
      agents: Array<{ terminalId: string }>;
      serverPort: number;
      manifestMcpPort?: number;
    };
    assert.ok(summary.activeBoardId);
    assert.equal(summary.agents.length, 1);
    assert.ok(summary.serverPort >= 4480);
    assert.equal(summary.manifestMcpPort, 4310);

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
      text: "Make the CTA contrast sharper",
    })) as { accepted: boolean };
    assert.equal(sent.accepted, true);

    // Verify custom instruction appends to full board/MCP context instead of dropping it
    const sendCalls = host.callsOf("terminal.sendText");
    const lastSendInput = sendCalls[sendCalls.length - 1] as { text?: string } | undefined;
    assert.ok(lastSendInput?.text?.includes(`boardId: "${summary.activeBoardId}"`));
    assert.ok(lastSendInput?.text?.includes("Make the CTA contrast sharper"));

    // Verify board creation + deletion via canvas.rpc (and refusal to delete last board)
    const createdBoard = (await worker.request("canvas.rpc", {
      boardId: summary.activeBoardId,
      action: "createBoard",
      payload: { name: "Temp Sprint Board" },
    })) as { id: string };
    assert.ok(createdBoard.id);

    const deletedBoard = (await worker.request("canvas.rpc", {
      boardId: createdBoard.id,
      action: "deleteBoard",
      payload: { boardId: createdBoard.id },
    })) as { deleted: boolean; activeBoardId: string };
    assert.equal(deletedBoard.deleted, true);
    assert.equal(deletedBoard.activeBoardId, summary.activeBoardId);

    // Verify read-only activity does NOT trigger OS notifications
    const notifCountBefore = host.callsOf("notifications.show").length;
    await fetch(`http://127.0.0.1:${summary.serverPort}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_canvas", arguments: { boardId: summary.activeBoardId } },
      }),
    });
    const notifCountAfter = host.callsOf("notifications.show").length;
    assert.equal(notifCountAfter, notifCountBefore);

    assert.deepEqual(worker.refusals, []);
  } finally {
    await worker.deactivate();
    fs.rmSync(tempRoot, { recursive: true, force: true });
    if (prevDataDir === undefined) delete process.env.CANVAS_DATA_DIR;
    else process.env.CANVAS_DATA_DIR = prevDataDir;
    if (prevSkipProbe === undefined) delete process.env.ORCA_PLUGIN_SKIP_CLI_PROBE;
    else process.env.ORCA_PLUGIN_SKIP_CLI_PROBE = prevSkipProbe;
    if (prevBoard === undefined) delete process.env.DESIGN_CANVAS_BOARD;
    else process.env.DESIGN_CANVAS_BOARD = prevBoard;
    if (prevUrl === undefined) delete process.env.DESIGN_CANVAS_URL;
    else process.env.DESIGN_CANVAS_URL = prevUrl;
  }
});

test("enforces read-only attach, exact editor materialization, scoped launch & batch pins, and bounded upload limits/cancel", async () => {
  const prevDataDir = process.env.CANVAS_DATA_DIR;
  const prevSkipProbe = process.env.ORCA_PLUGIN_SKIP_CLI_PROBE;
  const prevBoard = process.env.DESIGN_CANVAS_BOARD;
  const prevUrl = process.env.DESIGN_CANVAS_URL;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dc-plugin-worker-audit-"));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-plugin-ws-audit-"));
  process.env.CANVAS_DATA_DIR = tempRoot;
  process.env.ORCA_PLUGIN_SKIP_CLI_PROBE = "1";
  delete process.env.DESIGN_CANVAS_BOARD;
  delete process.env.DESIGN_CANVAS_URL;

  const host = mockHost({
    settings: { port: 4490, defaultAgent: "claude", injectAgentEnv: true, defaultOpenMode: "custom-editor" },
    results: {
      "workspace.readContext": {
        workspaceId: "ws-audit",
        branch: "feat/audit",
        displayName: "audit-repo",
        terminals: [{ id: "term-1", title: "Claude" }],
      },
      "workspace.list": {
        workspaces: [
          {
            id: "ws-audit",
            kind: "worktree",
            name: "audit-repo",
            path: wsDir,
            branch: "feat/audit",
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
      "editor.open": { opened: true },
      "agent.launch": { terminalId: "term-focus-1" },
      "terminal.sendText": { accepted: true },
      "statusBar.update": { ok: true },
      "notifications.show": { delivered: true },
    },
  });

  const worker = await mountWorker(workerMod, { host });
  try {
    const summary = (await worker.request("orca.getSummary")) as {
      activeBoardId: string;
      manifestMcpPort?: number;
      serverPort: number;
    };
    assert.equal(summary.manifestMcpPort, 4310);

    // P1-06: Read-only canvas.attach rejects mutating canvas.rpc actions
    const attachedRO = (await worker.request("canvas.attach", {
      boardId: "ro_board_1",
      document: { id: "ro_board_1", name: "Read Only Spec", nodes: [], groups: [], threads: [] },
      readOnly: true,
    })) as { boardId: string; readOnly?: boolean; fileWriteError?: string | null };
    assert.equal(attachedRO.readOnly, true);
    assert.equal(attachedRO.fileWriteError, null);

    let roError: string | null = null;
    try {
      await worker.request("canvas.rpc", {
        boardId: "ro_board_1",
        action: "createNote",
        payload: { title: "Should Fail", content: "No writes", x: 0, y: 0 },
      });
    } catch (err) {
      roError = err instanceof Error ? err.message : String(err);
    }
    assert.ok(roError && /read-only/i.test(roError), `Expected read-only error, got: ${roError}`);

    // Re-attaching writable restores mutation capability
    await worker.request("canvas.attach", {
      boardId: "ro_board_1",
      document: { id: "ro_board_1", name: "Read Only Spec", nodes: [], groups: [], threads: [] },
      readOnly: false,
    });
    const noteWritable = (await worker.request("canvas.rpc", {
      boardId: "ro_board_1",
      action: "createNote",
      payload: { title: "Now Writable", content: "Allowed", x: 0, y: 0 },
    })) as { id: string; title: string };
    assert.equal(noteWritable.title, "Now Writable");

    // P2-02: Opening a storage-only board in custom-editor mode materializes THAT EXACT board
    const createdStorage = (await worker.request("canvas.rpc", {
      boardId: summary.activeBoardId,
      action: "createBoard",
      payload: { name: "Exact Spec Board", setActive: false },
    })) as { id: string };
    await worker.request("canvas.rpc", {
      boardId: createdStorage.id,
      action: "createNote",
      payload: { title: "Unique Materialized Note", content: "Preserve me", x: 10, y: 20 },
    });
    const openedEd = (await worker.request("orca.openBoard", {
      boardId: createdStorage.id,
      mode: "custom-editor",
    })) as { ok: boolean; filePath?: string | null; boardId: string; reason?: string | null };
    assert.equal(openedEd.ok, true, `openBoard failed: ${openedEd.reason}`);
    assert.equal(openedEd.boardId, createdStorage.id);
    assert.ok(openedEd.filePath && openedEd.filePath.includes("exact-spec-board.canvas.json"));
    const materializedJson = JSON.parse(
      fs.readFileSync(path.join(wsDir, openedEd.filePath!), "utf-8"),
    ) as { nodes: Array<{ title: string }> };
    assert.deepEqual(
      materializedJson.nodes.map((n) => n.title),
      ["Unique Materialized Note"],
    );

    // P2-07: Scoped allOpenPins with 0 matching pins MUST NOT leak another session's pins
    const nodeSessionA = (await worker.request("canvas.rpc", {
      boardId: createdStorage.id,
      action: "createNote",
      payload: { title: "Session A Card", content: "A", x: 100, y: 100 },
    })) as { id: string };
    const nodeSessionB = (await worker.request("canvas.rpc", {
      boardId: createdStorage.id,
      action: "createNote",
      payload: { title: "Session B Card", content: "B", x: 300, y: 100 },
    })) as { id: string };
    await worker.request("canvas.rpc", {
      boardId: createdStorage.id,
      action: "createFocusSession",
      payload: { name: "Alpha", nodeIds: [nodeSessionA.id] },
    });
    const betaSession = (await worker.request("canvas.rpc", {
      boardId: createdStorage.id,
      action: "createFocusSession",
      payload: { name: "Beta", nodeIds: [nodeSessionB.id] },
    })) as { id: string; name: string };
    // Drop an open pin ONLY on Session A's node
    const alphaPin = (await worker.request("canvas.rpc", {
      boardId: createdStorage.id,
      action: "createThread",
      payload: {
        anchor: { kind: "node-point", nodeId: nodeSessionA.id, nx: 0.5, ny: 0.5 },
        body: "Secret Alpha Feedback",
      },
    })) as { id: string };

    const sendCallsBefore = host.callsOf("terminal.sendText").length;
    // Targeting Beta (0 open pins) must return accepted: false and send NOTHING
    const emptyScopedSend = (await worker.request("orca.sendToAgent", {
      terminalId: "term-1",
      boardId: createdStorage.id,
      focusSessionRef: "Beta",
      allOpenPins: true,
    })) as { accepted: boolean };
    assert.equal(emptyScopedSend.accepted, false);
    assert.equal(host.callsOf("terminal.sendText").length, sendCallsBefore);

    // Targeting a nonexistent focus session must also return accepted: false
    const missingSessionSend = (await worker.request("orca.sendToAgent", {
      terminalId: "term-1",
      boardId: createdStorage.id,
      focusSessionRef: "DoesNotExist",
      text: "Hello",
    })) as { accepted: boolean };
    assert.equal(missingSessionSend.accepted, false);
    assert.equal(host.callsOf("terminal.sendText").length, sendCallsBefore);

    // M6: Single-pin sendToAgent with mismatched focusSessionRef MUST be rejected
    const mismatchedPinSend = (await worker.request("orca.sendToAgent", {
      terminalId: "term-1",
      boardId: createdStorage.id,
      threadId: alphaPin.id,
      focusSessionRef: "Beta",
    })) as { accepted: boolean };
    assert.equal(mismatchedPinSend.accepted, false);
    assert.equal(host.callsOf("terminal.sendText").length, sendCallsBefore);

    // Targeting Alpha (1 matching pin) succeeds and includes Alpha's pin
    const alphaSend = (await worker.request("orca.sendToAgent", {
      terminalId: "term-1",
      boardId: createdStorage.id,
      focusSessionRef: "Alpha",
      allOpenPins: true,
    })) as { accepted: boolean };
    assert.equal(alphaSend.accepted, true);
    assert.equal(host.callsOf("terminal.sendText").length, sendCallsBefore + 1);

    // P2-07 & M6: launchOrcaAgent queues exact boardId & stable focusSessionId for agent.launch.before
    await worker.request("orca.activateBoard", { boardId: summary.activeBoardId });
    const launchRes = (await worker.request("orca.launchAgent", {
      agent: "claude",
      boardId: createdStorage.id,
      focusSessionRef: "Beta",
    })) as { terminalId: string };
    assert.equal(launchRes.terminalId, "term-focus-1");

    const launchDecision = await worker.hooks.fire("agent.launch.before", {
      agent: "claude",
      workspaceId: "ws-audit",
      workspaceKind: "worktree",
      command: "claude",
      env: {},
    });
    assert.equal(launchDecision.kind, "continue");
    if (launchDecision.kind === "continue") {
      assert.equal(launchDecision.event.env.DESIGN_CANVAS_BOARD, createdStorage.id);
      assert.ok(launchDecision.event.env.DESIGN_CANVAS_URL.includes(`board=${encodeURIComponent(createdStorage.id)}`));
      assert.ok(launchDecision.event.env.DESIGN_CANVAS_URL.includes(`focus=${encodeURIComponent(betaSession.id)}`));
      assert.equal(launchDecision.event.env.CANVAS_FOCUS, betaSession.id);
      assert.ok(launchDecision.event.env.DESIGN_CANVAS_LAUNCH_NONCE);
    }

    // P2-09: Bounded upload limit rejection & canvas.upload.cancel
    let oversizedErr: string | null = null;
    try {
      await worker.request("canvas.upload.start", {
        boardId: summary.activeBoardId,
        filename: "huge.png",
        mimeType: "image/png",
        totalBytes: 60 * 1024 * 1024, // exceeds 50 MiB image cap
        totalChunks: 30,
      });
    } catch (err) {
      oversizedErr = err instanceof Error ? err.message : String(err);
    }
    assert.ok(oversizedErr && /limit/i.test(oversizedErr), `Expected upload size limit error, got: ${oversizedErr}`);

    const cancelStart = (await worker.request("canvas.upload.start", {
      boardId: summary.activeBoardId,
      filename: "to-cancel.png",
      mimeType: "image/png",
      totalBytes: Buffer.from(TINY_PNG_BASE64, "base64").length,
      totalChunks: 1,
    })) as { uploadId: string };
    await worker.request("canvas.upload.chunk", {
      uploadId: cancelStart.uploadId,
      index: 0,
      base64: TINY_PNG_BASE64,
    });
    const cancelRes = (await worker.request("canvas.upload.cancel", {
      uploadId: cancelStart.uploadId,
    })) as { ok: boolean };
    assert.equal(cancelRes.ok, true);

    let finishAfterCancelErr: string | null = null;
    try {
      await worker.request("canvas.upload.finish", { uploadId: cancelStart.uploadId });
    } catch (err) {
      finishAfterCancelErr = err instanceof Error ? err.message : String(err);
    }
    assert.ok(
      finishAfterCancelErr && /expired or not found/i.test(finishAfterCancelErr),
      `Expected expired/not-found after cancel, got: ${finishAfterCancelErr}`,
    );

    // P2-09: Chunk exceeding declared totalBytes is rejected
    const tinyLen = Buffer.from(TINY_PNG_BASE64, "base64").length;
    const boundedStart = (await worker.request("canvas.upload.start", {
      boardId: summary.activeBoardId,
      filename: "tiny.png",
      mimeType: "image/png",
      totalBytes: 4, // smaller than TINY_PNG_BASE64
      totalChunks: 1,
    })) as { uploadId: string };
    let overDeclaredErr: string | null = null;
    try {
      await worker.request("canvas.upload.chunk", {
        uploadId: boundedStart.uploadId,
        index: 0,
        base64: TINY_PNG_BASE64,
      });
    } catch (err) {
      overDeclaredErr = err instanceof Error ? err.message : String(err);
    }
    assert.ok(tinyLen > 4 && overDeclaredErr && /byte limit/i.test(overDeclaredErr));
    await worker.request("canvas.upload.cancel", { uploadId: boundedStart.uploadId });

    // H5: Per-client read-only attach does NOT block writable clientId on the same board and does NOT hydrate/mutate
    const liveBoard = (await worker.request("canvas.rpc", {
      boardId: summary.activeBoardId,
      action: "createBoard",
      payload: { name: "Multi-Tab Live Board", setActive: false },
    })) as { id: string };
    await worker.request("canvas.rpc", {
      boardId: liveBoard.id,
      action: "createNote",
      payload: { title: "Authoritative Live Note", content: "v2", x: 0, y: 0 },
    });
    const beforeAttachDoc = (await worker.request("canvas.rpc", {
      boardId: liveBoard.id,
      action: "getCanvas",
    })) as { currentVersion: number; name: string; nodes: Array<{ title: string }> };

    // Read-only attach with a stale/empty doc MUST NOT hydrate/mutate live store
    const roTabRes = (await worker.request("canvas.attach", {
      boardId: liveBoard.id,
      clientId: "ro-tab",
      readOnly: true,
      document: { id: liveBoard.id, name: "Stale RO Name", nodes: [], groups: [], threads: [] },
    })) as { readOnly?: boolean; document: { name: string; currentVersion: number; nodes: Array<{ title: string }> } };
    assert.equal(roTabRes.readOnly, true);
    assert.equal(roTabRes.document.name, beforeAttachDoc.name);
    assert.equal(roTabRes.document.currentVersion, beforeAttachDoc.currentVersion);
    assert.deepEqual(roTabRes.document.nodes.map((n) => n.title), ["Authoritative Live Note"]);

    // Writable attach for rw-tab MUST NOT clear ro-tab's read-only flag
    const rwTabRes = (await worker.request("canvas.attach", {
      boardId: liveBoard.id,
      clientId: "rw-tab",
      readOnly: false,
      document: beforeAttachDoc as unknown as Record<string, unknown>,
    })) as { readOnly?: boolean };
    assert.equal(rwTabRes.readOnly, false);

    // ro-tab is still blocked from mutating
    let roClientErr: string | null = null;
    try {
      await worker.request("canvas.rpc", {
        boardId: liveBoard.id,
        clientId: "ro-tab",
        action: "createNote",
        payload: { title: "Blocked RO Note", content: "", x: 0, y: 0 },
      });
    } catch (err) {
      roClientErr = err instanceof Error ? err.message : String(err);
    }
    assert.ok(roClientErr && /read-only/i.test(roClientErr), `Expected read-only error for ro-tab, got: ${roClientErr}`);

    // rw-tab CAN mutate on the exact same board!
    const rwNote = (await worker.request("canvas.rpc", {
      boardId: liveBoard.id,
      clientId: "rw-tab",
      action: "createNote",
      payload: { title: "Writable Tab Note", content: "Allowed", x: 50, y: 50 },
    })) as { id: string; title: string };
    assert.equal(rwNote.title, "Writable Tab Note");

    // H6: Stale v2 attach via worker RPC onto live v3 board returns v3 without overwriting
    const liveV3 = (await worker.request("canvas.rpc", {
      boardId: liveBoard.id,
      action: "getCanvas",
    })) as { currentVersion: number; nodes: Array<{ title: string }> };
    assert.ok(liveV3.currentVersion >= 3);
    const staleAttachRes = (await worker.request("canvas.attach", {
      boardId: liveBoard.id,
      clientId: "stale-tab",
      baseVersion: 2,
      document: { ...beforeAttachDoc, name: "Stale Overwrite Attempt" } as unknown as Record<string, unknown>,
    })) as { attachStatus?: string; document: { name: string; currentVersion: number } };
    assert.equal(staleAttachRes.attachStatus, "stale_rejected");
    assert.equal(staleAttachRes.document.currentVersion, liveV3.currentVersion);
    assert.equal(staleAttachRes.document.name, "Multi-Tab Live Board");

    // M7: Undersized totalBytes rejected on canvas.upload.finish
    const undersizedStart = (await worker.request("canvas.upload.start", {
      boardId: summary.activeBoardId,
      filename: "undersized.png",
      mimeType: "image/png",
      totalBytes: tinyLen + 100,
      totalChunks: 1,
    })) as { uploadId: string };
    await worker.request("canvas.upload.chunk", {
      uploadId: undersizedStart.uploadId,
      index: 0,
      base64: TINY_PNG_BASE64,
    });
    let undersizedFinishErr: string | null = null;
    try {
      await worker.request("canvas.upload.finish", { uploadId: undersizedStart.uploadId });
    } catch (err) {
      undersizedFinishErr = err instanceof Error ? err.message : String(err);
    }
    assert.ok(
      undersizedFinishErr && /byte count mismatch/i.test(undersizedFinishErr),
      `Expected byte count mismatch on undersized upload finish, got: ${undersizedFinishErr}`,
    );

    // M7 & H9: Exact upload succeeds, raw asset read returns stable fileKey, and expired transferId returns expired: true
    const okStart = (await worker.request("canvas.upload.start", {
      boardId: summary.activeBoardId,
      filename: "filekey.png",
      mimeType: "image/png",
      totalBytes: tinyLen,
      totalChunks: 1,
    })) as { uploadId: string };
    await worker.request("canvas.upload.chunk", {
      uploadId: okStart.uploadId,
      index: 0,
      base64: TINY_PNG_BASE64,
    });
    const okNode = (await worker.request("canvas.upload.finish", {
      uploadId: okStart.uploadId,
    })) as { assetUrl: string };
    const assetReadRes = (await worker.request("canvas.asset.read", {
      boardId: summary.activeBoardId,
      kind: "asset",
      ref: okNode.assetUrl,
      chunkIndex: 0,
    })) as { fileKey?: string; base64: string };
    assert.ok(assetReadRes.fileKey && assetReadRes.fileKey.split(":").length === 4);
    assert.equal(assetReadRes.base64, TINY_PNG_BASE64);

    const expiredReadRes = (await worker.request("canvas.asset.read", {
      boardId: summary.activeBoardId,
      kind: "annotated",
      ref: "nonexistent-node",
      transferId: "expired_handle_123",
      chunkIndex: 1,
    })) as { expired?: boolean; base64: string };
    assert.equal(expiredReadRes.expired, true);
    assert.equal(expiredReadRes.base64, "");

    // M2 & P2-02: canvas.preview.srcdoc returns totalBytes/omittedAssets within cap and validates expectedRevision
    const previewNode = (await worker.request("canvas.rpc", {
      boardId: summary.activeBoardId,
      action: "createWebPreview",
      payload: {
        title: "Srcdoc Budget Test",
        source: { kind: "html", html: `<img src="${okNode.assetUrl}" />` },
      },
    })) as { id: string; revision: number };
    const srcdocRes = (await worker.request("canvas.preview.srcdoc", {
      boardId: summary.activeBoardId,
      nodeId: previewNode.id,
      expectedRevision: previewNode.revision,
    })) as { html: string; revision: number; totalBytes?: number; omittedAssets?: number };
    assert.ok(srcdocRes.html.includes("data:image/png;base64,"));
    assert.ok(typeof srcdocRes.totalBytes === "number" && srcdocRes.totalBytes <= 700 * 1024);
    assert.equal(srcdocRes.omittedAssets, 0);

    let revMismatchErr: string | null = null;
    try {
      await worker.request("canvas.preview.srcdoc", {
        boardId: summary.activeBoardId,
        nodeId: previewNode.id,
        expectedRevision: previewNode.revision + 99,
      });
    } catch (err) {
      revMismatchErr = err instanceof Error ? err.message : String(err);
    }
    assert.ok(
      revMismatchErr && /PREVIEW_REVISION_MISMATCH/.test(revMismatchErr),
      `Expected PREVIEW_REVISION_MISMATCH, got: ${revMismatchErr}`,
    );

    // P2-06: Terminal launched for Focus Session Beta refuses single-pin send from Focus Session Alpha
    // EVEN WHEN focusSessionRef is omitted, while accepting Beta's own pin without focusSessionRef!
    const betaPin = (await worker.request("canvas.rpc", {
      boardId: createdStorage.id,
      action: "createThread",
      payload: {
        anchor: { kind: "node-point", nodeId: nodeSessionB.id, nx: 0.5, ny: 0.5 },
        body: "Beta Feedback Pin",
      },
    })) as { id: string };
    const sendsBeforeBoundCheck = host.callsOf("terminal.sendText").length;
    const crossSessionOmittedRef = (await worker.request("orca.sendToAgent", {
      terminalId: "term-focus-1",
      boardId: createdStorage.id,
      threadId: alphaPin.id,
    })) as { accepted: boolean };
    assert.equal(crossSessionOmittedRef.accepted, false);
    assert.equal(host.callsOf("terminal.sendText").length, sendsBeforeBoundCheck);

    const sameSessionOmittedRef = (await worker.request("orca.sendToAgent", {
      terminalId: "term-focus-1",
      boardId: createdStorage.id,
      threadId: betaPin.id,
    })) as { accepted: boolean };
    assert.equal(sameSessionOmittedRef.accepted, true);
    assert.equal(host.callsOf("terminal.sendText").length, sendsBeforeBoundCheck + 1);

    // P2-08: renameCanvas & updateFocusSession enforce expectedVersion
    const preVersionDoc = (await worker.request("canvas.rpc", {
      boardId: createdStorage.id,
      action: "getCanvas",
    })) as { currentVersion: number };
    assert.ok(preVersionDoc.currentVersion >= 2);
    let renameConflictErr: string | null = null;
    try {
      await worker.request("canvas.rpc", {
        boardId: createdStorage.id,
        action: "renameCanvas",
        payload: { name: "Stale Rename", expectedVersion: 1 },
      });
    } catch (err) {
      renameConflictErr = err instanceof Error ? err.message : String(err);
    }
    assert.ok(renameConflictErr && /VERSION_CONFLICT/.test(renameConflictErr));

    let focusConflictErr: string | null = null;
    try {
      await worker.request("canvas.rpc", {
        boardId: createdStorage.id,
        action: "updateFocusSession",
        payload: { ref: betaSession.id, patch: { note: "Stale note", expectedVersion: 1 } },
      });
    } catch (err) {
      focusConflictErr = err instanceof Error ? err.message : String(err);
    }
    assert.ok(focusConflictErr && /VERSION_CONFLICT/.test(focusConflictErr));

    // P1-02 & P1-03: Pathless duplicate-ID attach isolates into detached_conflict without touching File 1,
    // and external disk edit causes mutating canvas.rpc to throw BEFORE committing in memory!
    const file1Path = path.join(wsDir, openedEd.filePath!);
    const file1BeforeDisk = fs.readFileSync(file1Path, "utf-8");
    const file1Live = (await worker.request("canvas.rpc", {
      boardId: createdStorage.id,
      action: "getCanvas",
    })) as { id: string; currentVersion: number; nodes: Array<{ id: string }> };

    const detachedAttach = (await worker.request("canvas.attach", {
      boardId: file1Live.id,
      clientId: "pathless-dup-frame",
      document: {
        id: file1Live.id,
        name: "Foreign Duplicate File",
        currentVersion: file1Live.currentVersion,
        nodes: [
          {
            id: "foreign-only-node",
            type: "note",
            title: "Foreign Note",
            description: "",
            content: "Must stay isolated",
            color: "amber",
            x: 0,
            y: 0,
            width: 200,
            height: 140,
            zIndex: 1,
            createdBy: "human",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
        groups: [],
        threads: [],
      },
    })) as { boardId: string; fileBacked: boolean; attachStatus?: string };
    assert.equal(detachedAttach.attachStatus, "detached_conflict");
    assert.equal(detachedAttach.fileBacked, false);
    assert.ok(detachedAttach.boardId.startsWith("detached_"));
    assert.equal(fs.readFileSync(file1Path, "utf-8"), file1BeforeDisk);

    // Externally edit File 1 on disk -> mutating canvas.rpc MUST reject pre-flight BEFORE committing
    const externalModifiedBytes = JSON.stringify({ ...file1Live, name: "External Disk Edit" }, null, 2) + "\n";
    fs.writeFileSync(file1Path, externalModifiedBytes, "utf-8");
    const versionBeforeFailedMutation = file1Live.currentVersion;
    let dirtyFileErr: string | null = null;
    try {
      await worker.request("canvas.rpc", {
        boardId: createdStorage.id,
        action: "createNote",
        payload: { title: "Should Fail Pre-Flight", content: "", x: 0, y: 0 },
      });
    } catch (err) {
      dirtyFileErr = err instanceof Error ? err.message : String(err);
    }
    assert.ok(dirtyFileErr && /changed externally on disk/i.test(dirtyFileErr), `Got: ${dirtyFileErr}`);
    assert.equal(fs.readFileSync(file1Path, "utf-8"), externalModifiedBytes);
    const afterFailedMutation = (await worker.request("canvas.rpc", {
      boardId: createdStorage.id,
      action: "getCanvas",
    })) as { currentVersion: number };
    assert.equal(afterFailedMutation.currentVersion, versionBeforeFailedMutation);

    assert.deepEqual(worker.refusals, []);
  } finally {
    await worker.deactivate();
    fs.rmSync(tempRoot, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
    if (prevDataDir === undefined) delete process.env.CANVAS_DATA_DIR;
    else process.env.CANVAS_DATA_DIR = prevDataDir;
    if (prevSkipProbe === undefined) delete process.env.ORCA_PLUGIN_SKIP_CLI_PROBE;
    else process.env.ORCA_PLUGIN_SKIP_CLI_PROBE = prevSkipProbe;
    if (prevBoard === undefined) delete process.env.DESIGN_CANVAS_BOARD;
    else process.env.DESIGN_CANVAS_BOARD = prevBoard;
    if (prevUrl === undefined) delete process.env.DESIGN_CANVAS_URL;
    else process.env.DESIGN_CANVAS_URL = prevUrl;
  }
});

test("R4: board-only terminal binding rejects cross-board send, unique launch principals, browser tab re-bootstrap & fallback URL, and shutdown admission close", async () => {
  const prevDataDir = process.env.CANVAS_DATA_DIR;
  const prevSkipProbe = process.env.ORCA_PLUGIN_SKIP_CLI_PROBE;
  const prevBoard = process.env.DESIGN_CANVAS_BOARD;
  const prevUrl = process.env.DESIGN_CANVAS_URL;
  const prevCli = process.env.ORCA_CLI_COMMAND;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dc-plugin-worker-r4-"));
  const wsDir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-plugin-ws-r4-"));
  const cliLogPath = path.join(tempRoot, "orca-cli-calls.log");
  const cliModePath = path.join(tempRoot, "orca-cli-mode.txt");
  const mockCliPath = path.join(tempRoot, "mock-orca-cli.mjs");

  // Fake Orca CLI executable to verify tab switch + goto re-bootstrap AND browser_use_disabled fallback
  fs.writeFileSync(
    mockCliPath,
    `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(cliLogPath)}, JSON.stringify(args) + "\\n");
const mode = fs.existsSync(${JSON.stringify(cliModePath)}) ? fs.readFileSync(${JSON.stringify(cliModePath)}, "utf-8").trim() : "reuse";
if (mode === "disabled") {
  console.log(JSON.stringify({ ok: false, error: { code: "browser_use_disabled", message: "Disabled in Settings" } }));
  process.exit(0);
}
if (args[0] === "tab" && args[1] === "list") {
  const existingUrl = fs.readFileSync(${JSON.stringify(path.join(tempRoot, "existing-tab-url.txt"))}, "utf-8").trim();
  console.log(JSON.stringify({ ok: true, result: { tabs: [{ browserPageId: "page-surviving-1", url: existingUrl }] } }));
  process.exit(0);
}
if (args[0] === "tab" && args[1] === "switch") {
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
}
if (args[0] === "goto") {
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
}
if (args[0] === "tab" && args[1] === "create") {
  console.log(JSON.stringify({ ok: true, result: { browserPageId: "page-fresh-2" } }));
  process.exit(0);
}
console.log(JSON.stringify({ ok: false, error: { code: "failed", message: "unknown command" } }));
`,
    { mode: 0o755 },
  );

  process.env.CANVAS_DATA_DIR = tempRoot;
  process.env.ORCA_PLUGIN_SKIP_CLI_PROBE = "1";
  process.env.ORCA_CLI_COMMAND = mockCliPath;
  delete process.env.DESIGN_CANVAS_BOARD;
  delete process.env.DESIGN_CANVAS_URL;

  const host = mockHost({
    settings: { port: 4496, defaultAgent: "claude", injectAgentEnv: true, defaultOpenMode: "embedded-browser" },
    results: {
      "workspace.readContext": {
        workspaceId: "ws-r4",
        branch: "feat/r4",
        displayName: "r4-repo",
        terminals: [{ id: "term-board-only", title: "Claude" }],
      },
      "workspace.list": {
        workspaces: [
          {
            id: "ws-r4",
            kind: "worktree",
            name: "r4-repo",
            path: wsDir,
            branch: "feat/r4",
            hostId: "local",
          },
        ],
        truncated: false,
      },
      "agents.list": {
        agents: [
          {
            terminalId: "term-board-only",
            title: "Claude",
            agent: "claude",
            state: "working",
            stateStartedAt: Date.now() - 1000,
          },
        ],
      },
      "agent.launch": { terminalId: "term-board-only" },
      "terminal.sendText": { accepted: true },
      "editor.open": { opened: true },
      "statusBar.update": { ok: true },
      "notifications.show": { delivered: true },
    },
  });

  const worker = await mountWorker(workerMod, { host });
  try {
    const summary = (await worker.request("orca.getSummary")) as {
      activeBoardId: string;
      serverPort: number;
    };
    const boardAId = summary.activeBoardId;
    const boardB = (await worker.request("canvas.rpc", {
      boardId: boardAId,
      action: "createBoard",
      payload: { name: "Board B", setActive: false },
    })) as { id: string };

    // 1. P2-06: Launch a board-only agent on Board A (no focus session)
    const launched = (await worker.request("orca.launchAgent", {
      agent: "claude",
      boardId: boardAId,
    })) as { terminalId: string };
    assert.equal(launched.terminalId, "term-board-only");

    const sendsBefore = host.callsOf("terminal.sendText").length;
    // Cross-board delivery to Board B MUST be rejected even though binding is board-only (no focusSessionId)
    const crossBoardSend = (await worker.request("orca.sendToAgent", {
      terminalId: "term-board-only",
      boardId: boardB.id,
      text: "Cross-board leak attempt",
    })) as { accepted: boolean };
    assert.equal(crossBoardSend.accepted, false);
    assert.equal(host.callsOf("terminal.sendText").length, sendsBefore);

    // Same-board delivery to Board A MUST succeed
    const sameBoardSend = (await worker.request("orca.sendToAgent", {
      terminalId: "term-board-only",
      boardId: boardAId,
      text: "Same-board instruction",
    })) as { accepted: boolean };
    assert.equal(sameBoardSend.accepted, true);
    assert.equal(host.callsOf("terminal.sendText").length, sendsBefore + 1);

    // 2. P3-01: Two same-named agent.launch.before hooks within the same second get distinct principalId claims
    const d1 = await worker.hooks.fire("agent.launch.before", {
      agent: "claude",
      workspaceId: "ws-r4",
      workspaceKind: "worktree",
      command: "claude",
      env: {},
    });
    const d2 = await worker.hooks.fire("agent.launch.before", {
      agent: "claude",
      workspaceId: "ws-r4",
      workspaceKind: "worktree",
      command: "claude",
      env: {},
    });
    assert.equal(d1.kind, "continue");
    assert.equal(d2.kind, "continue");
    if (d1.kind === "continue" && d2.kind === "continue") {
      const decodeCap = (tok: string) =>
        JSON.parse(Buffer.from(tok.split(".")[1], "base64url").toString("utf-8")) as {
          principalId?: string;
        };
      const c1 = decodeCap(d1.event.env.CANVAS_CAPABILITY);
      const c2 = decodeCap(d2.event.env.CANVAS_CAPABILITY);
      assert.ok(c1.principalId && c1.principalId.startsWith("launch_"));
      assert.ok(c2.principalId && c2.principalId.startsWith("launch_"));
      assert.notEqual(c1.principalId, c2.principalId);
    }

    // 3. Live Regression #2: Surviving matching browser tab is navigated via `orca goto` with fresh bootstrap ticket
    fs.writeFileSync(
      path.join(tempRoot, "existing-tab-url.txt"),
      `http://127.0.0.1:${summary.serverPort}/?board=${encodeURIComponent(boardAId)}`,
      "utf-8",
    );
    fs.writeFileSync(cliModePath, "reuse", "utf-8");
    const openReuseRes = (await worker.request("orca.openBoard", {
      boardId: boardAId,
      mode: "embedded-browser",
    })) as { ok: boolean; surface: string; url: string };
    assert.equal(openReuseRes.ok, true);
    assert.equal(openReuseRes.surface, "embedded-browser");
    assert.match(openReuseRes.url, /[?&]bootstrap=bt1\./);
    const cliLines = fs
      .readFileSync(cliLogPath, "utf-8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
    const gotoCall = cliLines.find((args) => args[0] === "goto");
    assert.ok(gotoCall, "Expected `orca goto` to re-bootstrap surviving browser tab");
    assert.ok(gotoCall.includes("--page") && gotoCall.includes("page-surviving-1"));
    const gotoUrlIdx = gotoCall.indexOf("--url");
    assert.ok(gotoUrlIdx !== -1 && /[?&]bootstrap=bt1\./.test(gotoCall[gotoUrlIdx + 1] || ""));

    // When Agent Browser Use is disabled, openBoardSmart fallback URL STILL carries fresh &bootstrap=<ticket>
    fs.writeFileSync(cliModePath, "disabled", "utf-8");
    const openFallbackRes = (await worker.request("orca.openBoard", {
      boardId: boardAId,
      mode: "embedded-browser",
    })) as { ok: boolean; surface: string; url: string; fallbackUsed?: boolean; reason?: string };
    assert.equal(openFallbackRes.reason, "browser_use_disabled");
    assert.match(openFallbackRes.url, /[?&]bootstrap=bt1\./);

    // 4. P2-10: After shutdown starts, new RPC calls are rejected immediately
    await worker.deactivate();
    let rpcAfterShutdownErr: string | null = null;
    try {
      await worker.request("canvas.rpc", {
        boardId: boardAId,
        action: "getCanvas",
      });
    } catch (err) {
      rpcAfterShutdownErr = err instanceof Error ? err.message : String(err);
    }
    assert.ok(rpcAfterShutdownErr, "Expected canvas.rpc after shutdown to reject");
  } finally {
    await worker.deactivate().catch(() => {});
    fs.rmSync(tempRoot, { recursive: true, force: true });
    fs.rmSync(wsDir, { recursive: true, force: true });
    if (prevDataDir === undefined) delete process.env.CANVAS_DATA_DIR;
    else process.env.CANVAS_DATA_DIR = prevDataDir;
    if (prevSkipProbe === undefined) delete process.env.ORCA_PLUGIN_SKIP_CLI_PROBE;
    else process.env.ORCA_PLUGIN_SKIP_CLI_PROBE = prevSkipProbe;
    if (prevBoard === undefined) delete process.env.DESIGN_CANVAS_BOARD;
    else process.env.DESIGN_CANVAS_BOARD = prevBoard;
    if (prevUrl === undefined) delete process.env.DESIGN_CANVAS_URL;
    else process.env.DESIGN_CANVAS_URL = prevUrl;
    if (prevCli === undefined) delete process.env.ORCA_CLI_COMMAND;
    else process.env.ORCA_CLI_COMMAND = prevCli;
  }
});

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf-8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

test("R4: worker opens shared MUR WebSocket watcher on Custom Editor attach, rebakes on manifest/assets-changed, and cleans up on detach/shutdown", async () => {
  const prevDataDir = process.env.CANVAS_DATA_DIR;
  const prevSkipProbe = process.env.ORCA_PLUGIN_SKIP_CLI_PROBE;
  const prevBoard = process.env.DESIGN_CANVAS_BOARD;
  const prevUrl = process.env.DESIGN_CANVAS_URL;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dc-plugin-mur-watcher-"));
  process.env.CANVAS_DATA_DIR = tempRoot;
  process.env.ORCA_PLUGIN_SKIP_CLI_PROBE = "1";
  delete process.env.DESIGN_CANVAS_BOARD;
  delete process.env.DESIGN_CANVAS_URL;

  const wsConnections: Array<{ socket: net.Socket; origin: string | undefined; url: string | undefined; closed: boolean }> = [];
  let embedHttpHits = 0;

  const mockMurServer = http.createServer((req, res) => {
    if (req.url?.startsWith("/embed")) {
      embedHttpHits += 1;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body style='background:#0f172a;color:#fff'><h1>MUR Screen</h1></body></html>");
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });

  mockMurServer.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    if (!key || typeof key !== "string") {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );
    const conn = {
      socket,
      origin: typeof req.headers.origin === "string" ? req.headers.origin : undefined,
      url: req.url,
      closed: false,
    };
    wsConnections.push(conn);
    socket.on("data", (chunk) => {
      if (chunk.length > 0 && (chunk[0] & 0x0f) === 0x8) {
        try {
          socket.end(Buffer.from([0x88, 0x00]));
        } catch {
          // Ignore
        }
      }
    });
    socket.on("close", () => {
      conn.closed = true;
    });
    socket.on("error", () => {
      conn.closed = true;
    });
  });

  await new Promise<void>((resolve) => mockMurServer.listen(0, "127.0.0.1", resolve));
  const murAddr = mockMurServer.address();
  const murPort = typeof murAddr === "object" && murAddr ? murAddr.port : 0;
  assert.ok(murPort > 0);
  const murOrigin = `http://127.0.0.1:${murPort}`;
  const murEmbedUrl1 = `${murOrigin}/embed?source=ws&device=iphone16pro&screen=meet&bg=transparent`;
  const murEmbedUrl2 = `http://localhost:${murPort}/embed?source=ws&device=iphone16pro&screen=ask&bg=transparent`;

  const host = mockHost({
    settings: { port: 4492, defaultAgent: "claude", injectAgentEnv: false },
    results: {
      "workspace.readContext": {
        workspaceId: "ws-mur",
        branch: "main",
        displayName: "mur-test",
        terminals: [],
      },
      "workspace.list": {
        workspaces: [
          {
            id: "ws-mur",
            kind: "worktree",
            name: "mur-test",
            path: tempRoot,
            branch: "main",
            hostId: "local",
          },
        ],
        truncated: false,
      },
      "agents.list": { agents: [] },
      "statusBar.update": { ok: true },
      "notifications.show": { delivered: true },
    },
  });

  const worker = await mountWorker(workerMod, { host });
  try {
    const summary = (await worker.request("orca.getSummary")) as { activeBoardId: string };
    const boardId = summary.activeBoardId;

    // Add 2 MUR nodes targeting the same MUR port (127.0.0.1 and localhost) -> should share ONE WS watcher
    const wp1 = (await worker.request("canvas.rpc", {
      boardId,
      action: "createWebPreview",
      payload: {
        title: "Meet Slarpy",
        source: { kind: "url", url: murEmbedUrl1 },
        viewportPreset: "mobile",
        viewportWidth: 390,
        viewportHeight: 844,
      },
    })) as { id: string };
    const wp2 = (await worker.request("canvas.rpc", {
      boardId,
      action: "createWebPreview",
      payload: {
        title: "Ask Slarpy",
        source: { kind: "url", url: murEmbedUrl2 },
        viewportPreset: "mobile",
        viewportWidth: 390,
        viewportHeight: 844,
      },
    })) as { id: string };

    // Before Custom Editor attaches, no MUR watcher socket should be open
    assert.equal(wsConnections.length, 0);

    const doc = (await worker.request("canvas.rpc", {
      boardId,
      action: "getCanvas",
    })) as Record<string, unknown>;

    // Attach Custom Editor tab -> opens exactly ONE shared WS watcher to /__mur/ws with Origin: http://127.0.0.1:<port>
    await worker.request("canvas.attach", {
      boardId,
      document: doc,
      clientId: "editor-mur-tab-1",
    });

    await waitForCondition(() => wsConnections.length === 1, 5_000);
    assert.equal(wsConnections.length, 1);
    assert.equal(wsConnections[0].url, "/__mur/ws");
    assert.equal(wsConnections[0].origin, murOrigin);

    // Send rapid manifest + assets-changed burst -> debounced into a rebake + canvas:snapshot-updated post
    wsConnections[0].socket.write(encodeWsTextFrame(JSON.stringify({ type: "manifest" })));
    wsConnections[0].socket.write(encodeWsTextFrame(JSON.stringify({ type: "assets-changed" })));

    const chromeCandidates = [
      process.env.CHROME_PATH,
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
    ].filter((p): p is string => Boolean(p));
    const hasChrome = chromeCandidates.some((p) => fs.existsSync(p));
    if (hasChrome) {
      await waitForCondition(
        () => worker.posts.some((p) => p.event === "canvas:snapshot-updated"),
        20_000,
      );
      const snapEvent = worker.posts.find((p) => p.event === "canvas:snapshot-updated") as
        | { event: string; payload: { boardId: string; nodeIds: string[]; origin?: string } }
        | undefined;
      assert.ok(snapEvent);
      assert.equal(snapEvent.payload.boardId, boardId);
      assert.equal(snapEvent.payload.origin, murOrigin);
      assert.ok(snapEvent.payload.nodeIds.includes(wp1.id));
      assert.ok(snapEvent.payload.nodeIds.includes(wp2.id));
      assert.ok(embedHttpHits >= 2);
    }

    // Detach Custom Editor tab -> MUR watcher socket closes cleanly
    await worker.request("canvas.detach", {
      boardId,
      clientId: "editor-mur-tab-1",
    });
    await waitForCondition(() => wsConnections[0].closed, 5_000);
    assert.equal(wsConnections[0].closed, true);

    // Re-attach and verify worker deactivate() cleanly closes active MUR watcher socket
    await worker.request("canvas.attach", {
      boardId,
      document: doc,
      clientId: "editor-mur-tab-2",
    });
    await waitForCondition(() => wsConnections.length === 2, 5_000);
    await worker.deactivate();
    await waitForCondition(() => wsConnections[1].closed, 5_000);
    assert.equal(wsConnections[1].closed, true);
  } finally {
    await worker.deactivate().catch(() => {});
    for (const c of wsConnections) {
      try {
        c.socket.destroy();
      } catch {
        // Ignore
      }
    }
    await new Promise<void>((resolve) => mockMurServer.close(() => resolve()));
    fs.rmSync(tempRoot, { recursive: true, force: true });
    if (prevDataDir === undefined) delete process.env.CANVAS_DATA_DIR;
    else process.env.CANVAS_DATA_DIR = prevDataDir;
    if (prevSkipProbe === undefined) delete process.env.ORCA_PLUGIN_SKIP_CLI_PROBE;
    else process.env.ORCA_PLUGIN_SKIP_CLI_PROBE = prevSkipProbe;
    if (prevBoard === undefined) delete process.env.DESIGN_CANVAS_BOARD;
    else process.env.DESIGN_CANVAS_BOARD = prevBoard;
    if (prevUrl === undefined) delete process.env.DESIGN_CANVAS_URL;
    else process.env.DESIGN_CANVAS_URL = prevUrl;
  }
});
