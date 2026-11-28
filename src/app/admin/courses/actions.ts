"use server";

import { redirect } from "next/navigation";
import { requireAdmin, requireStaff } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";
import { dbMessage, refresh } from "@/lib/action";
import type { Result } from "@/lib/result";
import { slugify } from "@/lib/format";
import { verifyStoredFile } from "@/security/uploads";
import { logEvent } from "@/security/events";

const str = (f: FormData, k: string) => String(f.get(k) ?? "").trim();
const E = (e: { code?: string; message: string }): Result => ({ error: dbMessage(e) });
const page = (id: string) => `/admin/courses/${id}`;
const rup = (v: string) => (v === "" ? null : Math.round(Number(v) * 100));

export async function createCourse(f: FormData): Promise<Result> {
  const { user } = await requireStaff();
  const title = str(f, "title");
  if (!title) return { error: "Enter a course title" };
  const slug = slugify(str(f, "slug") || title);
  if (!slug) return { error: "Use letters or numbers in the title" };
  const supabase = await createClient();
  const { data, error } = await supabase.from("courses")
    .insert({ title, slug, exam_id: str(f, "exam_id"), subtitle: str(f, "subtitle") || null, created_by: user.id })
    .select("id").single();
  if (error) return E(error);
  refresh("/admin/courses");
  redirect(page(data.id));
}

export async function updateCourse(f: FormData): Promise<Result> {
  await requireStaff();
  const id = str(f, "id");
  const status = str(f, "status");
  const supabase = await createClient();
  const { error } = await supabase.from("courses").update({
    title: str(f, "title"), subtitle: str(f, "subtitle") || null, description: str(f, "description") || null,
    slug: slugify(str(f, "slug")), status,
  }).eq("id", id);
  if (error) return E(error);
  refresh(page(id), "/admin/courses", "/courses", "/");
  return { ok: status === "published" ? "Saved · live for students" : "Saved" };
}


/** Removes the video/notes files of every lecture in `lectureRows` from Storage (the DB cascade doesn't touch files). */
async function removeLectureFiles(supabase: Awaited<ReturnType<typeof createClient>>, rows: { video_path: string | null; notes_path: string | null }[] | null) {
  const videos = (rows ?? []).map((r) => r.video_path).filter((x): x is string => !!x);
  const notes = (rows ?? []).map((r) => r.notes_path).filter((x): x is string => !!x);
  if (videos.length) await supabase.storage.from("lecture-videos").remove(videos);
  if (notes.length) await supabase.storage.from("lecture-notes").remove(notes);
}

/** Lecture ids under a subject, module or chapter (walks down the tree). */
async function lectureIdsUnder(supabase: Awaited<ReturnType<typeof createClient>>, table: "course_subjects" | "course_modules" | "course_chapters", id: string): Promise<string[]> {
  let chapterIds: string[] = [];
  if (table === "course_chapters") chapterIds = [id];
  else {
    let moduleIds = [id];
    if (table === "course_subjects") {
      const { data } = await supabase.from("course_modules").select("id").eq("subject_id", id);
      moduleIds = (data ?? []).map((m) => m.id);
    }
    if (moduleIds.length) {
      const { data } = await supabase.from("course_chapters").select("id").in("module_id", moduleIds);
      chapterIds = (data ?? []).map((c) => c.id);
    }
  }
  if (!chapterIds.length) return [];
  const { data } = await supabase.from("lectures").select("id").in("chapter_id", chapterIds);
  return (data ?? []).map((l) => l.id);
}

export async function deleteCourse(f: FormData): Promise<Result> {
  await requireAdmin();
  const supabase = await createClient();
  const { data: cover } = await supabase.from("courses").select("thumbnail_path").eq("id", str(f, "id")).maybeSingle();
  if (cover?.thumbnail_path) await supabase.storage.from("thumbnails").remove([cover.thumbnail_path]);
  const { data: files } = await supabase.from("lectures").select("video_path, notes_path").eq("course_id", str(f, "id"));
  await removeLectureFiles(supabase, files);
  const { error } = await supabase.from("courses").delete().eq("id", str(f, "id"));
  if (error) return E(error);
  refresh("/admin/courses");
  redirect("/admin/courses");
}

