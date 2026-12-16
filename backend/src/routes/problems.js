const express = require("express");
const { rateLimit } = require("express-rate-limit");
const pool = require("../db/pool");

const router = express.Router();

const validDecisions = new Set([
    "dispatch",
    "watch",
    "dismiss"
]);

const MAX_NOTES_LENGTH = 2000;
// Every decision is kept, so growth is bounded per problem: however many
// addresses send them, at most this many new rows per problem a day
const MAX_DECISIONS_PER_PROBLEM_PER_DAY = 50;

// Every decision is a new row in the database, so each visitor gets 60 per 15 minutes.
const decisionLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 60,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Too many decisions. Try again in a few minutes." }
});

// POST /api/problems/:id/decision
router.post("/:id/decision", decisionLimit, async (req, res) => {
    try {
        const { id } = req.params;
        const { decision, notes } = req.body ?? {};

        if (!validDecisions.has(decision)) {
            return res.status(400).json({
                error: "Decision must be dispatch, watch, or dismiss"
            });
        }

        if (
            notes !== undefined &&
            (typeof notes !== "string" || notes.length > MAX_NOTES_LENGTH)
        ) {
            return res.status(400).json({
                error: `Notes must be text of at most ${MAX_NOTES_LENGTH} characters`
            });
        }

        const today = await pool.query(
            `
            SELECT count(*)::int AS n
            FROM operator_decisions
            WHERE anomaly_id = $1
              AND created_at > now() - interval '1 day'
            `,
            [id]
        );

        if (today.rows[0]?.n >= MAX_DECISIONS_PER_PROBLEM_PER_DAY) {
            return res.status(429).json({
                error: `This problem already has ${MAX_DECISIONS_PER_PROBLEM_PER_DAY} decisions today. Try again tomorrow.`
            });
        }

        const result = await pool.query(
            `
            INSERT INTO operator_decisions
                (anomaly_id, decision, notes)
            SELECT
                anomaly_id, $2, $3
            FROM anomalies
            WHERE anomaly_id = $1
            RETURNING id
            `,
            [id, decision, notes ?? null]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({
                error: "Problem not found"
            });
        }

        // The problems view automatically selects
        // the latest operator decision.
        const updated = await pool.query(
            `
            SELECT *
            FROM problems
            WHERE anomaly_id = $1
            `,
            [id]
        );

        res.json(updated.rows[0]);

    } catch (error) {
        console.error("Error saving decision:", error);

        res.status(500).json({
            error: "Failed to save operator decision"
        });
    }
});

module.exports = router;