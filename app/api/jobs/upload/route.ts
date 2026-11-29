import { NextRequest, NextResponse } from "next/server";
import path from "path";
import { createClient } from "@supabase/supabase-js";
import { getCurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";


const MAX_FILE_BYTES = 35 * 1024 * 1024; // 35 MB — Resend limit headroom
const ALLOWED_EXTS = new Set([".pdf", ".mobi", ".epub", ".azw", ".azw3"]);
const BUCKET = "readstack-uploads";

function supabaseAdmin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase env vars not set.");
  return createClient(url, key);
}

export async function POST(request: NextRequest) {
  const user = await getCurrentUser();
  if (!user) {
    return NextResponse.json({ ok: false, message: "Authentication required." }, { status: 401 });
  }

  const kindleDest = await db.deliveryDestination.findFirst({
    where: { userId: user.id, kind: "kindle" },
  });
  if (!kindleDest) {
    return NextResponse.json(
      { ok: false, message: "No Kindle email configured. Please add one in Settings." },
      { status: 400 }
    );
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json({ ok: false, message: "Invalid form data." }, { status: 400 });
  }

  const file = formData.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ ok: false, message: "No file provided." }, { status: 400 });
  }

  const ext = path.extname(file.name).toLowerCase();
  if (!ALLOWED_EXTS.has(ext)) {
    return NextResponse.json(
      { ok: false, message: "Only PDF, MOBI, EPUB, AZW, and AZW3 files are supported." },
      { status: 400 }
    );
  }

  if (file.size > MAX_FILE_BYTES) {
    return NextResponse.json({ ok: false, message: "File must be under 35 MB." }, { status: 400 });
  }

  // Create the job first to get a stable ID for the storage path.
  const job = await db.job.create({
    data: {
      userId: user.id,
      sourceUrl: file.name,
      title: file.name,
      jobType: "file",
      status: "pending", // hold as pending until file is stored
    },
  });

  const storagePath = `${job.id}${ext}`;
  const supabase = supabaseAdmin();
  const { error } = await supabase.storage
    .from(BUCKET)
    .upload(storagePath, await file.arrayBuffer(), {
      contentType: file.type || "application/octet-stream",
      upsert: false,
    });

  if (error) {
    // Roll back the job so it doesn't sit as a dangling pending record.
    await db.job.delete({ where: { id: job.id } });
    console.error("[upload] Supabase storage error:", error.message);
    return NextResponse.json({ ok: false, message: "Failed to store file. Please try again." }, { status: 500 });
  }

  // File is safely stored — now mark the job as queued for the worker.
  await db.job.update({
    where: { id: job.id },
    data: { outputPathOrKey: storagePath, status: "queued" },
  });

  return NextResponse.json({ ok: true, jobId: job.id, status: "queued" }, { status: 201 });
}
