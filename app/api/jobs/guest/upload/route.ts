import { NextRequest, NextResponse } from "next/server";
import { writeFileSync, mkdirSync } from "fs";
import path from "path";
import { db } from "@/lib/db";

const UPLOAD_DIR = "/tmp/readstack-uploads";
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const ALLOWED_EXTS = new Set([".pdf", ".mobi", ".epub", ".azw", ".azw3"]);

const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_WINDOW = 5;
const counters = new Map<string, { count: number; resetAt: number }>();

function isRateLimited(key: string): boolean {
  const now = Date.now();
  const entry = counters.get(key);
  if (!entry || now > entry.resetAt) {
    counters.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return false;
  }
  if (entry.count >= MAX_PER_WINDOW) return true;
  entry.count++;
  return false;
}

function getClientIp(request: NextRequest): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (!forwarded) return "unknown";
  const ips = forwarded.split(",").map((s) => s.trim()).filter(Boolean);
  return ips[ips.length - 1] ?? "unknown";
}

export async function POST(request: NextRequest) {
  const ip = getClientIp(request);
  if (isRateLimited(ip)) {
    return NextResponse.json({ ok: false, message: "Too many requests. Try again in an hour." }, { status: 429 });
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return NextResponse.json({ ok: false, message: "Invalid form data." }, { status: 400 });
  }

  const file = formData.get("file");
  const kindleEmail = (formData.get("kindleEmail") as string | null)?.trim();

  if (!(file instanceof File)) {
    return NextResponse.json({ ok: false, message: "No file provided." }, { status: 400 });
  }

  if (!kindleEmail || !/^[^\s@]+@kindle\.com$/i.test(kindleEmail)) {
    return NextResponse.json({ ok: false, message: "A valid @kindle.com email address is required." }, { status: 400 });
  }

  if (isRateLimited(`email:${kindleEmail.toLowerCase()}`)) {
    return NextResponse.json({ ok: false, message: "Too many requests. Try again in an hour." }, { status: 429 });
  }

  const ext = path.extname(file.name).toLowerCase();
  if (!ALLOWED_EXTS.has(ext)) {
    return NextResponse.json({ ok: false, message: "Only PDF, MOBI, EPUB, AZW, and AZW3 files are supported." }, { status: 400 });
  }

  if (file.size > MAX_FILE_BYTES) {
    return NextResponse.json({ ok: false, message: "File must be under 50 MB." }, { status: 400 });
  }

  const job = await db.job.create({
    data: {
      sourceUrl: file.name,
      title: file.name,
      jobType: "file",
      status: "queued",
      guestKindleEmail: kindleEmail,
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
