// follower-client.js (ESM, Node 18+)

import io from "socket.io-client";
import { spawn } from "child_process";
import path from "path";
import { fileURLToPath } from "url";

/* ------------------- config ------------------- */

const WS_URL = "http://localhost:8990";

const TARGET_NAME = "Shoto";
const MY_NAME     = "Izuku";

const AHK_EXE    = "C:\\Program Files\\AutoHotkey\\v2\\AutoHotkey64.exe";
const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const AHK_SCRIPT = path.resolve(__dirname, "key-bridge.ahk");

// IMPORTANT: update this to Izuku's *current* PID each launch
const GAME_WINDOW_SELECTOR = "focus:pid:10320";

const AXIS = "yz"; // horizontal plane is Y/Z

const TICK_MS = 50;
const FOLLOW_DIST = 3.0;
const LATERAL_OFFSET = -1.0;
const GOAL_SLOW_RADIUS = 1.2;
const TURN_DEADZONE_DEG = 12;
const TURN_RELEASE_DEG  = 8;
const HARD_TURN_DEG     = 50;
const TAP_BRAKE_DIST    = 0.6;

// Debug
const VERBOSE_POSE_TICKS = true;
const VERBOSE_AHK_CALLS  = true;
const VERBOSE_DECISIONS  = true;

// Resend any held “down” every N ms (some games lose initial downs)
const RESEND_DOWN_MS = 400;
// Quick self-test tap on startup to verify AHK+selector path (set false after)
const TEST_TAP_ON_START = false;


// --- diagnostic: prove AHK is callable once on startup
setTimeout(() => {
  console.log("[Diag] test tap W via AHK…");
  const targs = [AHK_SCRIPT, "tap", "W", GAME_WINDOW_SELECTOR];
  console.log("[Diag] spawn:", AHK_EXE, targs);
  try {
    const p = spawn(AHK_EXE, targs, { detached: true, stdio: "ignore" });
    p.unref();
  } catch (e) {
    console.error("[Diag] spawn failed:", e.message);
  }
}, 1000);


/* ------------------- state ------------------- */

let myUid = null;
let targetUid = null;

let myPose = null;
let targetPose = null;
let prevTargetPose = null;

const keyState = { W:false, A:false, S:false, D:false };
const lastDownSentAt = { W:0, A:0, S:0, D:0 };

/* ------------------- helpers ------------------- */

