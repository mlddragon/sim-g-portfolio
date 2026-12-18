# Filing originals from ChatGPT into Drive

Owner decision 2026-12-13: Tester (and anyone using SIM-G in ChatGPT) can file
an original file attached in the chat, such as a scanned statement, a
screenshot or an iPhone photo, into the family's Drive through SIM-G, with no
separate Drive connector. The long-term direction is to drop direct Drive
connectors. Accepted types: PDF, PNG, JPEG and HEIC/HEIF (the owner asked for
iPhone photos), up to 20 MiB, the same cap SIM-G reads PDFs at.

## How ChatGPT hands over a file

OpenAI Apps SDK reference, File APIs (read 2026-12-14): a tool lists its file
fields in `_meta["openai/fileParams"]`. For each one, ChatGPT sends an object
with `download_url` and `file_id`, and sometimes `mime_type` and `file_name`.
The schema must declare all four and require only the first two.
`download_url` is a temporary bearer link. OpenAI documents no lifetime, no
size limit and no fixed host. Community reports (January 2026, unanswered)
say the iOS and Android apps sent the string `"chat_upload"` in place of the
object. The schema refuses that as `invalid_tool_arguments`, so dev QA covers
web and desktop first, then a phone.

## Design

- New MCP tool `file_document`, with `_meta: {"openai/fileParams": ["file"]}`.
  Its arguments: the file object, `title` (the Drive name; the type's
  extension is added), an optional `note` (the Drive description, up to 2,000
  characters), `semanticMetadata` as in `persist_knowledge`, an optional
  `folderPath`, `requestId` and `elevation`.
- The gateway fetches the link itself, through the `ChatFileSource` port
  (`src/adapters/chat-files/`). It uses HTTPS only, with no credentials,
  cookies or port, and fetches only from ChatGPT's file hosts: `chatgpt.com`,
  `*.oaiusercontent.com` and `oaisdmntprn*.blob.core.windows.net`. It follows
  at most three redirects, each re-checked against those hosts. It has a
  10-second deadline and stops reading after 20 MiB. The bytes decide the
  type, never the name or the stated type. The link is never logged, stored
  or returned; a host refusal names only the host. A host OpenAI adds later
  is refused until a code change, which is the safe failure. This is not a
  provider proxy: the gateway fetches only what ChatGPT attached, from
  ChatGPT, and the result goes only into a registered Drive root.
- The file then goes through `persist_knowledge`'s rules unchanged:
  deterministic routing, role and area permissions, legal records' browser
  confirmation, the operation store, audit, the Drive markers and the
  readback. Only Drive record types are accepted (`source_document`,
  `file_artifact`, `legal_record`). A file that routes to Notion is refused
  as `file_needs_drive_record_type`. Only the file's SHA-256 and type enter
  the request fingerprint. A retry with the same `requestId` and the same
  file replays the first outcome; another file under that key conflicts.
  After a browser confirmation, the call is repeated with the same file, and
  a new download link is fine.
- No bytes are stored outside Drive. PostgreSQL keeps operation state only;
  nothing resumes a create, so an approval-gated file create fails closed, as
  every create does today.
- Drive (`createFiledFile`): the bytes are stored as is with the type's
  MIME, the note as the description, and the usual `sim_g_*` markers, where
  `sim_g_content_sha256` is the file's SHA-256. The readback compares Drive's
  own `sha256Checksum` and falls back to downloading and hashing when Drive
  has not reported one. Reconciliation of a lost answer works the same way.
- `folderPath` names existing folders below the area's registered root,
  outermost first, with exact names. Each name must match exactly one
  folder that is not in the trash, or the call fails with
  `placement_folder_not_found` or `placement_folder_ambiguous`. Folders are
  never created. The final folder's ancestry is walked again just before the
  upload. A folder whose nearest registered root is not the routed one,
  such as another area's root nested inside, fails with
  `placement_folder_outside_area`. These reasons reach the caller.
- Filed originals are not "mutable" text files, so `update_record`,
  `append_to_record` and `delete_record` refuse them, and the
  reconciliation scan skips them. A parent changes or removes one in Drive.
- Time: a 20 MiB file means up to a 10-second download plus a 15-second
  upload (`DRIVE_UPLOAD_TIMEOUT_MS`), inside the 25-second operation
  deadline in the usual case. A deadline hit during the upload is an unknown
  outcome that the retry reconciles, as with any create.

## Not in this slice

- No OCR. A filed scan is searchable by name and note, and PDF text works as
  it does today.
- No folder creation and no subfolder placement for Markdown records.
- No widget upload (`window.openai.uploadFile`). The model passes the
  attachment it already has.
