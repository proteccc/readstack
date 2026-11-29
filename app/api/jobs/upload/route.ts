import { NextRequest, NextResponse } from "next/server";
import { writeFileSync, mkdirSync } from "fs";
import path from "path";
import { getCurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";

const UPLOAD_DIR = "/tmp/readstack-uploads";
const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB
const ALLOWED_EXTS = new Set([".pdf", ".mobi", ".epub", ".azw", ".azw3"]);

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
    return NextResponse.json({ ok: false, message: "File must be under 50 MB." }, { status: 400 });
  }

  const job = await db.job.create({
    data: {
      userId: user.id,
      sourceUrl: file.name,
      title: file.name,
      jobType: "file",
      status: "queued",
    },
  });

  mkdirSync(UPLOAD_DIR, { recursive: true });
  const savePath = path.join(UPLOAD_DIR, `${job.id}${ext}`);
  writeFileSync(savePath, Buffer.from(await file.arrayBuffer()));

  await db.job.update({
    where: { id: job.id },
    data: { outputPathOrKey: savePath },
  });

  return NextResponse.json({ ok: true, jobId: job.id, status: job.status }, { status: 201 });
}