/** Price, sale price, validity. Admin only (the database enforces this too). */
export async function savePricing(f: FormData): Promise<Result> {
  await requireAdmin();
  const courseId = str(f, "course_id");
  const price = rup(str(f, "price"));
  const sale = rup(str(f, "sale_price"));
  if (price == null || price < 0) return { error: "Enter a price (0 for free)" };
  if (sale != null && sale > price) return { error: "Sale price can't be higher than the price" };
  const days = str(f, "validity_days");
  const row = {
    price_paise: price, sale_price_paise: sale,
    validity_days: days ? Number(days) : null,
    access_until: str(f, "access_until") || null,
    is_active: f.get("is_active") === "on",
  };
  const supabase = await createClient();
  const { data: existing } = await supabase.from("products").select("id").eq("course_id", courseId).maybeSingle();
  const { error } = existing
    ? await supabase.from("products").update(row).eq("id", existing.id)
    : await supabase.from("products").insert({ ...row, type: "course", course_id: courseId });
  if (error) return E(error);
  refresh(page(courseId), "/courses", "/");
  return { ok: "Pricing saved" };
}

type Level = "course_subjects" | "course_modules" | "course_chapters";
const LEVELS: Record<Level, { parent: string }> = {
  course_subjects: { parent: "course_id" },
  course_modules: { parent: "subject_id" },
  course_chapters: { parent: "module_id" },
};

export async function addNode(f: FormData): Promise<Result> {
  await requireStaff();
  const table = str(f, "table") as Level;
  if (!(table in LEVELS)) return;
  const courseId = str(f, "course_id");
  const title = str(f, "title");
  if (!title) return { error: "Enter a title" };
  const parentCol = LEVELS[table].parent, parentId = str(f, "parent_id");
  const supabase = await createClient();
  const { count } = await supabase.from(table).select("*", { count: "exact", head: true }).eq(parentCol, parentId);
  const { data: created, error } = await supabase.from(table).insert({ [parentCol]: parentId, title, position: (count ?? 0) + 1 }).select("id").single();
  if (error) return E(error);
  // Save a few clicks: a new subject gets a first module and a new module gets a first chapter,
  // so the "Add a lecture" box is available straight away. They can be renamed or deleted.
  if (table === "course_subjects") {
    const { data: mod } = await supabase.from("course_modules").insert({ subject_id: created.id, title: "Module 1", position: 1 }).select("id").single();
    if (mod) await supabase.from("course_chapters").insert({ module_id: mod.id, title: "Chapter 1", position: 1 });
  } else if (table === "course_modules") {
    await supabase.from("course_chapters").insert({ module_id: created.id, title: "Chapter 1", position: 1 });
  }
  refresh(page(courseId));
}

export async function renameNode(f: FormData): Promise<Result> {
  await requireStaff();
  const table = str(f, "table") as Level;
  if (!(table in LEVELS) && table !== ("lectures" as string)) return;
  const supabase = await createClient();
  const { error } = await supabase.from(table).update({ title: str(f, "title") }).eq("id", str(f, "id"));
  if (error) return E(error);
  refresh(page(str(f, "course_id")));
}

export async function deleteNode(f: FormData): Promise<Result> {
  await requireStaff();
  const table = str(f, "table") as Level | "lectures";
  if (!(table in LEVELS) && table !== "lectures") return;
  const supabase = await createClient();
  if (table === "lectures") {
    const { data: lec } = await supabase.from("lectures").select("video_path, notes_path").eq("id", str(f, "id")).single();
    await removeLectureFiles(supabase, lec ? [lec] : []);
  } else {
    // Deleting a subject/module/chapter also deletes the lectures below it: remove their files too.
    const ids = await lectureIdsUnder(supabase, table, str(f, "id"));
    if (ids.length) {
      const { data: files } = await supabase.from("lectures").select("video_path, notes_path").in("id", ids);
      await removeLectureFiles(supabase, files);
    }
  }
  const { error } = await supabase.from(table).delete().eq("id", str(f, "id"));
  if (error) return E(error);
  refresh(page(str(f, "course_id")));
  return { ok: "Deleted" };
}

