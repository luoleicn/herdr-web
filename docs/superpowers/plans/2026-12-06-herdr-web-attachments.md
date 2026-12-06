# Attachments Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Send images and files from the phone's chat composer to an agent, stored briefly on the workstation and referenced by path in the message.

**Architecture:** A new `uploads/store.ts` owns the private upload directory (checks, naming, signed ids, cleanup). A separate `upload-routes.ts` plugin streams `POST /api/uploads` to disk after checking session, origin and size in `onRequest`. The prompt route accepts upload ids and appends attachment lines. Transcript parsers strip those lines from user messages and attach images (through the existing signed image endpoint) and file names. The composer gains a ＋ button, an attachment bar and client-side image compression.

**Tech Stack:** TypeScript, Fastify 5, Preact, vitest.

**Spec:** `docs/superpowers/specs/2026-12-06-herdr-web-attachments-design.md`

## Global Constraints

- Limits: image 8 MiB, file 20 MiB, 4 attachments per message, 2 concurrent uploads, 500 MiB total, 3 days retention.
- Upload directory `<tmpdir>/herdr-web-<uid>/uploads/` (0700), overridable by `[paths] upload_dir`; per-upload random subdirectory (0700), file 0600, exclusive create, no symlink following.
- Session, origin and `Content-Length` are checked before the body is read.
- Ids are HMAC-signed and bound to the uploading device; no workstation path reaches the phone.
- Attachment line: `附件：<path>` or `Attachment: <path>` by the phone's language.
- Placeholders and synthetic data only in code, tests, docs and commits.

## Tasks

1. **Upload store** (`src/server/uploads/store.ts`): `UploadStore({ root, now?, maxTotal?, maxAge? })` with `save(stream, { name, kind, size, deviceId })`, `resolve(id, deviceId)`, `cleanup()`, `cleanName(name, kind)`, `attachmentLine(lang, path)`, `splitAttachmentLines(text, root)`. Tests: root checks (symlink, foreign-writable), name cleaning (separators, dots, bidi and zero-width characters, length), overflow aborts and deletes, image magic check, ids bound to device and tamper-proof, cleanup by age and total without following links, line split.
2. **Upload route** (`src/server/http/upload-routes.ts`, config, CSP, main): `POST /api/uploads?kind=` with the file name in the `X-Herdr-Upload-Name` header and `onRequest` guards; 401/403/411/413 before the body; 503 above 2 concurrent; audit. Tests in `test/server/upload-routes.test.ts`.
3. **Prompt attachments** (`api-routes.ts`): body `{ text, attachments?, lang? }`; at most 4; slash commands refuse attachments; empty text allowed with attachments; unknown or foreign ids → 400. Tests in `api-routes.test.ts`.
4. **Transcript display** (`transcripts/*`, `shared/types.ts`): user items drop attachment lines and gain `images` (with `attachment: true`) and `files`; the upload directory joins the image roots. Tests per parser and an image route test.
5. **Phone UI** (`api.ts`, `web/attachments.ts`, `Composer.tsx`, `ChatView.tsx`, `ChatImages.tsx`, copy, CSS): ＋ button at the far left, attachment bar with progress, retry and remove, paste, compression to 2048 px JPEG, limits, send with ids and language, user bubble thumbnails and file chips, expired placeholder. Tests in `test/web`.
6. **Server config and docs** (`nginx-locations.conf.tmpl`, `config.example.toml`, README zh/en): exact `location = /herdr/api/uploads` with `client_max_body_size 21m` and `proxy_request_buffering off`. Tests in `deploy.test.ts`.
7. **Checks:** build, full tests, typecheck, leak scan.
