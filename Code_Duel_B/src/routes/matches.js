const express = require("express");
const router  = express.Router();
const { db }  = require("../config/firebase");
const { authenticateToken } = require("../middlewares/auth");

const REALTIME_URL    = process.env.REALTIME_SERVER_URL  || "http://localhost:3001";
const INTERNAL_SECRET = process.env.INTERNAL_SECRET      || "super-secret-internal-key-change-in-prod";

/**
 * Push a match-result job to the BullMQ queue via the Realtime Server's
 * internal HTTP endpoint.  This keeps BullMQ knowledge out of the backend.
 */
async function enqueueMatchResult(payload) {
  const res = await fetch(`${REALTIME_URL}/internal/match-result`, {
    method:  "POST",
    headers: {
      "Content-Type":     "application/json",
      "x-internal-secret": INTERNAL_SECRET,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Realtime server rejected match-result: ${res.status} ${text}`);
  }
  return res.json();
}

router.get("/:id", authenticateToken, async (req, res) => {
  try {
    const snap = await db.collection("matches").doc(req.params.id).get();
    if (!snap.data()?.participantIds.includes(req.user.uid)) {
      return res.status(404).json({ error: "Match unavailable" });
    }
    res.json({ ...snap.data(), id: snap.id });
  } catch {
    res.status(500).json({ error: "Failed to read match" });
  }
});

/**
 * GET /api/matches?matchType=public|private&limit=<n>
 *
 * Returns the authenticated user's past matches (newest first).
 * Reads from the Firestore "matches" collection filtered by participantIds.
 */
router.get("/", authenticateToken, async (req, res) => {
  const uid = req.user.uid;
  const { matchType, limit: limitParam } = req.query;
  const limit = Math.min(parseInt(limitParam) || 20, 50);

  try {
    // Only filter by participantIds — avoids needing a composite Firestore index.
    // matchType filtering is done in-memory below.
    const snap = await db.collection("matches")
      .where("participantIds", "array-contains", uid)
      .get();

    let docs = snap.docs.map((d) => {
      const data = d.data();
      return {
        id:               d.id,
        matchType:        data.matchType || "private",
        problemId:        data.problemId,
        winnerId:         data.winnerId,
        participantIds:   data.participantIds,
        completionReason: data.completionReason,
        durationSeconds:  data.durationSeconds,
        ratingDelta:      data.ratingDelta || {},
        participants:     data.participants || [],
        startedAt:        data.startedAt?.toDate?.()?.toISOString()   ?? null,
        completedAt:      data.completedAt?.toDate?.()?.toISOString() ?? null,
      };
    });

    // In-memory matchType filter
    if (matchType && ["public", "private"].includes(matchType)) {
      docs = docs.filter((d) => d.matchType === matchType);
    }

    // Sort newest first
    docs.sort((a, b) => {
      if (!a.completedAt) return 1;
      if (!b.completedAt) return -1;
      return new Date(b.completedAt) - new Date(a.completedAt);
    });

    return res.status(200).json(docs.slice(0, limit));
  } catch (err) {
    console.error("[GET /api/matches] Error:", err.message);
    return res.status(500).json({ error: "Internal server error", message: err.message });
  }
});

module.exports = router;

module.exports.enqueueMatchResult = enqueueMatchResult;