export async function moveNode(f: FormData): Promise<Result> {
  await requireStaff();
  const table = str(f, "table") as Level | "lectures";
  const parentCol = table === "lectures" ? "chapter_id" : LEVELS[table as Level]?.parent;
  if (!parentCol) return;
  const id = str(f, "id"), dir = Number(f.get("dir"));
  const supabase = await createClient();
  const { data: me } = await supabase.from(table).select("*").eq("id", id).single();
  if (!me) return;
  const { data: sib } = await supabase.from(table).select("id").eq(parentCol, me[parentCol]).order("position").order("id");
  const list = sib ?? [];
  const i = list.findIndex((s) => s.id === id), j = i + dir;
  if (i < 0 || j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  await Promise.all(list.map((s, n) => supabase.from(table).update({ position: n + 1 }).eq("id", s.id)));
  refresh(page(str(f, "course_id")));
}

export async function addLecture(f: FormData): Promise<Result> {
  const { user } = await requireStaff();
  const courseId = str(f, "course_id"), title = str(f, "title");
  if (!title) return { error: "Enter a lecture title" };
  const chapterId = str(f, "chapter_id");
  const supabase = await createClient();
  const { count } = await supabase.from("lectures").select("*", { count: "exact", head: true }).eq("chapter_id", chapterId);
  const { data, error } = await supabase.from("lectures")
    .insert({ chapter_id: chapterId, title, position: (count ?? 0) + 1, created_by: user.id }).select("id").single();
  if (error) return E(error);
  refresh(page(courseId));
  redirect(`${page(courseId)}/lectures/${data.id}`);
}

/** One-click publish / unpublish for a single lecture. */
export async function setLectureStatus(f: FormData): Promise<Result> {
  await requireStaff();
  const courseId = str(f, "course_id"), id = str(f, "id"), status = str(f, "status");
  if (!["draft", "published", "archived"].includes(status)) return { error: "Unknown status" };
  const supabase = await createClient();
  const { error } = await supabase.from("lectures").update({ status }).eq("id", id);
  if (error) return E(error);
  refresh(page(courseId), `${page(courseId)}/lectures/${id}`, "/courses");
  return { ok: status === "published" ? "Lecture is live for students" : "Lecture hidden from students" };
}

/** Publish every draft lecture in a course at once. */
export async function publishAllLectures(f: FormData): Promise<Result> {
  await requireStaff();
  const courseId = str(f, "course_id");
  const supabase = await createClient();
  const { data, error } = await supabase.from("lectures").update({ status: "published" }).eq("course_id", courseId).eq("status", "draft").select("id");
  if (error) return E(error);
  refresh(page(courseId), "/courses");
  return { ok: data?.length ? `${data.length} lecture${data.length === 1 ? "" : "s"} published` : "Nothing to publish" };
}

/** One-click publish / unpublish for the whole course. */
export async function setCourseStatus(f: FormData): Promise<Result> {
  await requireStaff();
  const id = str(f, "id"), status = str(f, "status");
  if (!["draft", "published", "archived"].includes(status)) return { error: "Unknown status" };
  const supabase = await createClient();
  const { error } = await supabase.from("courses").update({ status }).eq("id", id);
  if (error) return E(error);
  refresh(page(id), "/admin/courses", "/courses", "/");
  return { ok: status === "published" ? "Course is live for students" : "Course hidden from students" };
}

export async function updateLecture(f: FormData): Promise<Result> {
  await requireStaff();
  const courseId = str(f, "course_id"), id = str(f, "id");
  const row: Record<string, unknown> = {
    title: str(f, "title"), description: str(f, "description") || null, status: str(f, "status"),
  };
  // Only admins send/receive this flag; the database blocks faculty from changing it anyway.
  if (f.has("is_free_preview_present")) row.is_free_preview = f.get("is_free_preview") === "on";
  const supabase = await createClient();
  const { error } = await supabase.from("lectures").update(row).eq("id", id);
  if (error) return E(error);
  refresh(page(courseId), `${page(courseId)}/lectures/${id}`);
  return { ok: "Lecture saved" };
}

/** Called by the browser after a successful direct upload to Storage. */
export async function recordVideo(input: {
  lectureId: string; courseId: string; path: string; size: number; durationSeconds: number;
}): Promise<Result> {
  const { user } = await requireStaff();
  if (!(await verifyStoredFile("lecture-videos", input.path, "video"))) {
    await logEvent("upload.rejected", { userId: user.id, detail: `video ${input.path}`.slice(0, 280) });
    return { error: "That file is not a valid MP4 or WebM video, so it was removed." };
  }
  const supabase = await createClient();
  const { data: old } = await supabase.from("lectures").select("video_path").eq("id", input.lectureId).single();
  const { error } = await supabase.from("lectures").update({
    video_provider: "supabase", video_path: input.path, video_status: "ready",
    video_size_bytes: input.size, duration_seconds: Math.round(input.durationSeconds),
  }).eq("id", input.lectureId);
  if (error) return E(error);
  if (old?.video_path && old.video_path !== input.path) await supabase.storage.from("lecture-videos").remove([old.video_path]);
  refresh(page(input.courseId), `${page(input.courseId)}/lectures/${input.lectureId}`);
  return { ok: "Video uploaded" };
}

export async function removeVideo(f: FormData): Promise<Result> {
  await requireStaff();
  const id = str(f, "id"), courseId = str(f, "course_id");
  const supabase = await createClient();
  const { data: lec } = await supabase.from("lectures").select("video_path").eq("id", id).single();
  if (lec?.video_path) await supabase.storage.from("lecture-videos").remove([lec.video_path]);
  const { error } = await supabase.from("lectures").update({
    video_path: null, video_status: "none", video_size_bytes: null, duration_seconds: null,
  }).eq("id", id);
  if (error) return E(error);
  refresh(page(courseId), `${page(courseId)}/lectures/${id}`);
  return { ok: "Video removed" };
}

/** Called by the browser after a notes PDF was uploaded directly to Storage. */
export async function recordNotes(input: { lectureId: string; courseId: string; path: string }): Promise<Result> {
  const { user } = await requireStaff();
  if (!(await verifyStoredFile("lecture-notes", input.path, "pdf"))) {
    await logEvent("upload.rejected", { userId: user.id, detail: `notes ${input.path}`.slice(0, 280) });
    return { error: "That file is not a valid PDF, so it was removed." };
  }
  const supabase = await createClient();
  const { data: old } = await supabase.from("lectures").select("notes_path").eq("id", input.lectureId).single();
  const { error } = await supabase.from("lectures").update({ notes_path: input.path }).eq("id", input.lectureId);
  if (error) return E(error);
  if (old?.notes_path && old.notes_path !== input.path) await supabase.storage.from("lecture-notes").remove([old.notes_path]);
  refresh(page(input.courseId), `${page(input.courseId)}/lectures/${input.lectureId}`);
  return { ok: "Notes uploaded" };
}

export async function removeNotes(f: FormData): Promise<Result> {
  await requireStaff();
  const id = str(f, "id"), courseId = str(f, "course_id");
  const supabase = await createClient();
  const { data: lec } = await supabase.from("lectures").select("notes_path").eq("id", id).single();
  if (lec?.notes_path) await supabase.storage.from("lecture-notes").remove([lec.notes_path]);
  const { error } = await supabase.from("lectures").update({ notes_path: null }).eq("id", id);
  if (error) return E(error);
  refresh(page(courseId), `${page(courseId)}/lectures/${id}`);
  return { ok: "Notes removed" };
}

/** Called by the browser after a course thumbnail was uploaded directly to Storage. */
export async function recordThumbnail(input: { courseId: string; path: string }): Promise<Result> {
  const { user } = await requireStaff();
  if (!(await verifyStoredFile("thumbnails", input.path, "image"))) {
    await logEvent("upload.rejected", { userId: user.id, detail: `thumbnail ${input.path}`.slice(0, 280) });
    return { error: "That file is not a valid PNG, JPEG or WebP image, so it was removed." };
  }
  const supabase = await createClient();
  const { data: old } = await supabase.from("courses").select("thumbnail_path").eq("id", input.courseId).single();
  const { error } = await supabase.from("courses").update({ thumbnail_path: input.path }).eq("id", input.courseId);
  if (error) return E(error);
  if (old?.thumbnail_path && old.thumbnail_path !== input.path) await supabase.storage.from("thumbnails").remove([old.thumbnail_path]);
  refresh(page(input.courseId), "/admin/courses", "/courses", "/", "/app");
  return { ok: "Thumbnail saved" };
}

export async function removeThumbnail(f: FormData): Promise<Result> {
  await requireStaff();
  const id = str(f, "course_id");
  const supabase = await createClient();
  const { data: c } = await supabase.from("courses").select("thumbnail_path").eq("id", id).single();
  if (c?.thumbnail_path) await supabase.storage.from("thumbnails").remove([c.thumbnail_path]);
  const { error } = await supabase.from("courses").update({ thumbnail_path: null }).eq("id", id);
  if (error) return E(error);
  refresh(page(id), "/admin/courses", "/courses", "/", "/app");
  return { ok: "Thumbnail removed" };
}
