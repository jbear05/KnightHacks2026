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
// The app only shows the latest decision (see the problems view)
const DECISIONS_KEPT_PER_PROBLEM = 20;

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

        // Keep a short history per problem so repeated decisions can't grow
        // the table without end. Same order as the problems view.
        await pool.query(
            `
            DELETE FROM operator_decisions
            WHERE anomaly_id = $1
              AND id NOT IN (
                SELECT id
                FROM operator_decisions
                WHERE anomaly_id = $1
                ORDER BY created_at DESC, id DESC
                LIMIT $2
              )
            `,
            [id, DECISIONS_KEPT_PER_PROBLEM]
        );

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