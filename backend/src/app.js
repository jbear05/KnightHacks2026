const express = require("express");
const cors = require("cors");
const { rateLimit } = require("express-rate-limit");
const pool = require("./db/pool");

const missionRoutes = require("./routes/missions");
const locationRoutes = require("./routes/locations");
const assetRoutes = require("./routes/assets");
const problemRoutes = require("./routes/problems");
const insightsRoutes = require("./routes/insights");
const replayRoutes = require("./routes/replay");

const app = express();

// Railway's proxy puts the visitor's address in X-Forwarded-For. Trust that one
// hop so each visitor gets their own rate-limit count instead of sharing the proxy's.
app.set("trust proxy", 1);

// Middleware
app.use(cors());
// Counted before the body is read, so a flood is refused before it reaches Neon.
app.use("/api", rateLimit({
    windowMs: 60 * 1000,
    limit: 300,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: "Too many requests. Try again in a minute." }
}));
// The API only takes small JSON bodies (a decision and short notes).
app.use(express.json({ limit: "10kb" }));

// Basic server health check
app.get("/", (req, res) => {
    res.json({
        application: "Watchdog",
        status: "running"
    });
});

// Database health check
app.get("/api/health", async (req, res) => {
    try {
        const result = await pool.query(
            "SELECT current_database() AS database, NOW() AS time"
        );

        res.json({
            status: "ok",
            database: result.rows[0].database,
            time: result.rows[0].time
        });

    } catch (error) {
        console.error("Database connection error:", error);

        res.status(500).json({
            error: "Database connection failed"
        });
    }
});


// Handle unknown routes
app.use("/api/missions", missionRoutes);
app.use("/api/locations", locationRoutes);
app.use("/api/assets", assetRoutes);
app.use("/api/problems", problemRoutes);
app.use("/api/insights", insightsRoutes);
app.use("/api/replay", replayRoutes);

app.use((req, res) => {
    res.status(404).json({
        error: "Endpoint not found"
    });
});

// Client mistakes such as an oversized or malformed JSON body: a short JSON
// answer instead of Express's HTML page and a logged stack trace.
app.use((err, req, res, next) => {
    if (err.expose && err.status < 500) {
        return res.status(err.status).json({ error: err.message });
    }
    next(err);
});

// Start server when run directly (`node src/app.js`); tests require the app without a port.
if (require.main === module) {
    const PORT = process.env.PORT || 3001;

    app.listen(PORT, () => {
        console.log(`Watchdog API running on port ${PORT}`);
    });
}

module.exports = app;