import { PrismaClient } from "@prisma/client";
import { spawn } from "child_process";
import path from "path";
import { generateAndSend, sendFile } from "./epub/node";
import { createClient } from "@supabase/supabase-js";
import { fetchArticle } from "./fetch-article";

const db = new PrismaClient();

// Root of the repo — used by the Calibre fallback path only.
const REPO_ROOT = path.resolve(__dirname, "..");

// Jobs still "running" after this long are considered orphaned (worker crashed
// mid-job) and will be reset to "failed" at startup.
const STALE_JOB_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

// Maximum time allowed for a single job before it is force-failed.
const JOB_EXECUTION_TIMEOUT_MS = 8 * 60 * 1000; // 8 minutes

/**
 * Marks any jobs stuck in "running" for longer than STALE_JOB_TIMEOUT_MS as
 * failed. Call once at worker startup to recover from a previous crash.
 */
export async function recoverStaleJobs(): Promise<void> {
  const cutoff = new Date(Date.now() - STALE_JOB_TIMEOUT_MS);
  const stale = await db.job.updateMany({
    where: { status: "running", startedAt: { lt: cutoff } },
    data: { status: "failed", failureReason: "Worker restarted while job was running.", completedAt: new Date() },
  });
  if (stale.count > 0) {
    console.log(`[startup] Recovered ${stale.count} stale job(s).`);
  }
}

// EPUB_GENERATOR controls which conversion path is used:
//   "node"    — Java fetches/cleans HTML, Node generates EPUB via epub-gen-memory
//   "calibre" — Java runs the full pipeline including Calibre (original behavior)
// Defaults to "node". Set EPUB_GENERATOR=calibre in .env to revert at any time.
const EPUB_GENERATOR = (process.env.EPUB_GENERATOR ?? "node").toLowerCase();

export async function runNextJob(): Promise<boolean> {
  // Find the oldest queued job.
  const job = await db.job.findFirst({
    where: { status: "queued" },
    include: {
      user: {
        include: { destinations: true },
      },
    },
    orderBy: { createdAt: "asc" },
  });

  if (!job) {
    return false; // nothing to do
  }

  // Claim the job. A race between two worker instances is unlikely given the
  // poll interval, but the worst case is a duplicate send rather than data loss.
  await db.job.update({
    where: { id: job.id },
    data: { status: "running", startedAt: new Date() },
  });

  console.log(`[job ${job.id}] running (${EPUB_GENERATOR}): ${job.sourceUrl}`);

  // Resolve delivery recipients: authenticated user's destinations, or the
  // guest Kindle email supplied directly in the job record.
  let recipients: string[];
  if (job.user) {
    const kindleDest = job.user.destinations.find((d) => d.kind === "kindle");
    if (!kindleDest) {
      await fail(job.id, "No Kindle destination configured for this user.");
      return true;
    }
    recipients = [kindleDest.email];
    const emailDest = job.user.destinations.find((d) => d.kind === "email");
    if (emailDest) recipients.push(emailDest.email);
  } else if (job.guestKindleEmail) {
    recipients = [job.guestKindleEmail];
  } else {
    await fail(job.id, "No delivery destination found for this job.");
    return true;
  }

  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error("JOB_TIMEOUT")), JOB_EXECUTION_TIMEOUT_MS)
  );

  try {
    const pipeline = job.jobType === "file"
      ? runFilePipeline(job.id, job.outputPathOrKey!, job.title ?? job.sourceUrl, recipients)
      : EPUB_GENERATOR === "calibre"
        ? runCalibrePipeline(job.sourceUrl, recipients)
        : runNodePipeline(job.id, job.sourceUrl, recipients);

    await Promise.race([pipeline, timeout]);

    await db.job.update({
      where: { id: job.id },
      data: { status: "completed", completedAt: new Date() },
    });
    console.log(`[job ${job.id}] completed`);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await fail(job.id, reason);
    console.error(`[job ${job.id}] failed: ${reason}`);
  }

  return true;
}

const UPLOAD_BUCKET = "readstack-uploads";

function supabaseAdmin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set.");
  return createClient(url, key);
}

/**
 * File pipeline: downloads from Supabase Storage, sends directly, then
 * deletes the stored object so it doesn't accumulate.
 */
async function runFilePipeline(jobId: string, storagePath: string, fileName: string, recipients: string[]): Promise<void> {
  console.log(`  File pipeline: ${storagePath}`);
  const supabase = supabaseAdmin();

  const { data, error } = await supabase.storage.from(UPLOAD_BUCKET).download(storagePath);
  if (error || !data) {
    throw new Error(`Failed to download upload from storage: ${error?.message ?? "no data"}`);
  }

  const buffer = Buffer.from(await data.arrayBuffer());
  await sendFile(buffer, fileName, recipients);

  // Clean up — fire-and-forget; a leftover object is harmless
  supabase.storage.from(UPLOAD_BUCKET).remove([storagePath]).catch((e) => {
    console.warn(`  Could not delete storage object ${storagePath}: ${e}`);
  });
}

/**
 * Node pipeline: fetches and extracts the article using Readability.js
 * (no Java required), then converts to EPUB and delivers via nodemailer.
 */
async function runNodePipeline(jobId: string, url: string, recipients: string[]): Promise<void> {
  const { htmlPath, title, byline, publishedTime } = await fetchArticle(url);
  // Write title to job record so the frontend can display it in history.
  await db.job.update({ where: { id: jobId }, data: { title } });
  console.log(`  HTML ready: ${htmlPath}`);
  await generateAndSend(htmlPath, recipients, byline, publishedTime);
}

/**
 * Calibre pipeline: Java runs the full pipeline (fetch, clean, Calibre EPUB,
 * send). Original behavior, kept as a fallback via EPUB_GENERATOR=calibre.
 */
async function runCalibrePipeline(url: string, recipients: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      READSTACK_RECIPIENT_EMAILS: recipients.join(", "),
    };

    const proc = spawn("./readstack", [url, "--send"], {
      cwd: REPO_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stdout += text;
      process.stdout.write(`  > ${text}`);
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        const detail = stderr.trim() || stdout.trim() || `exit code ${code}`;
        reject(new Error(detail));
      }
    });

    proc.on("error", reject);
  });
}


async function fail(jobId: string, reason: string): Promise<void> {
  await db.job.update({
    where: { id: jobId },
    data: {
      status: "failed",
      failureReason: reason,
      completedAt: new Date(),
    },
  });
}
