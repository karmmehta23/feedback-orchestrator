-- Feedback table: stores raw and processed feedback
CREATE TABLE IF NOT EXISTS feedback (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,           -- 'github', 'discord', 'twitter', 'support', 'email'
    content TEXT NOT NULL,          -- Raw feedback text
    author TEXT,                    -- Who submitted it
    created_at TEXT DEFAULT (datetime('now')),
    
    -- AI-enriched fields (populated by workflow)
    sentiment TEXT,                 -- 'positive', 'negative', 'neutral'
    sentiment_score REAL,           -- 0.0 to 1.0
    urgency TEXT,                   -- 'low', 'medium', 'high', 'critical'
    themes TEXT,                    -- JSON array of detected themes
    summary TEXT,                   -- AI-generated summary
    
    -- Workflow metadata
    workflow_id TEXT,
    processed_at TEXT,
    status TEXT DEFAULT 'pending'   -- 'pending', 'processing', 'completed', 'failed'
);

-- Index for common queries
CREATE INDEX IF NOT EXISTS idx_feedback_status ON feedback(status);
CREATE INDEX IF NOT EXISTS idx_feedback_sentiment ON feedback(sentiment);
CREATE INDEX IF NOT EXISTS idx_feedback_urgency ON feedback(urgency);
CREATE INDEX IF NOT EXISTS idx_feedback_source ON feedback(source);
CREATE INDEX IF NOT EXISTS idx_feedback_created ON feedback(created_at);
