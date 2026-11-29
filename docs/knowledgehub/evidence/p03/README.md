# P03 Visual And Live Evidence

Captured 2026-11-29 against the local AppHost (Vite `http://localhost:5173`, Gateway `https://localhost:7083`).
Accounts: `dev` (actor A, owner of the disposable collection `P03 Acceptance`) and `admin` (actor B).

## Viewport note

The Chrome window was maximized on a 1536x824 screen at DPR 1.25 and could not be resized, so the
native captures use a 1482x719 CSS viewport. The 1280x1024, 1440x900 and 390x844 captures were taken by
loading the real page in a same-origin iframe with exactly that CSS size (verified via
`contentWindow.innerWidth/innerHeight`) and scaling it down to fit. DPR stayed 1.25, not 1.

## Files

| File | Shows |
| --- | --- |
| `P03-native-upload-progress-and-rows.jpg` | Upload list (registered items, rejected `.docx`) and real document rows. |
| `P03-native-search.jpg` | Server search `q=plain` returning one row. |
| `P03-native-failed-retry-row.jpg` | `REGISTRATION_FAILED` row with only the retry action. |
| `P03-native-delete-dialog.jpg` | Delete confirmation dialog. |
| `P03-native-delete-completed.jpg` | Row removed, cleanup `COMPLETED` success toast. |
| `P03-native-paging-page2.jpg` | 21 documents, page 2 of the server paging. |
| `P03-native-actor-b-deeplink-unavailable.jpg` | Actor B deep link to actor A's collection: unavailable state, no data. |
| `P03-1280-repository.jpg` | 1280x1024 repository with one real document. |
| `P03-1440-repository.jpg` | 1440x900 repository. |
| `P03-1440-uploader-dragging.jpg` | Uploader drag-over state. |
| `P03-390-before-table-fix.png` | 390x844 before the fix: actions hidden behind table horizontal scroll. |
| `P03-390-repository.png` | 390x844 after the fix: type/size columns hidden below `sm`, actions visible. |
| `P03-390-delete-dialog.png` | 390x844 delete dialog fully inside the viewport. |
| `P03-ux-queue-cancel.jpg` | 48 MiB file transferring (11%) with cancel, two files queued (`Đang chờ`). |
| `P03-ux-timestamps.jpg` | Document table with the "Ngày tải lên" column. |

Transfer progress and the registering state were recorded from the live DOM with a MutationObserver
for a 12,000,000-byte file: `0 B / 11.4 MiB · 0%` -> `5.1 MiB / 11.4 MiB · 44%` -> `100%` ->
`Đang đăng ký` -> `Đã đăng ký`. No screenshot captures that transient state.

Reference `docs/knowledgehub/references/stitch_blocks_interface/screen.png` was not modified.
