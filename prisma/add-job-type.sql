-- Run this against your database to add the jobType column.
-- After running, redeploy the worker and web app.
ALTER TABLE "Job" ADD COLUMN IF NOT EXISTS "jobType" TEXT NOT NULL DEFAULT 'url';
