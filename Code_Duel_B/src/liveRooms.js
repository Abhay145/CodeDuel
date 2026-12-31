const { Server } = require("socket.io");
const { Timestamp } = require("firebase-admin/firestore");
const { auth, db } = require("./config/firebase");
const { enqueueMatchResult } = require("./routes/matches");

const DURATION = 600000;
const timers = new Map();
const roomRef = id => db.collection("rooms").doc(id);
const channel = id => "duel:" + id;

function checkMember(room, uid) {
  if (!room || !Object.hasOwn(room.participants, uid)) throw Error("Room unavailable");
}

function publicState(room) {
  const participants = {};
  for (const [id, p] of Object.entries(room.participants)) {
    const { code, lastCode, bestCode, ...stats } = p;
    participants[id] = stats;
  }
  return {
    ...room, participants, serverTime: Date.now(),
    createdAt: room.createdAt.toMillis(), startedAt: room.startedAt?.toMillis() ?? null,
    completedAt: room.completedAt?.toMillis() ?? null,
  };
}

function attachLiveRooms(server, origins, enqueue = enqueueMatchResult) {
  const sockets = new Server(server, { cors: { origin: origins } });
  const io = sockets.of("/live");
  function presence(id) {
    const online = new Set();
    for (const sid of io.adapter.rooms.get(channel(id)) || []) {
      const socket = io.sockets.get(sid);
      if (socket) online.add(socket.data.uid);
    }
    io.to(channel(id)).emit("presence", [...online]);
  }

  function schedule(id, room) {
    if (room.status !== "active" || timers.has(id)) return;
    const delay = Math.max(0, room.startedAt.toMillis() + DURATION - Date.now());
    timers.set(id, setTimeout(() => {
      timers.delete(id);
      change(id, null, "timeout").catch(err => console.error("Room timeout", err.message));
    }, delay));
  }

  // Serialize simultaneous solves, leaves and deadline events in one transaction.
  async function change(id, uid, action, input = {}, verdict) {
    const ref = roomRef(id);
    const result = await db.runTransaction(async tx => {
      const room = (await tx.get(ref)).data();
      if (uid) checkMember(room, uid);
      if (!room || room.status === "completed") return;
      const players = Object.values(room.participants);
      const me = room.participants[uid];
      const now = Timestamp.now();
      let match;
      if (room.status === "waiting") {
        if (action === "leave") {
          if (room.creatorId === uid) {
            tx.delete(ref);
            return { closed: true };
          }
          delete room.participants[uid];
        } else if (action === "ready" && typeof input.ready === "boolean") {
          me.ready = input.ready;
        } else if (action === "start" && uid === room.creatorId &&
                   players.length === 2 && players.every(p => p.ready)) {
          room.status = "active";
          room.startedAt = now;
        } else throw Error("Lobby action unavailable");
      } else {
        const elapsed = now.toMillis() - room.startedAt.toMillis();
        let reason, winner;
        if (elapsed >= DURATION) {
          reason = "timeout";
          const [a, b] = players;
          winner = a.score === b.score ? "tie" : (a.score > b.score ? a : b).userId;
        } else if (action === "surrender") {
          me.surrendered = true;
          reason = "surrender";
          winner = players.find(p => p.userId !== uid).userId;
        } else if (action === "submit" && verdict) {
          const passed = verdict.passed || 0;
          Object.assign(me, {
            score: passed, testCasesPassed: passed, language: input.language,
            code: input.code, submitCount: (me.submitCount || 0) + 1,
            progress: verdict.total ? Math.round(100 * passed / verdict.total) : 0,
          });
          const matchType = room.matchType || "private";
          const history = db.collection("users").doc(uid).collection(matchType + "Submissions");
          tx.create(history.doc(), {
            userId: uid, problemId: room.problemId, matchId: id, matchType,
            code: input.code, language: input.language, verdict: verdict.verdict || "Error",
            passed, total: verdict.total || 0, submitCount: me.submitCount, submittedAt: now,
          });
          if (verdict.verdict === "Accepted" && passed && passed === verdict.total) {
            me.solved = true;
            reason = "solved";
            winner = uid;
          }
        } else if (action !== "timeout") throw Error("Invalid duel action");
        if (reason) {
          Object.assign(room, { status: "completed", completedAt: now, winnerId: winner, matchId: id });
          match = {
            roomCode: room.roomCode, problemId: room.problemId, matchType: room.matchType || "private",
            participantIds: Object.keys(room.participants), participants: players,
            startedAt: room.startedAt, completedAt: now, durationSeconds: Math.floor(elapsed / 1000),
            winnerId: winner, completionReason: reason,
          };
          tx.create(db.collection("matches").doc(id), match);
        }
      }
      room.revision = (room.revision || 0) + 1;
      tx.set(ref, room);
      return { room, match };
    });
    if (!result) return;
    if (result.closed) return io.to(channel(id)).emit("closed");
    const { room, match } = result;
    if (action === "leave") {
      for (const sid of io.adapter.rooms.get(channel(id)) || []) {
        const member = io.sockets.get(sid);
        if (member?.data.uid === uid) {
          member.leave(channel(id));
          member.emit("closed");
        }
      }
      presence(id);
    }
    io.to(channel(id)).emit("state", publicState(room));
    schedule(id, room);
    if (!match) return;
    clearTimeout(timers.get(id));
    timers.delete(id);
    // Navigation may close the socket immediately after the final state.
    // Persist history above and let the rating worker finish independently.
    queueRating(id, match).catch(err => console.error("Rating enqueue failed", err.message));
  }

  async function queueRating(id, match) {
    const isDraw = match.winnerId === "tie";
    const winnerId = isDraw ? match.participantIds[0] : match.winnerId;
    const loserId = match.participantIds.find(p => p !== winnerId);
    const [a,b] = await db.getAll(...[winnerId, loserId].map(p => db.collection("users").doc(p)));
    await enqueue({
      roomId: id, matchId: id, isDraw, matchType: match.matchType, winnerId, loserId,
      winnerRating: a.data()?.rating ?? 1000, loserRating: b.data()?.rating ?? 1000,
    });
  }

  io.use(async (socket, next) => {
    try {
      const { token, roomId } = socket.handshake.auth;
      if (typeof roomId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(roomId || "")) throw Error();
      const { uid } = await auth.verifyIdToken(token);
      checkMember((await roomRef(roomId).get()).data(), uid);
      socket.data = { uid, roomId };
      next();
    } catch { next(Error("Sign in with a participant account to access this room.")); }
  });

  io.on("connection", async socket => {
    const { uid, roomId: id } = socket.data;
    socket.join(channel(id));
    socket.on("disconnect", () => presence(id));
    presence(id);
    let judging = false;
    socket.on("action", async (input, ack) => {
      if (typeof ack !== "function") return;
      try {
        if (!socket.rooms.has(channel(id))) throw Error("Room unavailable");
        const { action } = input;
        if (["ready", "leave", "start", "surrender"].includes(action)) {
          await change(id, uid, action, input);
          return ack({ ok: true });
        }
        if (action !== "submit" || judging || typeof input.code !== "string" ||
            input.code.length > 50000 || !["cpp","python","c","java"].includes(input.language))
          throw Error("Invalid submission or submission in progress");
        judging = true;
        try {
          const room = (await roomRef(id).get()).data();
          checkMember(room, uid);
          if (room.status !== "active") throw Error("Match is not active");
          const { token } = input;
          if ((await auth.verifyIdToken(token)).uid !== uid) throw Error("Session expired");
          if (process.env.NODE_ENV === "production" && !process.env.COMPILER_URL)
            throw Error("Submissions are paused until the sandbox is configured.");
          const url = process.env.COMPILER_URL || "http://127.0.0.1:3000";
          const response = await fetch(url + "/submit", {
            method: "POST", signal: AbortSignal.timeout(55000),
            headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
            body: JSON.stringify({ problemId: room.problemId, code: input.code, language: input.language }),
          });
          if (!response.ok) throw Error("Compiler unavailable");
          const verdict = await response.json();
          await change(id, uid, action, input, verdict);
          ack({ ok: true, verdict });
        } finally { judging = false; }
      } catch (err) { ack({ error: err.message }); }
    });
    try {
      const room = (await roomRef(id).get()).data();
      checkMember(room, uid);
      schedule(id, room);
      io.to(channel(id)).emit("state", publicState(room));
    } catch { socket.emit("closed"); socket.disconnect(); }
  });
  return { schedule, io: sockets };
}

module.exports = { attachLiveRooms };