function nowMs() { return Date.now(); }
function rad2deg(r) { return (r * 180) / Math.PI; }
function normalizeAngle(a) {
  while (a >  Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
}

function planar(p) {
  if (!p) return { x:0, y:0 };
  if (AXIS === "yz") return { x: Number(p.y) || 0, y: Number(p.z) || 0 };
  return { x: Number(p.x) || 0, y: Number(p.y) || 0 };
}

function getHeading(p, prev) {
  if (p && Number.isFinite(p.heading)) return Number(p.heading);
  if (p && prev) {
    const a = planar(prev), b = planar(p);
    const vx = b.x - a.x, vy = b.y - a.y;
    if (Math.hypot(vx, vy) > 0.01) return Math.atan2(vy, vx);
  }
  return 0;
}

function sendKey(action, key) {
  const args = [AHK_SCRIPT, action, key];
  if (GAME_WINDOW_SELECTOR) args.push(GAME_WINDOW_SELECTOR);
  if (VERBOSE_AHK_CALLS) console.log(`[AHK] ${action} ${key} ${GAME_WINDOW_SELECTOR || ""}`.trim());
  try {
    spawn(AHK_EXE, args, { detached: true, stdio: "ignore" }).unref();
  } catch (e) {
    console.error("[Follower] Failed to call AutoHotkey:", e.message);
  }
}

function keyDown(k) {
  if (!keyState[k]) {
    sendKey("down", k);
    lastDownSentAt[k] = nowMs();
  }
}
function keyUp(k) {
  if (keyState[k]) sendKey("up", k);
}

function setKeys(next) {
  const t = nowMs();
  for (const k of ["W","A","S","D"]) {
    const want = !!next[k];
    if (want !== !!keyState[k]) {
      if (want) {
        sendKey("down", k);
        lastDownSentAt[k] = t;
      } else {
        sendKey("up", k);
      }
      keyState[k] = want;
    } else if (want) {
      // Re-assert “down” periodically
      if (t - lastDownSentAt[k] >= RESEND_DOWN_MS) {
        sendKey("down", k);
        lastDownSentAt[k] = t;
      }
    }
  }
}

/* ------------------- socket wiring ------------------- */

const socket = io(WS_URL, { transports: ["websocket"] });

socket.on("connect", () => {
  console.log("[Follower] Connected:", WS_URL);
  console.log(`[Follower] AHK_EXE="${AHK_EXE}"`);
  console.log(`[Follower] AHK_SCRIPT="${AHK_SCRIPT}"`);
  console.log(`[Follower] Selector="${GAME_WINDOW_SELECTOR}"`);
  if (TEST_TAP_ON_START) {
    console.log("[Follower] Startup self-test: tap W");
    sendKey("tap", "W");
  }
});

socket.on("data", (payload) => {
  const users = payload?.user || {};
  try {
    const rows = Object.entries(users).map(([uid, u]) => ({
      uid: Number(uid), name: u?.name, mapId: u?.mapId
    }));
    if (rows.length) console.table(rows);
  } catch {}

  for (const [uidStr, u] of Object.entries(users)) {
    const uid = Number(uidStr);
    if (!u) continue;
    if (u.name === TARGET_NAME && targetUid !== uid) {
      targetUid = uid;
      console.log(`[Follower] targetUid → ${targetUid} (${u.name})`);
    }
    if (u.name === MY_NAME && myUid !== uid) {
      myUid = uid;
      console.log(`[Follower] myUid → ${myUid} (${u.name})`);
    }
  }
});

socket.on("pose", ({ poses }) => {
  if (!poses) return;
  if (VERBOSE_POSE_TICKS) {
    const ids = Object.keys(poses).map(Number);
    if (myUid && targetUid) {
      console.log(`[Follower] pose tick: ${ids.length} entities uids= ${targetUid}, ${myUid}`);
    } else {
      console.log(`[Follower] pose tick: ${ids.length} entities`);
    }
  }
  if (targetUid && poses[targetUid]) { prevTargetPose = targetPose; targetPose = poses[targetUid]; }
  if (myUid && poses[myUid]) { myPose = poses[myUid]; }
});

socket.on("session_started", () => {
  myPose = targetPose = prevTargetPose = null;
});
socket.on("disconnect", () => console.log("[Follower] Disconnected"));

/* ------------------- follow loop ------------------- */

setInterval(() => {
  if (!myPose || !targetPose || !myUid || !targetUid) return;

  if (myPose.mapId != null && targetPose.mapId != null && myPose.mapId !== targetPose.mapId) {
    return setKeys({ W:false, A:false, S:false, D:false });
  }

  const tgtHeading = getHeading(targetPose, prevTargetPose);
  const hx = Math.cos(tgtHeading), hy = Math.sin(tgtHeading);
  const back = { x: -hx, y: -hy }, side = { x: -hy, y:  hx };

  const t = planar(targetPose);
  const goal = { x: t.x + back.x * FOLLOW_DIST + side.x * LATERAL_OFFSET,
                 y: t.y + back.y * FOLLOW_DIST + side.y * LATERAL_OFFSET };

  const m = planar(myPose);
  const dx = goal.x - m.x, dy = goal.y - m.y;
  const dist = Math.hypot(dx, dy);

  const targetAngle = Math.atan2(dy, dx);
  const myHeading = Number.isFinite(myPose?.heading) ? Number(myPose.heading) : 0;
  const delta = normalizeAngle(targetAngle - myHeading);
  const deltaDegAbs = Math.abs(rad2deg(delta));

  const want = { W:false, A:false, S:false, D:false };

  if (dist < TAP_BRAKE_DIST) {
    if (keyState.W) want.S = true;
    if (VERBOSE_DECISIONS) console.log(`[DEC] dist=${dist.toFixed(2)} < brake=${TAP_BRAKE_DIST} → tap S, release`);
    return setKeys(want);
  }

  if (deltaDegAbs > TURN_DEADZONE_DEG) {
    if (delta > 0) want.D = true; else want.A = true;
  } else if (deltaDegAbs >= TURN_RELEASE_DEG) {
    want.A = keyState.A; want.D = keyState.D;
  }

  if (dist > GOAL_SLOW_RADIUS && deltaDegAbs < HARD_TURN_DEG) {
    want.W = true;
  } else if (dist > GOAL_SLOW_RADIUS && keyState.W && deltaDegAbs < (HARD_TURN_DEG + 6)) {
    want.W = true;
  }

  if (VERBOSE_DECISIONS) {
    const keys = Object.entries(want).filter(([,v])=>v).map(([k])=>k).join("") || "-";
    console.log(`[DEC] dist=${dist.toFixed(2)} angle=${rad2deg(delta).toFixed(1)}° goal=(${goal.x.toFixed(1)},${goal.y.toFixed(1)}) me=(${m.x.toFixed(1)},${m.y.toFixed(1)}) keys=${keys}`);
  }

  setKeys(want);
}, TICK_MS);

/* ------------------- graceful exit ------------------- */

process.on("SIGINT", () => { setKeys({ W:false, A:false, S:false, D:false }); process.exit(0); });
process.on("SIGTERM", () => { setKeys({ W:false, A:false, S:false, D:false }); process.exit(0); });
